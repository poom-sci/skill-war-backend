// Template variables for the bot persona (config.persona) + the elder it talks to.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config.js';
import { fill } from './util.js';

export function personaVars(config, profile, extra = {}) {
  const p = config.persona;
  const g = p.genders[profile.persona_gender] || Object.values(p.genders)[0];
  const base = {
    call_name: profile.call_name,
    name: profile.name,
    persona_name: p.name,
    self: p.self,
    family_call: p.family_call,
    end: g.end,
    q_end: g.q_end,
    na_end: g.na_end,
    ...extra,
  };
  const rule = config.features.family_channel ? config.prompt_rules.family_on : config.prompt_rules.family_off;
  base.family_rule = fill(rule, base);
  // Read on every call so the role text can be edited without a restart.
  base.persona_context = p.context?.enabled
    ? fill(readFileSync(resolve(ROOT, p.context.file), 'utf8').trim(), base)
    : '';
  return base;
}
