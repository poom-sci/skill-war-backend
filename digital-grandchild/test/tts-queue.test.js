// /api/tts through the queue (fake broker), the worker (retries, DLQ, deadline), the audio cache, events and health.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createQueue, NAMES } from '../src/services/queue.js';
import { createFakeBroker } from '../testlib/fakeBroker.js';

const silent = createLogger({ level: 'error', out: { write() {} } });
const wavBytes = (seconds, rate = 24000) => {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
};
const llm = { name: 'fake', ready: true, async complete() { return JSON.stringify({ elder_speech: 'สวัสดีครับยาย', family_summary: 'คุยทั่วไป', risk_level: 'normal', topics: [], suggested_action: '', medication_taken: null }); } };
const stt = { name: 'fake', ready: false };

function fakeTts({ delayMs = 0, failTimes = 0, ready = true } = {}) {
  const t = {
    ready, calls: 0, inflight: 0, maxInflight: 0, failTimes,
    async warmup() { return true; },
    async synthesize({ text }) {
      t.calls += 1;
      t.inflight += 1;
      t.maxInflight = Math.max(t.maxInflight, t.inflight);
      try {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (t.failTimes > 0) { t.failTimes -= 1; return null; }
        return { wav: wavBytes(1 + (text.length % 3) / 10), sampleRate: 24000, seconds: 1 };
      } finally {
        t.inflight -= 1;
      }
    },
  };
  return t;
}

const running = [];
afterEach(async () => {
  while (running.length) {
    const a = running.pop();
    a.server.close();
    await a.queue.close();
  }
});

async function boot({ broker = createFakeBroker(), tts = fakeTts(), queueOn = true, mode = 'demand', concurrency = 1, rpcMs = 25000, queueOpts = {} } = {}) {
  const config = loadConfig({});
  config.queue = { url: queueOn ? 'amqp://fake' : null, tts_concurrency: concurrency, worker_mode: mode, rpc_timeout_ms: rpcMs };
  const queue = createQueue({ url: config.queue.url, connect: broker.connect, backoff: { min: 5, max: 20 }, statsTtlMs: 0, ...queueOpts });
  const created = createApp({ config, log: silent, llm, stt, tts, queue, fetchImpl: async () => new Response('{}', { status: 500 }) });
  await created.store.migrate?.();
  const server = created.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const app = { ...created, server, base, broker, tts, queue };
  running.push(app);
  if (queueOn) {
    await queue.start();
    await created.worker.start();
  }
  const { token } = await (await fetch(`${base}/api/session`, { method: 'POST' })).json();
  app.token = token;
  app.call = (method, path, body, headers = {}) => fetch(base + path, { method, headers: { 'x-user-token': token, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  app.setVoice = () => fetch(`${base}/api/voice`, {
    method: 'PUT',
    headers: {
      'x-user-token': token, 'content-type': 'audio/wav', 'x-voice-consent': 'confirmed',
      'x-voice-label': encodeURIComponent('เสียงทดสอบ'), 'x-voice-text': encodeURIComponent('วันนี้อากาศดีมากเลยนะคะ ฉันอยากชวนคุณยายออกไปเดินเล่น'),
    },
    body: wavBytes(12),
  });
  app.tts_ = (text) => app.call('POST', '/api/tts', { text });
  return app;
}

test('queue path: first request is synthesized by the worker, the same sentence is then served from the cache', async () => {
  const a = await boot();
  assert.equal((await a.setVoice()).status, 201);
  const r1 = await a.tts_('สวัสดีครับคุณยาย');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('content-type'), 'audio/wav');
  assert.equal(r1.headers.get('x-tts-source'), 'queue');
  assert.equal((await r1.arrayBuffer()).byteLength > 44, true);
  assert.equal(a.tts.calls, 1);
  const r2 = await a.tts_('สวัสดีครับคุณยาย');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-tts-source'), 'cache');
  assert.equal(a.tts.calls, 1, 'cache hit must not reach the endpoint');
  const r3 = await a.tts_('ข้อความใหม่ครับ');
  assert.equal(r3.headers.get('x-tts-source'), 'queue');
  assert.equal(a.tts.calls, 2);
});

test('no voice profile = 204 and nothing is queued', async () => {
  const a = await boot();
  assert.equal((await a.tts_('สวัสดี')).status, 204);
  assert.equal(a.broker.messagesIn(NAMES.jobs).length, 0);
  assert.equal(a.tts.calls, 0);
});

test('jobs carry ids, text and a deadline only: no audio travels through the queue', async () => {
  const a = await boot();
  await a.setVoice();
  await a.tts_('ทดสอบข้อความ');
  const job = a.broker.sent.find((m) => m.queue === NAMES.jobs);
  assert.ok(job);
  assert.deepEqual(Object.keys(job.payload).sort(), ['deadline', 'household_id', 'text', 'voice_id']);
  assert.ok(job.size < 400, `job is ${job.size} bytes`);
});

test('concurrency: the worker never runs more than TTS_CONCURRENCY synthesis calls at once', async () => {
  const a = await boot({ tts: fakeTts({ delayMs: 25 }), concurrency: 1 });
  await a.setVoice();
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => a.tts_(`ประโยคที่ ${i} ครับ`)));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  assert.equal(a.tts.maxInflight, 1);
  assert.equal(a.tts.calls, 6);
  const b = await boot({ tts: fakeTts({ delayMs: 25 }), concurrency: 3 });
  await b.setVoice();
  await Promise.all(Array.from({ length: 6 }, (_, i) => b.tts_(`ประโยคที่ ${i} ครับ`)));
  assert.equal(b.tts.maxInflight, 3);
});

