// Request shape sent to the HF endpoint: default nfe_step is 16 (about twice as fast as 32 on the same hardware).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTtsEndpoint } from '../src/services/ttsEndpoint.js';

const okFetch = (seen) => async (_url, init) => {
  seen.push(JSON.parse(init.body));
  return new Response(JSON.stringify({ audio_base64: Buffer.from('RIFF').toString('base64'), sample_rate: 24000, seconds: 1.5 }), { status: 200 });
};
const base = { text: 'สวัสดีครับ', refAudio: Buffer.from('wav'), refText: 'ข้อความต้นแบบ', voiceId: 'v1' };

test('synthesize uses nfe_step 16 by default', async () => {
  const seen = [];
  const tts = createTtsEndpoint({ url: 'https://tts.test', token: 't', fetchImpl: okFetch(seen) });
  const out = await tts.synthesize(base);
  assert.equal(out.seconds, 1.5);
  assert.equal(seen[0].inputs.nfe_step, 16);
});
test('synthesize still honours an explicit nfeStep', async () => {
  const seen = [];
  const tts = createTtsEndpoint({ url: 'https://tts.test', token: 't', fetchImpl: okFetch(seen) });
  await tts.synthesize({ ...base, nfeStep: 32 });
  assert.equal(seen[0].inputs.nfe_step, 32);
});
test('not configured or cold endpoint returns null so the page falls back to the device voice', async () => {
  assert.equal(await createTtsEndpoint({ url: '', token: '' }).synthesize(base), null);
  const cold = createTtsEndpoint({ url: 'https://tts.test', token: 't', fetchImpl: async () => new Response('{}', { status: 503 }) });
  assert.equal(await cold.synthesize(base), null);
});
