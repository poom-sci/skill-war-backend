// Step registry. Each step is (ctx, spec, deps) => void|Promise; spec is the step's entry in config/pipelines.json.
// A step may set ctx.halted = true to skip the remaining steps (except those with "always": true).
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ROOT } from '../config.js';
import { toThaiSpeech } from '../lib/thaiNumbers.js';
import { personaVars } from '../lib/persona.js';
import { extractJson, fill, fillDeep, UserError, zonedNow } from '../lib/util.js';
import { pick, validate } from '../lib/validate.js';

const vars = (ctx) => personaVars(ctx.config, ctx.elder.profile, { text: ctx.text ?? '' });
const emergencyCache = new WeakMap();

export function emergencyMatch(rules, text) {
  if (!emergencyCache.has(rules)) {
    emergencyCache.set(rules, {
      patterns: rules.patterns.map((p) => new RegExp(p)),
      exclude: (rules.exclude || []).map((p) => new RegExp(p, 'g')),
    });
  }
  const { patterns, exclude } = emergencyCache.get(rules);
  const cleaned = exclude.reduce((s, re) => s.replace(re, ' '), text);
  const hit = patterns.find((re) => re.test(cleaned));
  return hit ? hit.source : null;
}

const RISK_ORDER = ['normal', 'watch', 'urgent'];
const maxRisk = (a, b) => (RISK_ORDER.indexOf(b) > RISK_ORDER.indexOf(a) ? b : a);
const flagCache = new WeakMap();

export function matchFlags(rules, text) {
  if (!rules?.flags) return [];
  if (!flagCache.has(rules)) flagCache.set(rules, rules.flags.map((f) => ({ ...f, res: f.patterns.map((p) => new RegExp(p, 'u')) })));
  return flagCache.get(rules).filter((f) => f.res.some((re) => re.test(text)));
}

export const steps = {
  preprocess(ctx, spec, { config }) {
    const text = String(ctx.input ?? '').replace(/\s+/g, ' ').trim().slice(0, config.limits[spec.max_chars]);
    ctx.text = text;
    if (text.length >= config.limits.transcript_min_chars) return;
    if (spec.on_empty === 'reject') throw new UserError(400, fill(config.messages.family_empty, vars(ctx)));
    ctx.result = { elder_speech: fill(config.messages.reask, vars(ctx)), reask: true };
    ctx.skipRecord = true;
    ctx.halted = true;
  },

  emergency_check(ctx, _spec, { config, log }) {
    const rules = config.rules.emergency;
    const matched = emergencyMatch(rules, ctx.text);
    if (!matched) return;
    ctx.result = fillDeep(rules.result, vars(ctx));
    ctx.source = 'emergency_rule';
    ctx.meta.emergency_pattern = matched;
    ctx.halted = true;
    log.warn('emergency detected, LLM skipped', { elder_id: ctx.elderId, pattern: matched });
  },

  async build_context(ctx, _spec, { context }) {
    ctx.context = await context.build(ctx.elderId);
  },

  detect_flags(ctx, _spec, { config, log }) {
    const hits = matchFlags(config.rules.flags, ctx.text);
    if (!hits.length) return;
    const v = vars(ctx);
    ctx.context.must_follow = [...(ctx.context.must_follow || []), ...hits.map((f) => fill(f.instruction, v))];
    ctx.meta.flags = hits.map((f) => f.id);
    ctx.minRisk = hits.reduce((r, f) => maxRisk(r, f.min_risk), null);
    log.info('flags detected', { elder_id: ctx.elderId, flags: ctx.meta.flags });
  },

  async llm_json(ctx, spec, { config, llm, log }) {
    const schema = config.schemas[spec.schema];
    const system = fill(await readFile(resolve(ROOT, spec.prompt), 'utf8'), vars(ctx));
    const user = `CONTEXT:\n${JSON.stringify(ctx.context)}\n\n${spec.input_label}:\n${ctx.text}`;
    let lastError = null;
    for (let attempt = 0; attempt <= (spec.retries ?? 0); attempt++) {
      const msg = attempt === 0 ? user
        : `${user}\n\nYour previous reply was invalid (${lastError}). Return ONLY valid JSON matching the required format.`;
      let raw;
      ctx.meta.llm_calls = (ctx.meta.llm_calls || 0) + 1;
      try {
        raw = await llm.complete({ system, user: msg });
      } catch (e) {
        lastError = e.name === 'TimeoutError' ? 'timeout' : e.message;
        break; // transport error / timeout: retrying would double the wait, go to failure handling
      }
      try {
        const obj = extractJson(raw);
        const errors = validate(schema, obj);
        if (!errors.length) {
          ctx.result = pick(schema, obj);
          if (ctx.minRisk && ctx.result.risk_level) ctx.result.risk_level = maxRisk(ctx.result.risk_level, ctx.minRisk);
          ctx.source = 'llm';
          ctx.meta.llm_attempts = attempt + 1;
          return;
        }
        lastError = errors.slice(0, 5).join('; ');
      } catch (e) {
        lastError = e.message;
      }
      log.warn('llm reply invalid', { attempt: attempt + 1, error: lastError });
    }
    log.error('llm step failed', { step: spec.step, schema: spec.schema, error: lastError, provider: llm.name });
    if (spec.on_failure === 'fallback') {
      ctx.result = fillDeep(config.fallbacks[spec.fallback], vars(ctx));
      ctx.source = 'fallback';
      ctx.meta.llm_error = lastError;
      return;
    }
    throw new UserError(503, fill(config.messages.family_failed, vars(ctx)));
  },

  thai_speech(ctx, spec, { config }) {
    if (typeof ctx.result?.[spec.field] === 'string') {
      ctx.result[spec.field] = toThaiSpeech(ctx.result[spec.field], config.rules.tts);
    }
  },

  apply_medication(ctx, _spec, { config, store }) {
    if (ctx.result?.medication_taken !== true) return;
    const now = zonedNow(config.timezone);
    const meds = store.medicationsWithStatus(ctx.elderId, now.date).filter((m) => !m.taken_today);
    if (!meds.length) return;
    // Mark the untaken dose whose scheduled time is closest to now.
    const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const nowMin = now.hour * 60 + now.minute;
    const med = meds.reduce((a, b) => (Math.abs(mins(b.time) - nowMin) < Math.abs(mins(a.time) - nowMin) ? b : a));
    store.markTaken(ctx.elderId, med.id, now.date);
    ctx.meta.medication_marked = med.name;
  },

  apply_reminder(ctx, _spec, { store }) {
    const r = ctx.result?.sets_medication_reminder;
    if (!r) return;
    const added = store.addMedicationIfMissing(ctx.elderId, r);
    if (added) ctx.meta.medication_added = added.name;
  },

  record_turn(ctx, spec, { store }) {
    if (ctx.skipRecord || !ctx.result) return;
    // trace is the live array: this step's own timing is appended by the engine right after.
    ctx.turn = store.addTurn(ctx.elderId, { kind: spec.kind, input: ctx.text, source: ctx.source, ...ctx.result, meta: ctx.meta, trace: ctx.trace });
  },
};
