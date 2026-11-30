// Real-time PM2.5 + feels-like temperature from Open-Meteo, classified by config/rules/environment.json.
// On failure returns null: callers must tell the LLM that data is unavailable, never invent numbers.

export function classify(bands, value) {
  if (typeof value !== 'number') return null;
  const b = bands.find((x) => (x.max != null ? value <= x.max : x.lt != null ? value < x.lt : true));
  return b ? { id: b.id, label: b.label, index: bands.indexOf(b) } : null;
}

/** Pick the lowest-risk window of `window_hours` consecutive hours left today. */
export function saferWindow(hours, rules, nowHour) {
  const g = rules.going_out;
  const usable = hours.filter((h) => h.hour >= Math.max(nowHour, g.earliest_hour) && h.hour < g.latest_hour);
  let best = null;
  for (let i = 0; i + g.window_hours <= usable.length; i++) {
    const w = usable.slice(i, i + g.window_hours);
    if (w.some((h, j) => j && h.hour !== w[j - 1].hour + 1)) continue;
    const maxFeels = Math.max(...w.map((h) => h.feels_like ?? -Infinity));
    const maxPm = Math.max(...w.map((h) => h.pm25 ?? -Infinity));
    const risk = Math.max(classify(rules.heat.bands, maxFeels)?.index ?? 0, classify(rules.pm25.bands, maxPm)?.index ?? 0);
    const score = risk * 1000 + maxFeels;
    if (!best || score < best.score) {
      best = { score, from: w[0].hour, to: w.at(-1).hour + 1, max_feels_like: maxFeels, max_pm25: Number.isFinite(maxPm) ? maxPm : null };
    }
  }
  if (!best) return null;
  const hh = (h) => `${String(h).padStart(2, '0')}:00`;
  return { from: hh(best.from), to: hh(best.to), max_feels_like: best.max_feels_like, max_pm25: best.max_pm25 };
}

export function createEnvironmentService({ config, log, fetchImpl = fetch }) {
  const rules = config.rules.environment;
  const cache = new Map();

  async function getJson(base, params) {
    const url = `${base}?${new URLSearchParams(params)}`;
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(rules.timeout_ms) });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(base).host}`);
    return r.json();
  }

  async function load(lat, lon, nowHour) {
    const common = { latitude: lat, longitude: lon, timezone: config.timezone, forecast_days: 1 };
    const [wx, aq] = await Promise.allSettled([
      getJson(rules.forecast_url, { ...common, current: 'temperature_2m,relative_humidity_2m,apparent_temperature', hourly: 'apparent_temperature' }),
      getJson(rules.air_quality_url, { ...common, current: 'pm2_5', hourly: 'pm2_5' }),
    ]);
    for (const r of [wx, aq]) if (r.status === 'rejected') log.warn('open-meteo request failed', { error: r.reason?.message });
    const w = wx.value?.current;
    const a = aq.value?.current;
    if (!w && !a) return null;

    const byHour = new Map();
    const add = (series, key) => (series?.time || []).forEach((t, i) => {
      const hour = Number(t.slice(11, 13));
      byHour.set(hour, { hour, ...byHour.get(hour), [key]: series[key === 'feels_like' ? 'apparent_temperature' : 'pm2_5'][i] });
    });
    add(wx.value?.hourly, 'feels_like');
    add(aq.value?.hourly, 'pm25');
    const hours = [...byHour.values()].sort((x, y) => x.hour - y.hour);

    const pm25 = a?.pm2_5 ?? null;
    const feels = w?.apparent_temperature ?? null;
    return {
      pm25,
      pm25_level: classify(rules.pm25.bands, pm25),
      feels_like: feels,
      heat_level: classify(rules.heat.bands, feels),
      temperature: w?.temperature_2m ?? null,
      humidity: w?.relative_humidity_2m ?? null,
      observed_at: w?.time || a?.time || null,
      fetched_at: new Date().toISOString(),
      safer_window_today: hours.length ? saferWindow(hours, rules, nowHour) : null,
      source: rules.source_label,
    };
  }

  return {
    async get(lat, lon, nowHour) {
      const key = `${lat.toFixed(3)},${lon.toFixed(3)},${nowHour}`;
      const hit = cache.get(key);
      if (hit && Date.now() < hit.until) return hit.value;
      let value = null;
      try {
        value = await load(lat, lon, nowHour);
      } catch (e) {
        log.warn('environment unavailable', { error: e.message });
      }
      cache.set(key, { value, until: Date.now() + (value ? rules.cache_ms : rules.failure_cache_ms) });
      return value;
    },
    clear: () => cache.clear(),
  };
}
