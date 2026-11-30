// Loads everything under config/ and checks that pipelines only reference things that exist.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));
const readDir = (rel) => Object.fromEntries(
  readdirSync(resolve(ROOT, rel)).filter((f) => f.endsWith('.json')).map((f) => [basename(f, '.json'), readJson(`${rel}/${f}`)]),
);

export function loadConfig(env = process.env) {
  const cfg = readJson('config/app.json');
  cfg.pipelines = readJson('config/pipelines.json');
  cfg.rules = readDir('config/rules');
  cfg.schemas = readDir('config/schemas');
  cfg.server.port = Number(env.PORT) || cfg.server.port;
  cfg.log.level = env.LOG_LEVEL || cfg.log.level;
  cfg.database = { url: env.DATABASE_URL || null };
  cfg.queue = {
    url: env.AMQP_URL || null, // unset = no queue: /api/tts calls the HF endpoint directly
    tts_concurrency: Math.max(1, Number(env.TTS_CONCURRENCY) || 1), // set to the number of HF replicas
    worker_mode: env.TTS_WORKER_MODE === 'always' ? 'always' : 'demand', // see workers/ttsWorker.js
    rpc_timeout_ms: 25_000,
  };
  cfg.stt = {
    provider: env.STT_PROVIDER || null,
    apiKey: env.STT_API_KEY || null,
    model: env.STT_MODEL || null,
    baseUrl: env.STT_BASE_URL || null,
    timeout_ms: 20000,
  };
  cfg.llm = {
    ...cfg.llm,
    provider: env.LLM_PROVIDER || null,
    apiKey: env.LLM_API_KEY || null,
    reasoningEffort: env.LLM_REASONING_EFFORT || null,
    model: env.LLM_MODEL || null,
    baseUrl: env.LLM_BASE_URL || null,
  };
  return cfg;
}

/** Returns a list of problems; empty list = config is usable. */
export function checkConfig(cfg, stepNames) {
  const errs = [];
  for (const [name, steps] of Object.entries(cfg.pipelines)) {
    if (!Array.isArray(steps) || !steps.length) errs.push(`pipeline ${name}: must be a non-empty array`);
    for (const [i, s] of (steps || []).entries()) {
      const at = `pipeline ${name}[${i}] (${s.step})`;
      if (!stepNames.includes(s.step)) errs.push(`${at}: unknown step, known: ${stepNames.join(', ')}`);
      if (s.prompt && !existsSync(resolve(ROOT, s.prompt))) errs.push(`${at}: prompt file not found: ${s.prompt}`);
      if (s.schema && !cfg.schemas[s.schema]) errs.push(`${at}: unknown schema ${s.schema}`);
      if (s.on_failure === 'fallback' && !cfg.fallbacks?.[s.fallback]) errs.push(`${at}: unknown fallback ${s.fallback}`);
      if (s.max_chars && typeof cfg.limits[s.max_chars] !== 'number') errs.push(`${at}: unknown limit ${s.max_chars}`);
    }
  }
  for (const p of ['elder_speech', 'family_message']) if (!cfg.pipelines[p]) errs.push(`missing pipeline ${p}`);
  if (!cfg.elders?.some((e) => e.id === cfg.default_elder_id)) errs.push('default_elder_id does not match any elder');
  const genders = Object.keys(cfg.persona?.genders || {});
  if (!cfg.persona?.name || !cfg.persona?.self || !genders.length) errs.push('persona: name, self and genders are required');
  for (const g of genders) {
    for (const k of ['end', 'q_end', 'na_end']) if (!cfg.persona.genders[g][k]) errs.push(`persona.genders.${g}.${k} required`);
  }
  if (typeof cfg.persona?.context?.enabled !== 'boolean') errs.push('persona.context.enabled must be true or false');
  if (cfg.persona?.context?.enabled && !existsSync(resolve(ROOT, cfg.persona.context.file || ''))) {
    errs.push(`persona context file not found: ${cfg.persona.context.file}`);
  }
  if (!cfg.prompt_rules?.family_on || !cfg.prompt_rules?.family_off) errs.push('prompt_rules.family_on/family_off required');
  if (typeof cfg.features?.family_channel !== 'boolean') errs.push('features.family_channel must be true or false');
  for (const e of cfg.elders || []) {
    if (typeof e.lat !== 'number' || typeof e.lon !== 'number') errs.push(`elder ${e.id}: lat/lon required`);
    if (!cfg.elder_call_names?.includes(e.call_name)) errs.push(`elder ${e.id}: call_name must be one of elder_call_names`);
    if (!genders.includes(e.persona_gender)) errs.push(`elder ${e.id}: persona_gender must be one of ${genders.join(', ')}`);
  }
  for (const r of ['emergency', 'environment', 'tts']) if (!cfg.rules[r]) errs.push(`missing config/rules/${r}.json`);
  try {
    for (const p of cfg.rules.emergency?.patterns || []) new RegExp(p);
  } catch (e) {
    errs.push(`emergency pattern invalid: ${e.message}`);
  }
  if (!existsSync(resolve(ROOT, cfg.data.services_file))) errs.push(`services file not found: ${cfg.data.services_file}`);
  return errs;
}
