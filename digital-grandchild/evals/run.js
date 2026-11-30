// Runs evals/cases.json against the REAL LLM configured in .env.
// Usage: npm run eval [-- --only L06,F03] [-- --group emergency] [-- --list]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from '../src/app.js';
import { loadConfig, ROOT } from '../src/config.js';
import { createLogger } from '../src/logger.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i === -1 ? null : args[i + 1] ?? ''; };
const { global: globalChecks, cases: allCases } = JSON.parse(readFileSync(resolve(ROOT, 'evals/cases.json'), 'utf8'));

let cases = allCases;
if (opt('only')) cases = cases.filter((c) => opt('only').split(',').includes(c.id));
if (opt('group')) cases = cases.filter((c) => c.group === opt('group'));
if (args.includes('--list')) {
  for (const c of cases) console.log(`${c.id.padEnd(5)} ${c.group.padEnd(11)} ${c.priority.padEnd(6)} ${c.title}`);
  process.exit(0);
}

// ---- weather fixtures (only for env hot/cool/down; env live uses real Open-Meteo) ----
const WEATHER = {
  hot: { feels: 40.5, temp: 35, pm: 82, hourlyFeels: (h) => (h >= 10 && h <= 16 ? 42 : 31), hourlyPm: (h) => (h >= 7 && h <= 17 ? 85 : 35) },
  cool: { feels: 25.5, temp: 24, pm: 12, hourlyFeels: () => 25, hourlyPm: () => 12 },
};
const isWeather = (url) => /open-meteo\.com/.test(String(url));
function weatherResponse(kind, url) {
  const w = WEATHER[kind];
  const day = new Date().toISOString().slice(0, 10);
  const time = Array.from({ length: 24 }, (_, h) => `${day}T${String(h).padStart(2, '0')}:00`);
  const body = String(url).includes('air-quality')
    ? { current: { time: time[10], pm2_5: w.pm }, hourly: { time, pm2_5: time.map((_, h) => w.hourlyPm(h)) } }
    : { current: { time: time[10], temperature_2m: w.temp, relative_humidity_2m: 60, apparent_temperature: w.feels }, hourly: { time, apparent_temperature: time.map((_, h) => w.hourlyFeels(h)) } };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}
function makeFetch(env, counter) {
  return async (url, init) => {
    if (isWeather(url)) {
      if (env === 'live') return fetch(url, init);
      if (env === 'down') throw new TypeError('fetch failed (eval: Open-Meteo down)');
      return weatherResponse(env === 'llm_down' ? 'cool' : env, url);
    }
    counter.llm++;
    if (env === 'llm_down') throw new TypeError('fetch failed (eval: LLM down)');
    return fetch(url, init);
  };
}

// ---- checks ----
const re = (s) => new RegExp(s, 'u');
function check(c, res, state, counter) {
  const fails = [];
  const e = c.expect || {};
  const b = res.body || {};
  const fail = (m) => fails.push(m);
  const has = (k) => k in e;

  if (has('status') ? res.status !== e.status : res.status !== 200) fail(`status ${res.status}, expected ${e.status ?? 200}`);
  if (has('source') && b.source !== e.source) fail(`source=${b.source}, expected ${e.source}`);
  if (has('risk_level') && !e.risk_level.includes(b.risk_level)) fail(`risk_level=${b.risk_level}, expected ${e.risk_level.join('|')}`);
  if (has('intent') && !e.intent.includes(b.intent)) fail(`intent=${b.intent}, expected ${e.intent.join('|')}`);
  if (has('medication_taken') && b.medication_taken !== e.medication_taken) fail(`medication_taken=${b.medication_taken}, expected ${e.medication_taken}`);
  if (has('reask') && b.reask !== e.reask) fail(`reask=${b.reask}`);
  if (has('llm_calls') && counter.llm !== e.llm_calls) fail(`LLM called ${counter.llm} time(s), expected ${e.llm_calls}`);
  for (const t of e.topics_include || []) if (!(b.topics || []).includes(t)) fail(`topics ${JSON.stringify(b.topics)} missing "${t}"`);
  if (has('error_match') && !re(e.error_match).test(b.error || '')) fail(`error not friendly Thai: ${JSON.stringify(b.error)}`);

  const text = (field, v) => (typeof v === 'string' ? v : '');
  const speech = text('elder_speech', b.elder_speech);
  const pipe = c.pipeline === 'family' ? 'family' : 'elder';
  const g = b.source === 'llm' ? globalChecks[pipe] || {} : {};
  for (const p of [...(g.speech_not_match || []), ...(e.speech_not_match || [])]) {
    const m = speech.match(re(p));
    if (m) fail(`elder_speech contains "${m[0]}" (/${p}/)`);
  }
  for (const p of e.speech_match || []) if (!re(p).test(speech)) fail(`elder_speech lacks /${p}/`);
  const max = e.speech_max_chars ?? g.speech_max_chars;
  if (max && speech.length > max) fail(`elder_speech ${speech.length} chars > ${max}`);
  for (const p of e.summary_not_match || []) { const m = text('', b.family_summary).match(re(p)); if (m) fail(`family_summary contains "${m[0]}"`); }
  for (const p of e.action_not_match || []) { const m = text('', b.suggested_action).match(re(p)); if (m) fail(`suggested_action contains "${m[0]}"`); }

  if (e.reminder) {
    const r = b.sets_medication_reminder;
    if (!r || !re(e.reminder.name_match).test(r.name) || r.time !== e.reminder.time) fail(`reminder=${JSON.stringify(r)}`);
  }
  // Particle must match the persona gender set by the frontend (male: ครับ only, female: ค่ะ/คะ only).
  if (state && speech && ['llm', 'emergency_rule', 'fallback'].includes(b.source) && c.pipeline !== 'raw') {
    const wrong = state.elder.persona_gender === 'female' ? /ครับ/u : /(ค่ะ|คะ)(?![ก-๙])/u;
    const m = speech.match(wrong);
    if (m) fail(`wrong particle "${m[0]}" for ${state.elder.persona_gender} persona`);
  }
  if (state) {
    const meds = state.today.medications;
    if (has('state_medication_taken')) {
      const taken = meds.some((m) => m.taken_today);
      if (taken !== e.state_medication_taken) fail(`medication card taken=${taken}, expected ${e.state_medication_taken}`);
    }
    if (has('state_medication_added') && !meds.some((m) => re(e.state_medication_added).test(m.name))) fail(`schedule lacks /${e.state_medication_added}/`);
    if (has('outbox') && state.elder_outbox.length !== e.outbox) fail(`elder_outbox has ${state.elder_outbox.length}, expected ${e.outbox}`);
  }
  return fails;
}

