// End-to-end API tests with a fake LLM and fake Open-Meteo. The fakes exist only in tests.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

const config = loadConfig({});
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

async function start(cfg) {
  const created = createApp({ config: cfg, log: silent, llm, fetchImpl: fakeFetch, services });
  const server = created.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { server, store: created.store, base: `http://127.0.0.1:${server.address().port}` };
}

// main app = default config (family channel off); familyApp = same config with the family channel on
let main;
let familyApp;
let base;
before(async () => {
  main = await start(config);
  familyApp = await start({ ...config, features: { ...config.features, family_channel: true } });
  base = main.base;
});
after(() => {
  main.server.close();
  familyApp.server.close();
});
beforeEach(() => {
  replies.length = 0;
  llm.calls.length = 0;
  main.store.reset();
  familyApp.store.reset();
});

const send = (method, url, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const post = (path, body, b = base) => send('POST', b + path, body);
const put = (path, body, b = base) => send('PUT', b + path, body);
const get = (path, b = base) => fetch(b + path).then(async (r) => ({ status: r.status, body: await r.json() }));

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

test('profile switch: ตา + female persona changes prompt and fixed safety text', async () => {
  const p = await put('/api/profile', { call_name: 'ตา', persona_gender: 'female' });
  assert.equal(p.status, 200);
  assert.deepEqual([p.body.call_name, p.body.persona_gender], ['ตา', 'female']);
  const em = await post('/api/elder/speak', { transcript: 'เจ็บหน้าอก' });
  assert.match(em.body.elder_speech, /^ตาคะ /);
  assert.doesNotMatch(em.body.elder_speech, /ครับ/);
  replies.push(elderReply());
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' });
  assert.match(llm.calls[0].system, /Call the elder "ตา"/);
  assert.match(llm.calls[0].system, /End sentences with "ค่ะ"/);
  assert.equal((await post('/api/elder/speak', { transcript: '' })).body.elder_speech, 'ตาพูดอีกครั้งได้ไหมคะ');
});

test('profile rejects unknown values', async () => {
  assert.equal((await put('/api/profile', { call_name: 'ป้า' })).status, 400);
  assert.equal((await put('/api/profile', { persona_gender: 'robot' })).status, 400);
  assert.equal((await put('/api/profile', {})).status, 400);
});

test('grandchild context can be turned off in config', async () => {
  const off = await start({ ...config, persona: { ...config.persona, context: { ...config.persona.context, enabled: false } } });
  try {
    replies.push(elderReply());
    await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' }, off.base);
    assert.doesNotMatch(llm.calls[0].system, /ROLE: GRANDCHILD/);
    assert.match(llm.calls[0].system, /Call the elder "ยาย"/);
  } finally {
    off.server.close();
  }
});

test('family channel is off by default', async () => {
  const r = await post('/api/family/send', { text: 'ถามยายว่ากินข้าวยัง' });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /ยังไม่เปิดใช้งาน/);
  assert.equal(llm.calls.length, 0);
  assert.equal((await get('/api/ui-config')).body.features.family_channel, false);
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

test('family channel on: message is relayed through the elder outbox and can add a reminder', async () => {
  const fb = familyApp.base;
  replies.push({ elder_speech: 'ยายครับ หลานฝากเตือนกินยาตอน 20:00 นะครับ', intent: 'reminder', sets_medication_reminder: { name: 'ยาเบาหวาน', time: '20:00' } });
  const r = await post('/api/family/send', { text: 'เตือนยายกินยาเบาหวานสองทุ่ม' }, fb);
  assert.equal(r.status, 200);
  assert.match(r.body.elder_speech, /สองทุ่ม/);
  assert.equal(r.body.medication_added, 'ยาเบาหวาน');
  assert.match(llm.calls[0].system, /ROLE: GRANDCHILD/);
  const s = await get('/api/state?since=0', fb);
  assert.equal(s.body.elder_outbox.length, 1);
  assert.equal((await get(`/api/state?since=${s.body.latest_seq}`, fb)).body.elder_outbox.length, 0);
});

test('family channel on: elder prompt allows mentioning the family', async () => {
  replies.push(elderReply());
  await post('/api/elder/speak', { transcript: 'สวัสดีจ้ะ' }, familyApp.base);
  assert.match(llm.calls[0].system, /family dashboard is ON/);
});

test('family LLM failure returns a friendly Thai error', async () => {
  replies.push('x', 'y');
  const r = await post('/api/family/send', { text: 'ถามยายว่ากินข้าวยัง' }, familyApp.base);
  assert.equal(r.status, 503);
  assert.match(r.body.error, /ไม่สำเร็จ/);
});

test('bad input never leaks raw errors', async () => {
  const bad = await fetch(`${base}/api/elder/speak`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /ไม่ถูกต้อง/);
  const meds = await fetch(`${base}/api/medications`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ medications: [{ name: 'ยา', time: '25:00' }] }) });
  assert.equal(meds.status, 400);
  assert.equal((await get('/api/nope')).status, 404);
});
