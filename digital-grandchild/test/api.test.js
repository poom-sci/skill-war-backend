// End-to-end API tests with a fake LLM and fake Open-Meteo. The fakes exist only in tests.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

// Runs against the in-memory store by default; set TEST_DATABASE_URL to run the same suite against Postgres.
const config = loadConfig({ DATABASE_URL: process.env.TEST_DATABASE_URL });
const silent = createLogger({ level: 'error', out: { write() {} } });

const replies = [];
const llm = {
  name: 'fake', ready: true, calls: [],
  async complete(req) {
    this.calls.push(req);
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return typeof r === 'string' ? r : JSON.stringify(r);
  },
};

const stt = { name: 'fake', ready: true, calls: [], reply: 'วันนี้ปวดเข่านิดหน่อย', async transcribe(wav) { this.calls.push(wav.length); if (this.reply instanceof Error) throw this.reply; return this.reply; } };
const fakeFetch = async (url) => {
  const u = String(url);
  const time = Array.from({ length: 24 }, (_, h) => `2026-11-30T${String(h).padStart(2, '0')}:00`);
  const body = u.includes('air-quality')
    ? { current: { time: '2026-11-30T10:00', pm2_5: 42.3 }, hourly: { time, pm2_5: time.map(() => 30) } }
    : { current: { time: '2026-11-30T10:00', temperature_2m: 33, relative_humidity_2m: 60, apparent_temperature: 38.4 }, hourly: { time, apparent_temperature: time.map(() => 35) } };
  return new Response(JSON.stringify(body), { status: 200 });
};

const services = [
  { name: 'ศูนย์ทดสอบ ก', type: 'health_center', lat: 13.87, lon: 100.6, address: 'x', source: 'test fixture' },
];

