// Small in-memory sliding-window limiter (per process). Good enough for one Cloud Run instance.
export function createRateLimiter({ max, windowMs }) {
  const hits = new Map(); // key -> timestamps
  return {
    /** true if the call is allowed (and counted). */
    take(key, now = Date.now()) {
      const kept = (hits.get(key) || []).filter((t) => now - t < windowMs);
      if (kept.length >= max) {
        hits.set(key, kept);
        return false;
      }
      kept.push(now);
      hits.set(key, kept);
      if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
      return true;
    },
  };
}
