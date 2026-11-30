/** Error whose message is safe (and friendly Thai) to show to users. */
export class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Replace {name} placeholders. Unknown placeholders are left as-is. */
export function fill(template, vars) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
}

export function fillDeep(obj, vars) {
  if (typeof obj === 'string') return fill(obj, vars);
  if (Array.isArray(obj)) return obj.map((v) => fillDeep(v, vars));
  if (obj && typeof obj === 'object') return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fillDeep(v, vars)]));
  return obj;
}

/** Parse JSON from an LLM reply, tolerating ```json fences or text around the object. */
export function extractJson(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a === -1 || b <= a) throw new Error('no JSON object in reply');
    return JSON.parse(s.slice(a, b + 1));
  }
}

/** Current date/time parts in the given IANA time zone. */
export function zonedNow(timeZone, now = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map((x) => [x.type, x.value]),
  );
  const weekday = new Intl.DateTimeFormat('th-TH', { timeZone, weekday: 'long' }).format(now);
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, hour: +p.hour, minute: +p.minute, weekday };
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const r = (d) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}
