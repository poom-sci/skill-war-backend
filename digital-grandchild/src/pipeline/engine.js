// Runs a named pipeline from config/pipelines.json step by step.
// Every step (run, skipped or failed) is recorded in ctx.trace so the UI can show the live pipeline.
// A step may return a small object; it is stored as that step's trace `detail`.
import { steps } from './steps.js';
export async function runPipeline(name, { elderId, input }, deps) {
  const { config, store, log } = deps;
  const ctx = { pipeline: name, config, elderId, elder: await store.get(elderId), input, meta: {}, trace: [], halted: false };
  for (const spec of config.pipelines[name]) {
    if (ctx.halted && !spec.always) {
      ctx.trace.push({ step: spec.step, status: 'skipped', ms: 0 });
      continue;
    }
    const started = performance.now();
    let status = 'error';
    let detail;
    try {
      detail = await steps[spec.step](ctx, spec, deps);
      status = 'ok';
    } finally {
      const ms = Math.round(performance.now() - started);
      ctx.trace.push({ step: spec.step, status, ms, ...(detail && typeof detail === 'object' ? { detail } : {}) });
      log.debug('pipeline step', { pipeline: name, step: spec.step, ms, status, halted: ctx.halted });
    }
  }
  ctx.publicTrace = publicTrace(ctx);
  const fields = { pipeline: name, elder_id: elderId, source: ctx.source, risk_level: ctx.result?.risk_level, trace: ctx.trace };
  if (deps.config.log.include_text) Object.assign(fields, { input: ctx.text, output: ctx.result?.elder_speech });
  log.info('pipeline done', fields);
  return ctx;
}
export const stepNames = Object.keys(steps);

/** What the frontend shows on stage: which steps ran, how long, how many LLM calls, which rules fired. */
export function publicTrace(ctx) {
  return {
    pipeline: ctx.pipeline,
    steps: ctx.trace.filter((t) => t.status !== 'skipped'),
    skipped: ctx.trace.filter((t) => t.status === 'skipped').map((t) => t.step),
    total_ms: ctx.trace.reduce((a, t) => a + t.ms, 0),
    llm_calls: ctx.meta.llm_calls || 0,
    emergency_rule: ctx.meta.emergency_pattern || null,
    flags: ctx.meta.flags || [],
    context_used: ctx.context ? {
      environment: ctx.context.environment_available,
      nearby_services: ctx.context.nearby_services.map((s) => `${s.name} (${s.distance_km} กม.)`),
      recent_turns: ctx.context.recent_turns.length,
      medications: ctx.context.medications.length,
    } : null,
  };
}
