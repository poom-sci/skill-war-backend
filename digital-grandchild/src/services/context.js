// Builds the CONTEXT object sent to the LLM. Everything here comes from real data or the store.
import { zonedNow } from '../lib/util.js';

export function createContextService({ config, store, environment, nearby }) {
  const g = config.rules.environment.going_out;

  const turnForLlm = (t) => (t.kind === 'family'
    ? { at: t.at, from: 'grandchild', message: t.input, relayed_to_elder: t.elder_speech }
    : { at: t.at, from: 'elder', said: t.input, companion_replied: t.elder_speech, risk_level: t.risk_level });

  // Flags + ready-made Thai advice (config/rules/environment.json going_out.notes) for when the elder goes out.
  function adviceFlags(env) {
    const hot = env.feels_like != null && env.feels_like >= g.feels_like_min;
    const pm25 = env.pm25 != null && env.pm25 > g.pm25_above;
    const notes = [hot && g.notes?.hot, pm25 && g.notes?.pm25].filter(Boolean);
    return { hot_for_going_out: hot, pm25_unhealthy_for_going_out: pm25, going_out_advice: notes };
  }

  return {
    async build(elderId) {
      const e = await store.get(elderId);
      const now = zonedNow(config.timezone);
      const [env, meds, turns] = await Promise.all([
        environment.get(e.profile.lat, e.profile.lon, now.hour),
        store.medicationsWithStatus(elderId, now.date),
        store.recentTurns(elderId, config.context.recent_turns),
      ]);
      return {
        elder: { call_name: e.profile.call_name, name: e.profile.name, age: e.profile.age, district: e.profile.district },
        now: { date: now.date, time: now.time, weekday: now.weekday, timezone: config.timezone },
        environment: env && {
          pm25_ug_m3: env.pm25,
          pm25_level: env.pm25_level?.label ?? null,
          feels_like_c: env.feels_like,
          heat_level: env.heat_level?.label ?? null,
          safer_window_today: env.safer_window_today,
          observed_at: env.observed_at,
          source: env.source,
        },
        environment_available: Boolean(env),
        ...(env ? {} : { must_follow: [config.rules.environment.unavailable_instruction] }),
        advice_flags: env ? adviceFlags(env) : null,
        nearby_services: nearby.nearest(e.profile.lat, e.profile.lon),
        medications: meds.map(({ name, time, note, taken_today }) => ({ name, time, note, taken_today })),
        recent_turns: turns.map(turnForLlm),
      };
    },
  };
}
