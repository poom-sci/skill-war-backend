// Shared by the memory and Postgres stores: what a brand-new household starts with.
import { randomBytes, randomInt } from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
export const CODE_LENGTH = 8;

export function makeCode() {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}
export function normalizeCode(v) {
  return typeof v === 'string' ? v.trim().toUpperCase().replace(/[\s-]/g, '') : '';
}
export const newMedId = () => `med-${randomBytes(4).toString('hex')}`;
export function userName() {
  return `ผู้ใช้ ${randomInt(1000, 10000)}`;
}
/** The default elder in config/app.json is the template every new household is cloned from. */
export function householdSeed(config) {
  const tpl = config.elders.find((e) => e.id === config.default_elder_id) || config.elders[0];
  const { medications = [], id: _templateId, ...profile } = structuredClone(tpl);
  return {
    profile,
    medications: medications.map((m) => ({ id: m.id || newMedId(), name: m.name, time: m.time, note: m.note || '' })),
  };
}
