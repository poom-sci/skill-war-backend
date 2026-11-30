// The synthesized-audio cache on both stores (memory always; Postgres when TEST_DATABASE_URL is set).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createPgStore } from '../src/services/pgStore.js';
import { createStore } from '../src/services/store.js';

const config = loadConfig({});
const variants = [['memory', () => createStore(config)]];
if (process.env.TEST_DATABASE_URL) variants.push(['postgres', () => createPgStore(config, { connectionString: process.env.TEST_DATABASE_URL })]);

for (const [name, make] of variants) {
  test(`${name}: tts cache stores, returns, caps per household and is deleted with the voice`, async () => {
    const store = make();
    await store.migrate?.();
    const hh = async (n) => (await store.createUser({ tokenHash: `hash-${name}-${n}-${Math.random()}` })).householdId;
    const [h1, h2] = [await hh(1), await hh(2)];
    assert.equal(await store.getTtsCache('missing'), null);
    const wav = Buffer.from('RIFF....WAVE');
    await store.putTtsCache(`${name}-k1`, h1, wav, 1.5);
    const got = await store.getTtsCache(`${name}-k1`);
    assert.deepEqual(Buffer.from(got.wav), wav);
    assert.equal(got.seconds, 1.5);
    await store.putTtsCache(`${name}-k1`, h1, Buffer.from('other'), 9); // same key: first write wins
    assert.deepEqual(Buffer.from((await store.getTtsCache(`${name}-k1`)).wav), wav);

    for (let i = 0; i < 5; i++) await store.putTtsCache(`${name}-cap-${i}`, h2, wav, 1, 3);
    const kept = [];
    for (let i = 0; i < 5; i++) if (await store.getTtsCache(`${name}-cap-${i}`)) kept.push(i);
    assert.equal(kept.length, 3, 'only the newest 3 are kept per household');
    assert.ok(await store.getTtsCache(`${name}-k1`), 'another household is unaffected');

    await store.saveVoiceProfile(h1, { id: crypto.randomUUID(), label: 'x', ref_text: 'ข้อความต้นแบบยาวพอสมควร', audio: Buffer.from('a'), seconds: 11, consent_text: 'ok' });
    assert.equal(await store.deleteVoiceProfile(h1), true);
    assert.equal(await store.getTtsCache(`${name}-k1`), null, 'audio derived from the voice goes with it');
    await store.close();
  });
}
