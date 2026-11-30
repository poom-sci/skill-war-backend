// Server-side speech-to-text. One interface: transcribe(wavBuffer) -> string. Provider chosen by STT_PROVIDER.
// Used when the browser has no Web Speech API or it fails (Chrome "network", Arc, in-app browsers).
async function postForm(fetchImpl, url, headers, form, timeoutMs) {
  const r = await fetchImpl(url, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) {
    const text = (await r.text().catch(() => '')).slice(0, 200);
    throw new Error(`STT HTTP ${r.status}: ${text}`);
  }
  return r.json();
}
const wavForm = (wav, fields) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v) form.set(k, v);
  form.set('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav'); // explicit type: Typhoon rejects octet-stream
  return form;
};
// Typhoon and OpenAI expose the same /audio/transcriptions shape, only the base URL, model and language param differ.
const PROVIDERS = {
  async typhoon(cfg, wav, fetchImpl) {
    const base = (cfg.baseUrl || 'https://api.opentyphoon.ai/v1').replace(/\/$/, '');
    const j = await postForm(fetchImpl, `${base}/audio/transcriptions`, { authorization: `Bearer ${cfg.apiKey}` },
      wavForm(wav, { model: cfg.model || 'typhoon-asr-realtime' }), cfg.timeout_ms);
    return j.text ?? '';
  },
  async openai(cfg, wav, fetchImpl) {
    const base = (cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const j = await postForm(fetchImpl, `${base}/audio/transcriptions`, { authorization: `Bearer ${cfg.apiKey}` },
      wavForm(wav, { model: cfg.model || 'gpt-4o-mini-transcribe', language: 'th' }), cfg.timeout_ms);
    return j.text ?? '';
  },
};
export function createStt(cfg, fetchImpl = fetch) {
  const fn = PROVIDERS[cfg.provider];
  const problem = !cfg.provider ? 'STT_PROVIDER is not set'
    : !fn ? `unknown STT_PROVIDER "${cfg.provider}" (known: ${Object.keys(PROVIDERS).join(', ')})`
      : !cfg.apiKey ? 'STT_API_KEY is required' : null;
  return {
    name: cfg.provider || 'none',
    ready: !problem,
    problem,
    async transcribe(wav) {
      if (problem) throw new Error(problem);
      return String(await fn(cfg, wav, fetchImpl)).trim();
    },
  };
}

/** Returns { sampleRate, seconds } for a 16-bit PCM RIFF/WAVE buffer, or null if it is not one we accept. */
export function inspectWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let fmt = null;
  let dataBytes = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 8 + 16 <= buf.length) {
      fmt = { format: buf.readUInt16LE(pos + 8), channels: buf.readUInt16LE(pos + 10), sampleRate: buf.readUInt32LE(pos + 12), bits: buf.readUInt16LE(pos + 22) };
    } else if (id === 'data') {
      dataBytes = Math.min(size, buf.length - (pos + 8));
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (!fmt || dataBytes == null || fmt.format !== 1 || fmt.bits !== 16 || !fmt.channels || !fmt.sampleRate) return null;
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, seconds: dataBytes / (fmt.sampleRate * fmt.channels * 2) };
}