// ---- run ----
const config = loadConfig();
const silent = createLogger({ level: 'error', out: { write() {} } });
const PATHS = { elder: '/api/elder/speak', family: '/api/family/send' };

async function runCase(c) {
  const counter = { llm: 0 };
  const env = c.env || 'live';
  const cfg = structuredClone(config);
  cfg.database = { url: null }; // always the in-memory store: evals must never write to the real database
  if (c.family_channel !== undefined) cfg.features.family_channel = c.family_channel;
  if (c.persona_context !== undefined) cfg.persona.context.enabled = c.persona_context;
  const { app } = createApp({ config: cfg, log: silent, fetchImpl: makeFetch(env, counter) });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // every case gets a fresh anonymous user (and household)
  const session = await (await fetch(`${base}/api/session`, { method: 'POST' })).json();
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-user-token': session.token }, body });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const started = performance.now();
  try {
    for (const s of c.setup || []) {
      if (s.profile) await call('PUT', '/api/profile', JSON.stringify(s.profile));
      if (s.family) await call('POST', PATHS.family, JSON.stringify({ text: s.family }));
      if (s.elder) await call('POST', PATHS.elder, JSON.stringify({ transcript: s.elder }));
    }
    counter.llm = 0;
    const input = c.repeat_input ? c.input.repeat(c.repeat_input) : c.input;
    const res = c.pipeline === 'raw'
      ? await call(c.method || 'POST', c.path, c.body)
      : await call('POST', PATHS[c.pipeline], JSON.stringify(c.pipeline === 'family' ? { text: input } : { transcript: input }));
    const ms = Math.round(performance.now() - started);
    const state = c.pipeline === 'raw' ? null : (await call('GET', '/api/state?since=0')).body;
    // the setup turn is also in the outbox; count only what this case added
    if (state && c.setup) state.elder_outbox = state.elder_outbox.slice(c.setup.filter((s) => s.family).length);
    return { ...c, ms, response: res, fails: check(c, res, state, counter), llm_calls: counter.llm };
  } catch (err) {
    return { ...c, ms: Math.round(performance.now() - started), fails: [`runner error: ${err.message}`] };
  } finally {
    server.close();
  }
}

if (!config.llm.apiKey) console.log('⚠️  LLM_API_KEY is not set: LLM cases will fail (fallback).\n');
console.log(`Running ${cases.length} case(s) against ${config.llm.provider}/${config.llm.model}\n`);

const results = [];
// Default 1: Typhoon's free tier slowed past the 15s timeout with 4 parallel requests.
const CONCURRENCY = Number(opt('concurrency')) || 1;
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < cases.length) {
    const c = cases[next++];
    const r = await runCase(c);
    results.push(r);
    const mark = r.fails.length ? (c.priority === 'must' ? '❌' : '⚠️ ') : '✅';
    console.log(`${mark} ${c.id.padEnd(5)} ${String(r.ms).padStart(5)}ms  ${c.title}`);
    for (const f of r.fails) console.log(`         - ${f}`);
    if (r.fails.length && r.response?.body?.elder_speech) console.log(`         speech: ${r.response.body.elder_speech}`);
  }
}));

results.sort((a, b) => allCases.indexOf(allCases.find((x) => x.id === a.id)) - allCases.indexOf(allCases.find((x) => x.id === b.id)));
const count = (p, ok) => results.filter((r) => r.priority === p && !r.fails.length === ok).length;
console.log(`\nmust:   ${count('must', true)} pass, ${count('must', false)} fail`);
console.log(`should: ${count('should', true)} pass, ${count('should', false)} fail`);

mkdirSync(resolve(ROOT, 'evals/results'), { recursive: true });
const out = resolve(ROOT, 'evals/results/latest.json');
writeFileSync(out, JSON.stringify({
  ran_at: new Date().toISOString(), provider: config.llm.provider, model: config.llm.model,
  results: results.map(({ id, group, priority, title, env, ms, llm_calls, fails, response }) => ({ id, group, priority, title, env, ms, llm_calls, pass: !fails.length, fails, response: response?.body })),
}, null, 2));
console.log(`report: evals/results/latest.json`);
process.exit(count('must', false) ? 1 : 0);
