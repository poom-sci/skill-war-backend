// Consumes skillwar.tts.jobs and calls the HF endpoint. Runs inside every app process; all instances share one queue.
//
// Concurrency: prefetch = TTS_CONCURRENCY (set it to the number of HF replicas). Cloud Run only gives CPU to an instance
// while it is serving a request, so by default (mode "demand") an instance consumes only while one of its own /api/tts
// requests is in flight; an idle, CPU-throttled instance would otherwise hold jobs it cannot work on. With
// --no-cpu-throttling use TTS_WORKER_MODE=always.
import { ttsKey } from '../lib/ttsKey.js';

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

export function createTtsWorker({ queue, store, tts, log, concurrency = 1, mode = 'demand', retries = 2, retryDelayMs = 500, sleep = sleepMs }) {
  let sub = null;
  let subscribing = null;
  let demand = 0;
  let processing = 0;
  const active = () => queue.enabled && tts.ready;

  async function handle(job) {
    processing += 1;
    try {
      if (!job?.household_id || !job?.voice_id || typeof job.text !== 'string' || !job.text) return { ok: false, error: 'bad_job' };
      if (job.deadline && Date.now() > job.deadline) return null; // the requester already gave up: drop silently
      const key = ttsKey(job.voice_id, job.text);
      const hit = await store.getTtsCache(key);
      if (hit) return { ok: true, key, seconds: hit.seconds, cached: true };
      const profile = await store.getVoiceProfile(job.household_id, { audio: true });
      if (!profile?.audio || profile.id !== job.voice_id) return { ok: false, error: 'no_voice' };
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (job.deadline && Date.now() > job.deadline) return null;
        const out = await tts.synthesize({ text: job.text, refAudio: profile.audio, refText: profile.ref_text, voiceId: profile.id });
        if (out) {
          await store.putTtsCache(key, job.household_id, out.wav, out.seconds);
          return { ok: true, key, seconds: out.seconds };
        }
        log?.warn?.('tts attempt failed', { attempt: attempt + 1, of: retries + 1 });
        if (attempt < retries) await sleep(retryDelayMs * 2 ** attempt);
      }
      // ids and sizes only: the DLQ is for diagnosing outages, not for keeping what people said
      await queue.sendToDlq({ reason: 'tts_unavailable', attempts: retries + 1, household_id: job.household_id, voice_id: job.voice_id, key, chars: job.text.length });
      return { ok: false, error: 'tts_unavailable' };
    } finally {
      processing -= 1;
      maybeStop();
    }
  }

  async function subscribe() {
    if (sub) return;
    subscribing ||= queue.consumeJobs(handle, { prefetch: concurrency })
      .then((s) => { sub = s; })
      .finally(() => { subscribing = null; });
    await subscribing;
  }
  function maybeStop() {
    if (mode !== 'demand' || !sub || demand > 0 || processing > 0) return;
    const s = sub;
    sub = null;
    s.stop().catch(() => {});
  }

  return {
    mode,
    concurrency,
    handle, // exported for tests
    /** Called once at process start. In "always" mode this begins consuming right away. */
    async start() {
      if (!active()) return false;
      if (mode === 'always') await subscribe().catch((e) => log?.warn?.('worker subscribe failed', { error: e.message }));
      return true;
    },
    /** A /api/tts request on this instance is about to publish a job: make sure this instance can work on it too. */
    async acquire() {
      demand += 1;
      if (mode === 'demand' && active()) await subscribe();
    },
    release() {
      demand = Math.max(0, demand - 1);
      maybeStop();
    },
    get consuming() {
      return Boolean(sub);
    },
    async stop() {
      const s = sub;
      sub = null;
      await s?.stop().catch(() => {});
    },
  };
}