test('endpoint cold (fails twice) is retried and then succeeds', async () => {
  const a = await boot({ tts: fakeTts({ failTimes: 2 }) });
  await a.setVoice();
  const r = await a.tts_('ปลุกตัวเองครับ');
  assert.equal(r.status, 200);
  assert.equal(a.tts.calls, 3);
  assert.equal(a.broker.messagesIn(NAMES.dlq).length, 0);
});

test('endpoint down: 2 retries, then the job goes to the DLQ (ids only) and the page gets 503', async () => {
  const a = await boot({ tts: fakeTts({ failTimes: 99 }) });
  await a.setVoice();
  const r = await a.tts_('ข้อความลับห้ามเก็บ');
  assert.equal(r.status, 503);
  assert.equal(a.tts.calls, 3);
  const dlq = a.broker.messagesIn(NAMES.dlq);
  assert.equal(dlq.length, 1);
  assert.equal(dlq[0].reason, 'tts_unavailable');
  assert.equal(dlq[0].attempts, 3);
  assert.equal(JSON.stringify(dlq[0]).includes('ข้อความลับ'), false, 'the DLQ must not keep what people said');
});

test('worker too slow: the request times out with 503 after rpc_timeout_ms', async () => {
  const a = await boot({ tts: fakeTts({ delayMs: 400 }), rpcMs: 80 });
  await a.setVoice();
  const t0 = Date.now();
  const r = await a.tts_('ช้ามากครับ');
  assert.equal(r.status, 503);
  assert.ok(Date.now() - t0 < 350);
});

test('a job whose requester already gave up (deadline passed) is dropped without calling the endpoint', async () => {
  const a = await boot();
  await a.setVoice();
  const profile = await a.store.getVoiceProfile((await (await a.call('GET', '/api/state')).json()).elder.id);
  assert.ok(profile);
  const out = await a.worker.handle({ household_id: (await (await a.call('GET', '/api/state')).json()).elder.id, voice_id: profile.id, text: 'หมดเวลาแล้ว', deadline: Date.now() - 1000 });
  assert.equal(out, null);
  assert.equal(a.tts.calls, 0);
});

test('no queue configured: /api/tts calls the endpoint directly and still caches', async () => {
  const a = await boot({ queueOn: false });
  await a.setVoice();
  const r1 = await a.tts_('โดยตรงครับ');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-tts-source'), 'direct');
  assert.equal((await a.tts_('โดยตรงครับ')).headers.get('x-tts-source'), 'cache');
  assert.equal(a.tts.calls, 1);
});

