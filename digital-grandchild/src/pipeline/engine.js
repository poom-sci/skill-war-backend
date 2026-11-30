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
  const fields = { pipeline: name, elder_id: elderId, source: ctx.source, risk_level: ctx.result?.risk_level, trace: ctx.trace };
  if (deps.config.log.include_text) Object.assign(fields, { input: ctx.text, output: ctx.result?.elder_speech });
  log.info('pipeline done', fields);
  return ctx;
}
export const stepNames = Object.keys(steps);
