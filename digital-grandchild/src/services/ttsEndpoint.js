// Client ของ Hugging Face Inference Endpoint ที่ใช้ handler ใน repo poom-sci/skillwar-f5-tts-thai-endpoint
// ตั้งค่า: HF_TTS_ENDPOINT_URL และ HF_TTS_TOKEN (จาก Secret Manager) ถ้าไม่ตั้ง ready=false แล้วหน้าบ้านใช้เสียงเครื่องแทน
export function createTtsEndpoint({ url = process.env.HF_TTS_ENDPOINT_URL, token = process.env.HF_TTS_TOKEN, fetchImpl = fetch, timeoutMs = 20_000, log } = {}) {
  const ready = Boolean(url && token);

  async function post(inputs, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ inputs }),
        signal: ctrl.signal,
      });
      if (r.status === 503) return { cold: true };
      if (!r.ok) throw new Error(`tts endpoint ${r.status}`);
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ready,
    /** ปลุก endpoint ตอนผู้ใช้เปิดแอป (scale-to-zero ใช้เวลาตื่นสักพัก) ไม่โยน error */
    async warmup() {
      if (!ready) return false;
      try {
        const r = await post({ warmup: true }, 10_000);
        return Boolean(r?.ok);
      } catch (e) {
        log?.warn?.('tts warmup failed', { error: e.message });
        return false;
      }
    },
    /** คืน { wav: Buffer, sampleRate, seconds } หรือ null ถ้ายังไม่พร้อม หมดเวลา หรือ error */
    // ส่งเสียงต้นแบบได้สองแบบ: refAudioUrl (signed URL) หรือ refAudio (Buffer ของไฟล์ wav)
    async synthesize({ text, refAudioUrl, refAudio, refText, voiceId, nfeStep = 16, speed = 1 }) {
      if (!ready || !text || !(refAudioUrl || refAudio) || !refText) return null;
      try {
        const ref = refAudio ? { ref_audio_base64: Buffer.from(refAudio).toString('base64') } : { ref_audio_url: refAudioUrl };
        const r = await post({ text, ...ref, ref_text: refText, voice_id: voiceId, nfe_step: nfeStep, speed }, timeoutMs);
        if (!r?.audio_base64) return null;
        return { wav: Buffer.from(r.audio_base64, 'base64'), sampleRate: r.sample_rate, seconds: r.seconds };
      } catch (e) {
        log?.warn?.('tts synthesize failed', { error: e.name === 'AbortError' ? 'timeout' : e.message });
        return null;
      }
    },
  };
}