test('broker unreachable: /api/tts falls back to a direct call instead of failing', async () => {
  const broker = createFakeBroker();
  broker.failNextConnects(10_000);
  const a = await boot({ broker, queueOpts: { backoff: { min: 5, max: 10 } } });
  await a.setVoice();
  const r = await a.tts_('ไม่มีคิวครับ');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-tts-source'), 'direct');
});

test('HF endpoint not configured: 503 and the warmup says not ready', async () => {
  const a = await boot({ tts: fakeTts({ ready: false }) });
  await a.setVoice();
  assert.equal((await a.tts_('x')).status, 503);
  assert.deepEqual(await (await a.call('POST', '/api/tts/warmup', {})).json(), { ready: false });
});

test('deleting the voice also deletes the audio generated from it', async () => {
  const a = await boot({ queueOn: false });
  await a.setVoice();
  await a.tts_('จะถูกลบครับ');
  const elder = (await (await a.call('GET', '/api/state')).json()).elder.id;
  const profile = await a.store.getVoiceProfile(elder);
  const { ttsKey } = await import('../src/lib/ttsKey.js');
  assert.ok(await a.store.getTtsCache(ttsKey(profile.id, 'จะถูกลบครับ')));
  assert.equal((await a.call('DELETE', '/api/voice')).status, 200);
  assert.equal(await a.store.getTtsCache(ttsKey(profile.id, 'จะถูกลบครับ')), null);
});

test('worker mode "demand" consumes only while a request is in flight; "always" consumes from start', async () => {
  const a = await boot({ mode: 'demand' });
  await a.setVoice();
  assert.equal(a.broker.consumersOn(NAMES.jobs), 0);
  await a.tts_('ตามต้องการครับ');
  assert.equal(a.broker.consumersOn(NAMES.jobs), 0, 'released after the request');
  const b = await boot({ mode: 'always' });
  assert.equal(b.broker.consumersOn(NAMES.jobs), 1);
  assert.equal(b.worker.consuming, true);
});

test('events: chat.turn carries ids and kind only; emergency.1669 on an emergency', async () => {
  const a = await boot();
  const speak = (transcript) => a.call('POST', '/api/elder/speak', { transcript }).then((r) => r.json());
  await speak('สวัสดีจ้ะ วันนี้เหงาๆ');
  await speak('เจ็บหน้าอก หายใจไม่ค่อยออก');
  const turns = a.broker.events.filter((e) => e.routingKey === 'chat.turn');
  const emergencies = a.broker.events.filter((e) => e.routingKey === 'emergency.1669');
  assert.equal(turns.length, 2);
  assert.equal(emergencies.length, 1);
  for (const e of a.broker.events) {
    assert.equal(e.exchange, NAMES.events);
    assert.deepEqual(Object.keys(e.payload).filter((k) => !['household_id', 'turn_seq', 'kind', 'at'].includes(k)), []);
  }
  assert.equal(turns[0].payload.kind, 'elder');
  assert.equal(JSON.stringify(a.broker.events).includes('เหงา'), false, 'events must not carry conversation text');
  for (const name of a.broker.touched) assert.ok(name.startsWith('skillwar.'), `touched ${name}`);
});

test('/api/health shows the queue state and backlog; "disabled" without a queue', async () => {
  const a = await boot();
  const h = await (await fetch(`${a.base}/api/health`)).json();
  assert.equal(h.queue.state, 'connected');
  assert.equal(h.queue.jobs_pending, 0);
  assert.equal(h.tts.ready, true);
  assert.equal(h.tts.worker.concurrency, 1);
  const b = await boot({ queueOn: false });
  const hb = await (await fetch(`${b.base}/api/health`)).json();
  assert.deepEqual(hb.queue, { state: 'disabled' });
  assert.equal(hb.tts.worker, null);
});
