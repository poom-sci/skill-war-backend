import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGames, loadRiddles, normalize, MAX_TRIES } from '../src/services/games.js';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const riddles = loadRiddles(root);
const games = createGames({ riddles, random: () => 0 });

test('riddle bank loads and every riddle has an answer and a hint', () => {
  assert.ok(riddles.length >= 20);
  for (const r of riddles) assert.ok(r.hint, r.id);
  assert.equal(new Set(riddles.map((r) => r.id)).size, riddles.length);
});

test('normalize strips spaces and polite words', () => {
  assert.equal(normalize(' หวี ค่ะ '), 'หวี');
  assert.equal(normalize('คิดว่าเป็นนาฬิกาครับ'), 'คิดนาฬิกา');
});

test('start skips excluded riddles', () => {
  const r = games.start(['r01']);
  assert.notEqual(r.id, 'r01');
  assert.match(r.speech, /อะไรเอ่ย/);
});

test('correct answers are accepted with polite words and aliases', () => {
  assert.equal(games.answer('r03', 'หวีค่ะ', 1).correct, true);
  assert.equal(games.answer('r03', 'น่าจะเป็นเลื่อยนะ', 1).correct, true);
  assert.equal(games.answer('r04', 'นาฬิกา', 2).done, true);
});

test('wrong answers give a hint, then reveal on the last try', () => {
  const first = games.answer('r02', 'แม่น้ำ', 1);
  assert.equal(first.correct, false);
  assert.equal(first.done, false);
  assert.equal(first.tries_left, MAX_TRIES - 1);
  assert.ok(first.speech.includes('รถวิ่ง'));
  const last = games.answer('r02', 'แม่น้ำ', MAX_TRIES);
  assert.equal(last.done, true);
  assert.equal(last.answer, 'ถนน');
});

test('unknown riddle id returns null and empty answers are wrong', () => {
  assert.equal(games.answer('nope', 'อะไรก็ได้', 1), null);
  assert.equal(games.answer('r01', '   ', 1).correct, false);
});

import { createTtsEndpoint } from '../src/services/ttsEndpoint.js';

test('tts endpoint client is off without config and decodes audio when on', async () => {
  assert.equal(createTtsEndpoint({ url: '', token: '' }).ready, false);
  const wav = Buffer.from('RIFFfake');
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.inputs.text, 'สวัสดีค่ะ');
    return { ok: true, status: 200, json: async () => ({ audio_base64: wav.toString('base64'), sample_rate: 24000, seconds: 1.2 }) };
  };
  const tts = createTtsEndpoint({ url: 'https://x', token: 't', fetchImpl });
  const out = await tts.synthesize({ text: 'สวัสดีค่ะ', refAudioUrl: 'https://r', refText: 'ทดสอบ' });
  assert.equal(out.sampleRate, 24000);
  assert.ok(out.wav.equals(wav));
  const cold = createTtsEndpoint({ url: 'https://x', token: 't', fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(await cold.synthesize({ text: 'ก', refAudioUrl: 'https://r', refText: 'ข' }), null);
});

test('tts endpoint client sends the reference clip as base64', async () => {
  let sent;
  const fetchImpl = async (_u, init) => {
    sent = JSON.parse(init.body).inputs;
    return { ok: true, status: 200, json: async () => ({ audio_base64: Buffer.from('RIFF').toString('base64'), sample_rate: 24000 }) };
  };
  const tts = createTtsEndpoint({ url: 'https://x', token: 't', fetchImpl });
  const out = await tts.synthesize({ text: 'สวัสดีครับ', refAudio: Buffer.from('wavbytes'), refText: 'ข้อความต้นแบบ', voiceId: 'v1' });
  assert.ok(out);
  assert.equal(sent.ref_audio_base64, Buffer.from('wavbytes').toString('base64'));
  assert.equal(sent.ref_audio_url, undefined);
  assert.equal(sent.voice_id, 'v1');
});