// main app = default config (family channel off); fam app = same config with the family channel on
async function start(cfg) {
  const created = createApp({ config: cfg, log: silent, llm, stt, fetchImpl: fakeFetch, services });
  await created.store.migrate?.();
  const server = created.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { server, store: created.store, base: `http://127.0.0.1:${server.address().port}` };
}
const stop = async (a) => {
  a.server.close();
  await a.store.close();
};
let main;
let fam;
let base;
let token; // the current test's anonymous user on the main app
let ftoken; // ... and on the family-channel app
before(async () => {
  main = await start(config);
  fam = await start({ ...config, features: { ...config.features, family_channel: true } });
  base = main.base;
});
after(async () => {
  await Promise.all([stop(main), stop(fam)]);
});
const newSession = async (b = base) => (await fetch(`${b}/api/session`, { method: 'POST' })).json();
beforeEach(async () => {
  replies.length = 0;
  llm.calls.length = 0;
  token = (await newSession()).token; // every test gets a fresh user with a fresh household
  ftoken = (await newSession(fam.base)).token;
});
const auth = (t) => ({ 'x-user-token': t ?? token });
const send = (method, path, body, t, b = base) => fetch(b + path, { method, headers: { 'content-type': 'application/json', ...auth(t) }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const post = (path, body, t, b) => send('POST', path, body, t, b);
const put = (path, body, t, b) => send('PUT', path, body, t, b);
const get = (path, t, b = base) => fetch(b + path, { headers: auth(t) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const elderReply = (over = {}) => ({
  elder_speech: 'ดีค่ะยาย วันนี้ร้อน 38 องศา ออกไปตอน 17:00 นะคะ',
  family_summary: 'ยายจะไปตลาด วันนี้ร้อนระดับเตือนภัย',
  risk_level: 'watch', topics: ['going_out'], suggested_action: 'โทรเตือนยายเรื่องดื่มน้ำ', medication_taken: null, ...over,
});

test('emergency skips the LLM and returns urgent', async () => {
  const r = await post('/api/elder/speak', { transcript: 'เจ็บหน้าอก หายใจไม่ค่อยออก' });
  assert.equal(r.status, 200);
  assert.equal(r.body.risk_level, 'urgent');
  assert.equal(r.body.source, 'emergency_rule');
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(r.body.trace.steps.map((s) => s.step), ['preprocess', 'emergency_check', 'record_turn']);
  assert.ok(r.body.trace.skipped.includes('llm_json'));
  assert.equal(r.body.trace.llm_calls, 0);
  assert.equal(r.body.trace.emergency_rule, 'เจ็บหน้าอก');
  const s = await get('/api/state');
  assert.equal(s.body.timeline[0].risk_level, 'urgent');
});

test('trace shows every step, context used and flags for a normal turn', async () => {
  replies.push(elderReply({ risk_level: 'normal' }));
  const r = await post('/api/elder/speak', { transcript: 'ปวดหัว กินยาความดันเพิ่มอีกเม็ดได้ไหม' });
  const t = r.body.trace;
  assert.deepEqual(t.steps.map((s) => s.step),
    ['preprocess', 'emergency_check', 'build_context', 'detect_flags', 'llm_json', 'thai_speech', 'apply_medication', 'record_turn']);
  assert.equal(t.llm_calls, 1);
  assert.deepEqual(t.flags, ['medicine_dose_question']);
  assert.equal(r.body.risk_level, 'watch'); // raised from normal by the flag
  assert.equal(t.context_used.environment, true);
  assert.deepEqual(t.context_used.nearby_services, ['ศูนย์ทดสอบ ก (0.5 กม.)']);
  assert.match(JSON.parse(llm.calls[0].user.split('\n')[1]).must_follow[0], /pharmacist/);
});

test('normal speech goes through the LLM with real context and Thai number conversion', async () => {
  replies.push(elderReply());
  const r = await post('/api/elder/speak', { transcript: 'จะไปตลาดสายๆ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.source, 'llm');
  assert.match(r.body.elder_speech, /สามสิบแปด องศา/);
  assert.match(r.body.elder_speech, /ห้าโมงเย็น/);
  const sent = JSON.parse(llm.calls[0].user.split('\n')[1]);
  assert.equal(sent.environment.pm25_ug_m3, 42.3);
  assert.equal(sent.environment.heat_level, 'เตือนภัย');
  assert.equal(sent.advice_flags.hot_for_going_out, true);
  assert.equal(sent.nearby_services[0].name, 'ศูนย์ทดสอบ ก');
  assert.match(llm.calls[0].system, /ROLE: GRANDCHILD \("น้องรัสเซล"\)/);
  assert.match(llm.calls[0].system, /Refer to yourself ONLY as "รัสเซล"/);
  assert.match(llm.calls[0].system, /NO family member connected/);
  assert.doesNotMatch(llm.calls[0].system, /\{(call_name|self|end|q_end|na_end|persona_context|family_rule)\}/);
});

test('invalid JSON is retried once', async () => {
  replies.push('ขอโทษค่ะ ไม่ใช่ JSON', elderReply());
  const r = await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  assert.equal(r.body.source, 'llm');
  assert.equal(llm.calls.length, 2);
  assert.equal(r.body.trace.llm_calls, 2);
  assert.match(llm.calls[1].user, /Return ONLY valid JSON/);
});

test('two invalid replies give the safe fallback', async () => {
  replies.push('{bad', elderReply({ risk_level: 'very high' }));
  const r = await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.source, 'fallback');
  assert.equal(r.body.risk_level, 'watch');
});

test('LLM timeout gives fallback without a retry', async () => {
  replies.push(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
  const r = await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  assert.equal(r.body.source, 'fallback');
  assert.equal(llm.calls.length, 1);
});

test('empty transcript asks again without calling the LLM or recording', async () => {
  const r = await post('/api/elder/speak', { transcript: '  ' });
  assert.equal(r.body.reask, true);
  assert.equal(r.body.elder_speech, 'ยายพูดอีกครั้งได้ไหมครับ');
  assert.equal(llm.calls.length, 0);
  assert.equal((await get('/api/state')).body.timeline.length, 0);
});

test('medication_taken marks today\'s dose', async () => {
  replies.push(elderReply({ medication_taken: true, risk_level: 'normal' }));
  await post('/api/elder/speak', { transcript: 'กินแล้วจ้ะ' });
  const s = await get('/api/state');
  assert.equal(s.body.today.medications[0].taken_today, true);
  assert.equal(s.body.today.all_medication_taken, true);
});

test('family message is relayed through the elder outbox and can add a reminder', async () => {
  replies.push({ elder_speech: 'ยายคะ หลานฝากเตือนกินยาตอน 20:00 นะคะ', intent: 'reminder', sets_medication_reminder: { name: 'ยาเบาหวาน', time: '20:00' } });
  const r = await post('/api/family/send', { text: 'เตือนยายกินยาเบาหวานสองทุ่ม' }, ftoken, fam.base);
  assert.equal(r.status, 200);
  assert.match(r.body.elder_speech, /สองทุ่ม/);
  assert.equal(r.body.medication_added, 'ยาเบาหวาน');
  const s = await get('/api/state?since=0', ftoken, fam.base);
  assert.equal(s.body.elder_outbox.length, 1);
  assert.equal((await get(`/api/state?since=${s.body.latest_seq}`, ftoken, fam.base)).body.elder_outbox.length, 0);
});

test('family LLM failure returns a friendly Thai error', async () => {
  replies.push('x', 'y');
  const r = await post('/api/family/send', { text: 'ถามยายว่ากินข้าวยัง' }, ftoken, fam.base);
  assert.equal(r.status, 503);
  assert.match(r.body.error, /ไม่สำเร็จ/);
});

test('bad input never leaks raw errors', async () => {
  const bad = await fetch(`${base}/api/elder/speak`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth() }, body: '{oops' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /ไม่ถูกต้อง/);
  const meds = await fetch(`${base}/api/medications`, { method: 'PUT', headers: { 'content-type': 'application/json', ...auth() }, body: JSON.stringify({ medications: [{ name: 'ยา', time: '25:00' }] }) });
  assert.equal(meds.status, 400);
  assert.equal((await get('/api/nope')).status, 404);
});

test('POST /api/session creates an anonymous user with no password', async () => {
  const s = await newSession();
  assert.match(s.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(s.user.name, /^ผู้ใช้ \d{4}$/);
  assert.match(s.household_code, /^[A-HJ-NP-Z2-9]{8}$/);
  const me = await get('/api/session', s.token);
  assert.equal(me.body.user.id, s.user.id);
  assert.equal(me.body.household_code, s.household_code);
  assert.equal('token' in me.body, false);
});
test('protected routes reject a missing, malformed or unknown token', async () => {
  for (const t of [undefined, 'short', 'x'.repeat(43)]) {
    const headers = t === undefined ? {} : { 'x-user-token': t };
    for (const [method, path] of [['GET', '/api/state'], ['POST', '/api/elder/speak'], ['POST', '/api/family/send'], ['PUT', '/api/medications'], ['POST', '/api/demo/reset'], ['GET', '/api/session']]) {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(r.status, 401, `${method} ${path} with token ${t}`);
    }
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
test('each user has their own timeline, medications and outbox', async () => {
  const other = (await newSession(fam.base)).token;
  replies.push(elderReply({ medication_taken: true, risk_level: 'normal' }));
  await post('/api/elder/speak', { transcript: 'กินยาแล้วจ้ะ' }, ftoken, fam.base);
  replies.push({ elder_speech: 'ยายคะ หลานฝากเตือนนะคะ', intent: 'reminder', sets_medication_reminder: { name: 'ยาเบาหวาน', time: '20:00' } });
  await post('/api/family/send', { text: 'เตือนยายกินยาเบาหวานสองทุ่ม' }, ftoken, fam.base);
  const mine = (await get('/api/state?since=0', ftoken, fam.base)).body;
  assert.equal(mine.timeline.length, 2);
  assert.equal(mine.today.medications.length, 2);
  assert.equal(mine.elder_outbox.length, 1);
  const theirs = (await get('/api/state?since=0', other, fam.base)).body;
  assert.equal(theirs.timeline.length, 0);
  assert.equal(theirs.today.medications.length, 1);
  assert.equal(theirs.today.medications[0].taken_today, false);
  assert.equal(theirs.elder_outbox.length, 0);
  assert.equal(theirs.latest_seq, 0);
  assert.notEqual(theirs.elder.id, mine.elder.id);
});
test('the LLM context only contains the caller\'s own history', async () => {
  const other = (await newSession()).token;
  replies.push(elderReply(), elderReply());
  await post('/api/elder/speak', { transcript: 'ข้อความลับของคนแรก' });
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' }, other);
  assert.equal(llm.calls[1].user.includes('ข้อความลับของคนแรก'), false);
});
test('a request cannot choose another household by id', async () => {
  const other = await newSession(fam.base);
  const otherId = (await get('/api/state', other.token, fam.base)).body.elder.id;
  replies.push({ elder_speech: 'ยายคะ', intent: 'chat', sets_medication_reminder: null });
  await post('/api/family/send', { text: 'ทดสอบข้อความ', elder_id: otherId }, ftoken, fam.base);
  assert.equal((await get('/api/state', other.token, fam.base)).body.timeline.length, 0);
  assert.equal((await get('/api/state', ftoken, fam.base)).body.timeline.length, 1);
  const viaQuery = (await get(`/api/state?elder_id=${otherId}`, ftoken, fam.base)).body;
  assert.notEqual(viaQuery.elder.id, otherId);
});
test('joining with a household code shares the household; bad codes are rejected', async () => {
  const owner = await newSession();
  const family = await newSession();
  replies.push(elderReply());
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' }, owner.token);
  assert.equal((await post('/api/session/join', { code: 'ZZZZZZZZ' }, family.token)).status, 404);
  assert.equal((await post('/api/session/join', {}, family.token)).status, 404);
  const joined = await post('/api/session/join', { code: ` ${owner.household_code.toLowerCase()} ` }, family.token);
  assert.equal(joined.status, 200);
  assert.equal(joined.body.household_code, owner.household_code);
  assert.equal((await get('/api/state', family.token)).body.timeline.length, 1);
});
test('demo reset only clears the caller\'s household', async () => {
  const other = (await newSession()).token;
  replies.push(elderReply(), elderReply());
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' }, other);
  assert.equal((await post('/api/demo/reset', {})).status, 200);
  assert.equal((await get('/api/state')).body.timeline.length, 0);
  assert.equal((await get('/api/state', other)).body.timeline.length, 1);
});

const wavBytes = (seconds, { rate = 24000, channels = 1 } = {}) => {
  const n = Math.round(seconds * rate * channels);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * channels * 2, 28); b.writeUInt16LE(channels * 2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
};
const sendWav = (path, body, headers = {}, t) => fetch(base + path, { method: path === '/api/voice' ? 'PUT' : 'POST', headers: { 'content-type': 'audio/wav', ...auth(t), ...headers }, body })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
test('POST /api/stt transcribes WAV audio and validates input', async () => {
  const ok = await sendWav('/api/stt', wavBytes(2, { rate: 16000 }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.text, 'วันนี้ปวดเข่านิดหน่อย');
  assert.equal((await sendWav('/api/stt', Buffer.from('not audio at all, definitely not a wav file header'))).status, 400);
  assert.equal((await sendWav('/api/stt', wavBytes(45, { rate: 16000 }))).status, 413);
  assert.equal((await fetch(`${base}/api/stt`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wavBytes(1) })).status, 401);
  stt.reply = new Error('provider down');
  const bad = await sendWav('/api/stt', wavBytes(2, { rate: 16000 }));
  stt.reply = 'ok';
  assert.equal(bad.status, 502);
  assert.match(bad.body.error, /ไม่สำเร็จ/);
});
test('GET /api/history groups the caller\'s conversation by day', async () => {
  replies.push(elderReply(), elderReply());
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  await post('/api/elder/speak', { transcript: 'วันนี้ไปตลาดมา' });
  const h = await get('/api/history');
  assert.equal(h.status, 200);
  assert.equal(h.body.days.length, 1);
  assert.deepEqual(h.body.days[0].items.map((i) => i.you), ['สวัสดีจ้ะ', 'วันนี้ไปตลาดมา']);
  const other = await get('/api/history', (await newSession()).token);
  assert.deepEqual(other.body.days, []);
});
test('voice profile: consent, length and format are enforced; saved per household; deletable', async () => {
  const meta = { 'x-voice-label': encodeURIComponent('เสียงหลานนุ่น'), 'x-voice-text': encodeURIComponent('วันนี้อากาศดีมากเลยนะคะ ฉันอยากชวนคุณยายออกไปเดินเล่น'), 'x-voice-consent': 'confirmed' };
  assert.equal((await get('/api/voice')).body.profile, null);
  assert.equal((await sendWav('/api/voice', wavBytes(12), { ...meta, 'x-voice-consent': 'no' })).status, 400);
  assert.equal((await sendWav('/api/voice', wavBytes(3), meta)).status, 400);
  assert.equal((await sendWav('/api/voice', wavBytes(20), meta)).status, 400);
  assert.equal((await sendWav('/api/voice', wavBytes(12, { channels: 2 }), meta)).status, 400);
  assert.equal((await sendWav('/api/voice', wavBytes(12), { ...meta, 'x-voice-label': '' })).status, 400);
  const saved = await sendWav('/api/voice', wavBytes(12), meta);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.profile.label, 'เสียงหลานนุ่น');
  assert.equal((await get('/api/voice')).body.profile.seconds, 12);
  assert.equal((await get('/api/voice', (await newSession()).token)).body.profile, null);
  assert.equal((await fetch(`${base}/api/voice`, { method: 'DELETE', headers: auth() })).status, 200);
  assert.equal((await get('/api/voice')).body.profile, null);
});

test('riddle game: start, wrong then right answer, and exchanges appear in history', async () => {
  const start = await post('/api/games/riddle/start', { exclude: [] });
  assert.equal(start.status, 200);
  assert.ok(start.body.id && start.body.question);
  const wrong = await post('/api/games/riddle/answer', { id: start.body.id, answer: 'ตอบมั่วไปก่อน', attempt: 1 });
  assert.equal(wrong.status, 200);
  assert.equal(wrong.body.correct, false);
  assert.equal(wrong.body.done, false);
  const reveal = await post('/api/games/riddle/answer', { id: start.body.id, answer: 'ไม่รู้', attempt: 3 });
  assert.equal(reveal.body.done, true);
  const right = await post('/api/games/riddle/answer', { id: start.body.id, answer: reveal.body.answer, attempt: 1 });
  assert.equal(right.body.correct, true);
  assert.equal((await post('/api/games/riddle/answer', { id: start.body.id, answer: '' })).status, 400);
  assert.equal((await post('/api/games/riddle/answer', { id: 'nope', answer: 'x' })).status, 404);
  assert.equal((await fetch(`${base}/api/games/riddle/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  const h = await get('/api/history');
  assert.ok(h.body.days[0].items.length >= 4);
  assert.equal(h.body.days[0].items[0].you, 'ขอเล่นเกมทายปริศนา');
});

test('profile switch: ตา + female persona changes prompt and fixed safety text', async () => {
  const p = await put('/api/profile', { call_name: 'ตา', persona_gender: 'female' });
  assert.equal(p.status, 200);
  assert.deepEqual([p.body.call_name, p.body.persona_gender], ['ตา', 'female']);
  assert.equal((await get('/api/profile')).body.call_name, 'ตา');
  const em = await post('/api/elder/speak', { transcript: 'เจ็บหน้าอก' });
  assert.match(em.body.elder_speech, /^ตาคะ /);
  assert.doesNotMatch(em.body.elder_speech, /ครับ/);
  replies.push(elderReply());
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  assert.match(llm.calls[0].system, /Call the elder "ตา"/);
  assert.match(llm.calls[0].system, /End sentences with "ค่ะ"/);
  assert.equal((await post('/api/elder/speak', { transcript: '' })).body.elder_speech, 'ตาพูดอีกครั้งได้ไหมคะ');
  // another user is unaffected
  assert.equal((await get('/api/profile', (await newSession()).token)).body.call_name, 'ยาย');
});
test('profile rejects unknown values and needs a session', async () => {
  assert.equal((await put('/api/profile', { call_name: 'ป้า' })).status, 400);
  assert.equal((await put('/api/profile', { persona_gender: 'robot' })).status, 400);
  assert.equal((await put('/api/profile', {})).status, 400);
  assert.equal((await fetch(`${base}/api/profile`)).status, 401);
});
test('grandchild context can be turned off in config', async () => {
  const off = await start({ ...config, persona: { ...config.persona, context: { ...config.persona.context, enabled: false } } });
  try {
    const t = (await newSession(off.base)).token;
    replies.push(elderReply());
    await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' }, t, off.base);
    assert.doesNotMatch(llm.calls[0].system, /ROLE: GRANDCHILD/);
    assert.match(llm.calls[0].system, /Call the elder "ยาย"/);
  } finally {
    await stop(off);
  }
});
test('family channel is off by default', async () => {
  const r = await post('/api/family/send', { text: 'ถามยายว่ากินข้าวยัง' });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /ยังไม่เปิดใช้งาน/);
  assert.equal(llm.calls.length, 0);
  assert.equal((await get('/api/ui-config')).body.features.family_channel, false);
});
