// Express app wiring. createApp() takes injectable deps so tests can use a fake LLM / fetch.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import { checkConfig, ROOT } from './config.js';
import { requestContext } from './logger.js';
import { runPipeline, stepNames } from './pipeline/engine.js';
import { createContextService } from './services/context.js';
import { createEnvironmentService } from './services/environment.js';
import { createRateLimiter } from './lib/rateLimit.js';
import { createLlm } from './services/llm.js';
import { createQueue } from './services/queue.js';
import { createTtsWorker } from './workers/ttsWorker.js';
import { mountGameRoutes } from './routes/games.js';
import { mountTtsRoutes } from './routes/tts.js';
import { createTtsEndpoint } from './services/ttsEndpoint.js';
import { createGames, loadRiddles } from './services/games.js';
import { createStt, inspectWav } from './services/stt.js';
import { createNearbyService } from './services/nearby.js';
import { createPgStore } from './services/pgStore.js';
import { createStore } from './services/store.js';
import { UserError, zonedNow } from './lib/util.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function createApp({ config, log, llm, stt, tts, queue, fetchImpl = fetch, services, store } = {}) {
  const problems = checkConfig(config, stepNames);
  if (problems.length) throw new Error(`invalid config:\n- ${problems.join('\n- ')}`);

  store ||= config.database?.url
    ? createPgStore(config, { connectionString: config.database.url, log: log.child('db') })
    : createStore(config);
  const environment = createEnvironmentService({ config, log: log.child('environment'), fetchImpl });
  const nearby = createNearbyService({ config, log: log.child('nearby'), services });
  const context = createContextService({ config, store, environment, nearby });
  llm ||= createLlm(config.llm, fetchImpl);
  stt ||= createStt(config.stt, fetchImpl);
  tts ||= createTtsEndpoint({ log: log.child('tts') });
  queue ||= createQueue({ url: config.queue.url, log: log.child('queue') });
  const worker = createTtsWorker({ queue, store, tts, log: log.child('tts-worker'), concurrency: config.queue.tts_concurrency, mode: config.queue.worker_mode });
  // domain events for other services: ids and kind only, never the text of a conversation
  const emit = (routingKey, payload) => queue.publishEvent(routingKey, payload);
  if (!llm.ready) log.warn('LLM not configured: elder replies will use the safe fallback', { problem: llm.problem });
  const deps = { config, log: log.child('pipeline'), llm, store, context };
  const msg = config.messages;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Cloud Run puts the client IP in X-Forwarded-For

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
      res.set('access-control-allow-headers', 'content-type, x-request-id, x-user-token, x-voice-label, x-voice-text, x-voice-consent');
      res.set('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use(express.json({ limit: config.server.body_limit }));

  // --- anonymous users: no password. The browser keeps a random token; the server stores only its SHA-256. ---
  const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
  const hashToken = (t) => createHash('sha256').update(t).digest('hex');
  const recentSessions = new Map(); // ip -> timestamps (ms) of sessions created in the last hour
  const sessionRateOk = (ip) => {
    const now = Date.now();
    for (const [k, v] of recentSessions) {
      const kept = v.filter((t) => now - t < 3_600_000);
      if (kept.length) recentSessions.set(k, kept); else recentSessions.delete(k);
    }
    const list = recentSessions.get(ip) || [];
    if (list.length >= config.limits.sessions_per_hour_per_ip) return false;
    list.push(now);
    recentSessions.set(ip, list);
    return true;
  };
  // Sets req.user and req.elderId (the household id). Nothing in a request body or query can choose another household.
  const requireUser = async (req, _res, next) => {
    const token = req.get('x-user-token');
    if (!token || !TOKEN_RE.test(token)) throw new UserError(401, msg.no_session);
    const user = await store.userByTokenHash(hashToken(token));
    if (!user) throw new UserError(401, msg.no_session);
    req.user = user;
    req.elderId = user.householdId;
    next();
  };
  const sessionJson = (u) => ({ user: { id: u.id, name: u.name }, household_code: u.code });
  const text = (v) => (typeof v === 'string' ? v : '');
  const publicTurn = ({ meta, ...t }) => t;

  app.get('/api/health', async (_req, res) => {
    res.json({
      ok: true,
      llm: { provider: llm.name, ready: llm.ready },
      stt: { provider: stt.name, ready: stt.ready },
      tts: { ready: tts.ready, worker: queue.enabled ? { mode: worker.mode, concurrency: worker.concurrency, consuming: worker.consuming } : null },
      queue: await queue.stats(),
      services_loaded: nearby.count(),
    });
  });

  const personaOptions = {
    name: config.persona.name,
    genders: Object.fromEntries(Object.entries(config.persona.genders).map(([k, g]) => [k, g.label])),
    elder_call_names: config.elder_call_names,
  };
  const publicProfile = async (id) => {
    const p = (await store.get(id)).profile;
    return { id, name: p.name, call_name: p.call_name, district: p.district, persona_gender: p.persona_gender };
  };

  app.get('/api/ui-config', (_req, res) => res.json({ ...config.ui, features: config.features, persona: personaOptions }));

  // Frontend sets who the elder is (ตา/ยาย) and whether น้องรัสเซล speaks as male or female.
  app.get('/api/profile', requireUser, async (req, res) => res.json(await publicProfile(req.elderId)));
  app.put('/api/profile', requireUser, async (req, res) => {
    const id = req.elderId;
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
    await store.updateProfile(id, changes);
    res.json(await publicProfile(id));
  });

  app.post('/api/session', async (req, res) => {
    if (!sessionRateOk(req.ip)) throw new UserError(429, msg.too_many_sessions);
    const token = randomBytes(32).toString('base64url');
    const user = await store.createUser({ tokenHash: hashToken(token) });
    res.status(201).json({ token, ...sessionJson(user) });
  });
  app.get('/api/session', requireUser, (req, res) => res.json(sessionJson(req.user)));
  app.post('/api/session/join', requireUser, async (req, res) => {
    const joined = await store.joinHousehold(req.user.id, text(req.body?.code));
    if (!joined) throw new UserError(404, msg.bad_code);
    res.json(sessionJson({ ...req.user, code: joined.code }));
  });
  app.get('/api/state', requireUser, async (req, res) => {
    const id = req.elderId;
    const since = Math.max(0, Number(req.query.since) || 0);
    const e = await store.get(id);
    const now = zonedNow(config.timezone);
    const [env, medications, turns, outbox, latestSeq] = await Promise.all([
      environment.get(e.profile.lat, e.profile.lon, now.hour),
      store.medicationsWithStatus(id, now.date),
      store.recentTurns(id, config.limits.timeline_returned),
      // family messages the elder device has not spoken yet (elder view polls with since=<latest_seq it saw>)
      store.turnsSince(id, since, 'family'),
      store.latestSeq(id),
    ]);
    res.json({
      elder: await publicProfile(id),
      persona: { name: config.persona.name, gender: e.profile.persona_gender },
      features: config.features,
      today: {
        date: now.date,
        environment: env,
        medications,
        all_medication_taken: medications.length ? medications.every((m) => m.taken_today) : null,
      },
      timeline: turns.reverse().map(publicTurn),
      elder_outbox: outbox.map(({ seq, at, elder_speech }) => ({ seq, at, elder_speech })),
      latest_seq: latestSeq,
      ui: config.ui,
    });
  });

  const sttPerMinute = createRateLimiter({ max: config.limits.stt_per_minute, windowMs: 60_000 });
  const sttPerDay = createRateLimiter({ max: config.limits.stt_per_day, windowMs: 86_400_000 });
  // Browser records with MediaRecorder, converts to 16-bit WAV and posts the raw bytes here.
  app.post('/api/stt', requireUser,
    express.raw({ type: ['audio/wav', 'audio/x-wav', 'audio/wave'], limit: config.limits.stt_max_bytes }),
    async (req, res) => {
      if (!sttPerMinute.take(req.user.id) || !sttPerDay.take(req.user.id)) throw new UserError(429, msg.stt_busy);
      const wav = req.body;
      const info = Buffer.isBuffer(wav) ? inspectWav(wav) : null;
      if (!info || info.seconds <= 0) throw new UserError(400, msg.stt_bad_audio);
      if (info.seconds > config.limits.stt_max_seconds) throw new UserError(413, msg.stt_too_big);
      if (!stt.ready) {
        log.error('stt not configured', { problem: stt.problem });
        throw new UserError(503, msg.stt_failed);
      }
      let transcript;
      try {
        transcript = await stt.transcribe(wav);
      } catch (e) {
        log.error('stt failed', { provider: stt.name, error: e.message });
        throw new UserError(502, msg.stt_failed);
      }
      res.json({ text: transcript, seconds: Math.round(info.seconds * 10) / 10, provider: stt.name });
    });
  // --- voice profile: one reference clip per household, stored in Neon (bytea). Consent is required and recorded. ---
  const CONSENT_TEXT = 'เป็นเสียงของฉันเอง / ได้รับอนุญาตจากเจ้าของเสียงแล้ว';
  const voiceSaves = createRateLimiter({ max: 10, windowMs: 3_600_000 });
  const header = (req, name) => {
    try {
      return decodeURIComponent(req.get(name) || '').trim();
    } catch {
      return '';
    }
  };
  const voiceMeta = (p) => p && { id: p.id, label: p.label, seconds: Math.round(p.seconds * 10) / 10, created_at: p.created_at };
  app.get('/api/voice', requireUser, async (req, res) => {
    res.json({ profile: voiceMeta(await store.getVoiceProfile(req.elderId)) });
  });
  app.put('/api/voice', requireUser,
    express.raw({ type: ['audio/wav', 'audio/x-wav', 'audio/wave'], limit: 2_000_000 }),
    async (req, res) => {
      if (!voiceSaves.take(req.user.id)) throw new UserError(429, msg.voice_busy);
      if (req.get('x-voice-consent') !== 'confirmed') throw new UserError(400, msg.voice_consent);
      const label = header(req, 'x-voice-label');
      if (!label || label.length > 40) throw new UserError(400, msg.voice_label);
      const refText = header(req, 'x-voice-text');
      if (refText.length < 10 || refText.length > 400) throw new UserError(400, msg.voice_bad_audio);
      const info = Buffer.isBuffer(req.body) ? inspectWav(req.body) : null;
      if (!info || info.channels !== 1 || info.sampleRate < 16000 || info.sampleRate > 48000) throw new UserError(400, msg.voice_bad_audio);
      if (info.seconds < 9 || info.seconds > 16) throw new UserError(400, msg.voice_length);
      await store.saveVoiceProfile(req.elderId, {
        id: randomUUID(), label, ref_text: refText, audio: req.body, seconds: info.seconds, consent_text: CONSENT_TEXT, created_by: req.user.id,
      });
      res.status(201).json({ profile: voiceMeta(await store.getVoiceProfile(req.elderId)) });
    });
  app.delete('/api/voice', requireUser, async (req, res) => {
    await store.deleteVoiceProfile(req.elderId);
    res.json({ ok: true });
  });
  // Past conversation for the "ประวัติ" screen: newest day first, messages in order within a day.
  app.get('/api/history', requireUser, async (req, res) => {
    const turns = await store.recentTurns(req.elderId, config.limits.turns_kept);
    const days = new Map();
    for (const t of turns) {
      if (!t.input || !t.elder_speech || !['elder', 'game'].includes(t.kind)) continue;
      const date = zonedNow(config.timezone, new Date(t.at)).date;
      if (!days.has(date)) days.set(date, []);
      days.get(date).push({ at: t.at, you: t.input, bot: t.elder_speech });
    }
    res.json({ days: [...days.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([date, items]) => ({ date, items })) });
  });
  app.post('/api/elder/speak', requireUser, async (req, res) => {
    const ctx = await runPipeline('elder_speech', { elderId: req.elderId, input: text(req.body?.transcript) }, deps);
    if (ctx.turn) emit('chat.turn', { household_id: req.elderId, turn_seq: ctx.turn.seq, kind: 'elder' });
    if (ctx.source === 'emergency_rule') emit('emergency.1669', { household_id: req.elderId, turn_seq: ctx.turn?.seq ?? null });
    res.json({ ...ctx.result, source: ctx.source ?? null, seq: ctx.turn?.seq ?? null });
  });

  app.post('/api/family/send', requireUser, async (req, res) => {
    if (!config.features.family_channel) throw new UserError(404, msg.feature_disabled);
    const ctx = await runPipeline('family_message', { elderId: req.elderId, input: text(req.body?.text) }, deps);
    if (ctx.turn) emit('chat.turn', { household_id: req.elderId, turn_seq: ctx.turn.seq, kind: 'family' });
    res.json({ ...ctx.result, source: ctx.source ?? null, seq: ctx.turn?.seq ?? null, medication_added: ctx.meta.medication_added ?? null });
  });

  app.put('/api/medications', requireUser, async (req, res) => {
    const id = req.elderId;
    const list = req.body?.medications;
    const ok = Array.isArray(list) && list.length <= config.limits.medications_max && list.every((m) => m
      && typeof m.name === 'string' && m.name.trim() && m.name.length <= 60
      && typeof m.time === 'string' && TIME_RE.test(m.time)
      && (m.note == null || (typeof m.note === 'string' && m.note.length <= 100)));
    if (!ok) throw new UserError(400, msg.invalid_medications);
    res.json({ medications: await store.setMedications(id, list.map((m) => ({ id: m.id, name: m.name.trim(), time: m.time, note: m.note }))) });
  });

  // Resets only the caller's own household (turns, doses taken, medication list back to the default).
  app.post('/api/demo/reset', requireUser, async (req, res) => {
    await store.resetHousehold(req.elderId);
    res.json({ ok: true });
  });

  // Riddle game. Each exchange is saved as a turn so it shows up in the history screen like normal chat.
  mountGameRoutes(app, {
    requireUser,
    games: createGames({ riddles: loadRiddles(ROOT) }),
    onExchange: async (req, { you, bot }) => {
      const turn = await store.addTurn(req.elderId, {
        kind: 'game', input: you, source: 'game', elder_speech: bot, family_summary: '', risk_level: 'normal', topics: ['game'], suggested_action: '', meta: {},
      });
      emit('chat.turn', { household_id: req.elderId, turn_seq: turn.seq, kind: 'game' });
    },
  });
  // Cloned-voice replies through the HF Inference Endpoint (HF_TTS_ENDPOINT_URL + HF_TTS_TOKEN). Off when not configured.
  mountTtsRoutes(app, { requireUser, store, tts, queue, worker, log: log.child('tts'), rpcTimeoutMs: config.queue.rpc_timeout_ms });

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
  app.use((err, req, res, _next) => {
    if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.too.large' && req.path === '/api/stt') return res.status(413).json({ error: msg.stt_too_big });
    if (err.type === 'entity.too.large' && req.path === '/api/voice') return res.status(413).json({ error: msg.voice_length });
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      return res.status(400).json({ error: msg.bad_request });
    }
    log.error('unhandled error', { error: err.message, stack: err.stack });
    res.status(500).json({ error: msg.server_error });
  });

  return { app, store, deps, queue, worker };
}
