// POST /api/tts { text } -> audio/wav in the user's cloned voice.
//   cached sentence            -> answered at once from the cache (Neon), no queue, no HF call
//   queue enabled (AMQP_URL)   -> publish a job to skillwar.tts.jobs and wait for the worker's reply (RPC, <= 25s)
//   queue disabled/unreachable -> call the HF endpoint directly
// 204 = no voice profile, 503 = not available right now: the page then speaks with the device voice.
// POST /api/tts/warmup -> wake the HF endpoint (scale-to-zero) when the app opens.
import { createRateLimiter } from '../lib/rateLimit.js';
import { ttsKey } from '../lib/ttsKey.js';

const DIRECT_FALLBACK_CODES = new Set(['NOT_CONNECTED', 'LOST', 'DISABLED', 'CLOSED']);

export function mountTtsRoutes(app, { requireUser, store, tts, queue, worker, log, maxChars = 300, perHour = 300, rpcTimeoutMs = 25_000 }) {
  const limiter = createRateLimiter({ max: perHour, windowMs: 3_600_000 });
  const sendWav = (res, wav, source, started) => {
    res.set('content-type', 'audio/wav');
    res.set('cache-control', 'private, max-age=3600');
    res.set('x-tts-source', source);
    res.set('x-tts-ms', String(Date.now() - started));
    res.send(Buffer.from(wav));
  };

  app.post('/api/tts/warmup', requireUser, async (_req, res) => {
    if (!tts.ready) return res.json({ ready: false });
    tts.warmup().catch(() => {});
    res.json({ ready: true });
  });

  app.post('/api/tts', requireUser, async (req, res) => {
    const started = Date.now();
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, maxChars) : '';
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (!tts.ready) return res.status(503).json({ error: 'voice clone is not configured' });
    if (!limiter.take(req.user.id)) return res.status(429).json({ error: 'too many voice requests' });
    const profile = await store.getVoiceProfile(req.elderId);
    if (!profile) return res.status(204).end();
    const key = ttsKey(profile.id, text);

    const cached = await store.getTtsCache(key);
    if (cached) return sendWav(res, cached.wav, 'cache', started);

    if (queue?.enabled) {
      let reply = null;
      try {
        await worker?.acquire();
        try {
          reply = await queue.rpc({ household_id: req.elderId, voice_id: profile.id, text, deadline: Date.now() + rpcTimeoutMs }, { timeoutMs: rpcTimeoutMs });
        } finally {
          worker?.release();
        }
      } catch (e) {
        if (!DIRECT_FALLBACK_CODES.has(e.code)) {
          log?.warn?.('tts queue failed', { code: e.code || 'ERR', error: e.message, ms: Date.now() - started });
          return res.status(503).json({ error: e.code === 'TIMEOUT' ? 'voice clone timed out' : 'voice clone is not ready' });
        }
        log?.warn?.('queue unreachable, calling the endpoint directly', { code: e.code });
      }
      if (reply) {
        const got = reply.ok ? await store.getTtsCache(key) : null;
        if (!got) return res.status(503).json({ error: 'voice clone is not ready' });
        log?.info?.('tts ok', { via: 'queue', ms: Date.now() - started, gen_seconds: got.seconds, chars: text.length });
        return sendWav(res, got.wav, 'queue', started);
      }
    }

    // direct call (no queue configured, or the broker is unreachable right now)
    const full = await store.getVoiceProfile(req.elderId, { audio: true });
    if (!full?.audio) return res.status(204).end();
    const out = await tts.synthesize({ text, refAudio: full.audio, refText: full.ref_text, voiceId: full.id });
    if (!out) return res.status(503).json({ error: 'voice clone is not ready' });
    await store.putTtsCache(key, req.elderId, out.wav, out.seconds).catch(() => {});
    log?.info?.('tts ok', { via: 'direct', ms: Date.now() - started, gen_seconds: out.seconds, chars: text.length });
    sendWav(res, out.wav, 'direct', started);
  });
}
