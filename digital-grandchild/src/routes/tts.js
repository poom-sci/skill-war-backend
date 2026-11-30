// POST /api/tts { text } -> audio/wav ด้วยเสียงที่ผู้ใช้ตั้งไว้ (ผ่าน HF Inference Endpoint)
// ถ้ายังไม่มีเสียงต้นแบบ endpoint ไม่พร้อม หรือสร้างไม่ทัน ตอบ JSON 204/503 แล้วหน้าบ้านใช้เสียงเครื่องแทน
// POST /api/tts/warmup -> ปลุก endpoint (scale-to-zero) ตอนเปิดแอป
import { createRateLimiter } from '../lib/rateLimit.js';

export function mountTtsRoutes(app, { requireUser, store, tts, log, maxChars = 300, perHour = 300 }) {
  const limiter = createRateLimiter({ max: perHour, windowMs: 3_600_000 });

  app.post('/api/tts/warmup', requireUser, async (_req, res) => {
    if (!tts.ready) return res.json({ ready: false });
    tts.warmup().catch(() => {});
    res.json({ ready: true });
  });

  app.post('/api/tts', requireUser, async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, maxChars) : '';
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (!tts.ready) return res.status(503).json({ error: 'voice clone is not configured' });
    if (!limiter.take(req.user.id)) return res.status(429).json({ error: 'too many voice requests' });
    const profile = await store.getVoiceProfile(req.elderId, { audio: true });
    if (!profile?.audio) return res.status(204).end();
    const started = Date.now();
    const out = await tts.synthesize({ text, refAudio: profile.audio, refText: profile.ref_text, voiceId: profile.id });
    if (!out) return res.status(503).json({ error: 'voice clone is not ready' });
    log?.info?.('tts ok', { ms: Date.now() - started, gen_seconds: out.seconds, chars: text.length });
    res.set('content-type', 'audio/wav');
    res.set('cache-control', 'private, max-age=3600');
    res.send(out.wav);
  });
}
