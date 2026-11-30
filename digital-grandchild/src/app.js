// Express app wiring. createApp() takes injectable deps so tests can use a fake LLM / fetch.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import { checkConfig, ROOT } from './config.js';
import { requestContext } from './logger.js';
import { runPipeline, stepNames } from './pipeline/engine.js';
import { createContextService } from './services/context.js';
import { createEnvironmentService } from './services/environment.js';
import { createLlm } from './services/llm.js';
import { createNearbyService } from './services/nearby.js';
import { createStore } from './services/store.js';
import { UserError, zonedNow } from './lib/util.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function createApp({ config, log, llm, fetchImpl = fetch, services } = {}) {
  const problems = checkConfig(config, stepNames);
  if (problems.length) throw new Error(`invalid config:\n- ${problems.join('\n- ')}`);

  const store = createStore(config);
  const environment = createEnvironmentService({ config, log: log.child('environment'), fetchImpl });
  const nearby = createNearbyService({ config, log: log.child('nearby'), services });
  const context = createContextService({ config, store, environment, nearby });
  llm ||= createLlm(config.llm, fetchImpl);
  if (!llm.ready) log.warn('LLM not configured: elder replies will use the safe fallback', { problem: llm.problem });
  const deps = { config, log: log.child('pipeline'), llm, store, context };
  const msg = config.messages;

  const app = express();
  app.disable('x-powered-by');

  // request id + JSON access log
  const http = log.child('http');
  app.use((req, res, next) => {
    const requestId = req.get('x-request-id')?.slice(0, 64) || randomUUID();
    res.set('x-request-id', requestId);
    const started = performance.now();
    res.on('finish', () => requestContext.run({ requestId }, () => http.info('request', {
      method: req.method, path: req.path, status: res.statusCode, duration_ms: Math.round(performance.now() - started),
    })));
    requestContext.run({ requestId }, next);
  });

  const origins = config.server.cors_origins;
  app.use((req, res, next) => {
    const o = req.get('origin');
    if (o && (origins.includes('*') || origins.includes(o))) {
      res.set('access-control-allow-origin', origins.includes('*') ? '*' : o);
      res.set('access-control-allow-headers', 'content-type, x-request-id');
      res.set('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use(express.json({ limit: config.server.body_limit }));

  const elderOf = (req) => {
    const id = req.body?.elder_id || req.query.elder_id || config.default_elder_id;
    if (!store.get(id)) throw new UserError(404, msg.not_found);
    return id;
  };
  const text = (v) => (typeof v === 'string' ? v : '');
  const publicTurn = ({ meta, ...t }) => t;

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, llm: { provider: llm.name, ready: llm.ready }, services_loaded: nearby.count() });
  });

  const personaOptions = {
    name: config.persona.name,
    genders: Object.fromEntries(Object.entries(config.persona.genders).map(([k, g]) => [k, g.label])),
    elder_call_names: config.elder_call_names,
  };
  const publicProfile = (id) => {
    const p = store.get(id).profile;
    return { id, name: p.name, call_name: p.call_name, district: p.district, persona_gender: p.persona_gender };
  };

  app.get('/api/ui-config', (_req, res) => res.json({ ...config.ui, features: config.features, persona: personaOptions }));

  // Frontend sets who the elder is (ตา/ยาย) and whether น้องรัสเซล speaks as male or female.
  app.get('/api/profile', (req, res) => res.json(publicProfile(elderOf(req))));
  app.put('/api/profile', (req, res) => {
    const id = elderOf(req);
    const { call_name, persona_gender } = req.body || {};
    const changes = {};
    if (call_name !== undefined) {
      if (!config.elder_call_names.includes(call_name)) throw new UserError(400, msg.invalid_profile);
      changes.call_name = call_name;
    }
    if (persona_gender !== undefined) {
      if (!Object.hasOwn(config.persona.genders, persona_gender)) throw new UserError(400, msg.invalid_profile);
      changes.persona_gender = persona_gender;
    }
    if (!Object.keys(changes).length) throw new UserError(400, msg.invalid_profile);
    store.updateProfile(id, changes);
    res.json(publicProfile(id));
  });

  app.get('/api/state', async (req, res) => {
    const id = elderOf(req);
    const since = Math.max(0, Number(req.query.since) || 0);
    const e = store.get(id);
    const now = zonedNow(config.timezone);
    const env = await environment.get(e.profile.lat, e.profile.lon, now.hour);
    const medications = store.medicationsWithStatus(id, now.date);
    res.json({
      elder: publicProfile(id),
      persona: { name: config.persona.name, gender: e.profile.persona_gender },
      features: config.features,
      today: {
        date: now.date,
        environment: env,
        medications,
        all_medication_taken: medications.length ? medications.every((m) => m.taken_today) : null,
      },
      timeline: e.turns.slice(-config.limits.timeline_returned).reverse().map(publicTurn),
      // family messages the elder device has not spoken yet (elder view polls with since=<latest_seq it saw>)
      elder_outbox: store.turnsSince(id, since, 'family').map(({ seq, at, elder_speech }) => ({ seq, at, elder_speech })),
      latest_seq: store.latestSeq(),
      ui: config.ui,
    });
  });

  app.post('/api/elder/speak', async (req, res) => {
    const ctx = await runPipeline('elder_speech', { elderId: elderOf(req), input: text(req.body?.transcript) }, deps);
    res.json({ ...ctx.result, source: ctx.source ?? null, seq: ctx.turn?.seq ?? null, trace: ctx.publicTrace });
  });

  app.post('/api/family/send', async (req, res) => {
    if (!config.features.family_channel) throw new UserError(404, msg.feature_disabled);
    const ctx = await runPipeline('family_message', { elderId: elderOf(req), input: text(req.body?.text) }, deps);
    res.json({ ...ctx.result, source: ctx.source ?? null, seq: ctx.turn?.seq ?? null, medication_added: ctx.meta.medication_added ?? null, trace: ctx.publicTrace });
  });

  app.put('/api/medications', (req, res) => {
    const id = elderOf(req);
    const list = req.body?.medications;
    const ok = Array.isArray(list) && list.length <= config.limits.medications_max && list.every((m) => m
      && typeof m.name === 'string' && m.name.trim() && m.name.length <= 60
      && typeof m.time === 'string' && TIME_RE.test(m.time)
      && (m.note == null || (typeof m.note === 'string' && m.note.length <= 100)));
    if (!ok) throw new UserError(400, msg.invalid_medications);
    res.json({ medications: store.setMedications(id, list.map((m) => ({ id: m.id, name: m.name.trim(), time: m.time, note: m.note }))) });
  });

  app.post('/api/demo/reset', (_req, res) => {
    store.reset();
    environment.clear();
    res.json({ ok: true });
  });

  app.use('/api', () => {
    throw new UserError(404, msg.not_found);
  });

  const publicDir = resolve(ROOT, config.server.public_dir);
  if (existsSync(publicDir)) {
    app.use(express.static(publicDir));
    for (const p of ['/elder', '/family']) {
      app.get(p, (_req, res) => res.sendFile(resolve(publicDir, 'index.html')));
    }
  }

  // Never show raw errors to users.
  app.use((err, _req, res, _next) => {
    if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      return res.status(400).json({ error: msg.bad_request });
    }
    log.error('unhandled error', { error: err.message, stack: err.stack });
    res.status(500).json({ error: msg.server_error });
  });

  return { app, store, deps };
}
