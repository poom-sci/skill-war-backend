// In-memory store with the same async interface as pgStore.js. Used when DATABASE_URL is not set (local dev, unit tests).
// Data is lost on restart. Every method takes a household id (called elderId elsewhere): that is the isolation boundary.
import { householdSeed, makeCode, newMedId, normalizeCode, userName } from './seed.js';

export function createStore(config) {
  let seq = 0;
  const households = new Map(); // id -> { id, code, profile, medications, taken, turns }
  const byCode = new Map();
  const users = new Map(); // tokenHash -> { id, name, householdId }
  const voices = new Map(); // householdId -> profile
  const ttsCache = new Map(); // key -> { householdId, wav, seconds } (insertion order = LRU order)
  let nextId = 1;
  const normalizeMeds = (list) => list.map((m) => ({ id: m.id || newMedId(), name: m.name, time: m.time, note: m.note || '' }));

  function createHousehold() {
    let code;
    do code = makeCode(); while (byCode.has(code));
    const seed = householdSeed(config);
    const h = { id: `h${nextId++}`, code, profile: seed.profile, medications: seed.medications, taken: {}, turns: [] };
    households.set(h.id, h);
    byCode.set(code, h.id);
    return h;
  }
  const need = (id) => {
    const h = households.get(id);
    if (!h) throw new Error(`unknown household ${id}`);
    return h;
  };
  return {
    async createUser({ tokenHash }) {
      const h = createHousehold();
      const user = { id: `u${nextId++}`, name: userName(), householdId: h.id };
      users.set(tokenHash, user);
      return { ...user, code: h.code };
    },
    async userByTokenHash(tokenHash) {
      const u = users.get(tokenHash);
      return u ? { ...u, code: need(u.householdId).code } : null;
    },
    async joinHousehold(userId, rawCode) {
      const id = byCode.get(normalizeCode(rawCode));
      if (!id) return null;
      for (const u of users.values()) if (u.id === userId) u.householdId = id;
      return { householdId: id, code: need(id).code };
    },
    async resetHousehold(id) {
      const h = need(id);
      const seed = householdSeed(config);
      h.medications = seed.medications;
      h.taken = {};
      h.turns = [];
    },
    async get(id) {
      const h = households.get(id);
      return h ? { profile: h.profile } : null;
    },
    async updateProfile(id, changes) {
      const h = need(id);
      h.profile = { ...h.profile, ...changes };
      return h.profile;
    },
    async addTurn(id, turn) {
      const h = need(id);
      const t = { seq: ++seq, at: new Date().toISOString(), ...turn };
      h.turns.push(t);
      if (h.turns.length > config.limits.turns_kept) h.turns.splice(0, h.turns.length - config.limits.turns_kept);
      return t;
    },
    async recentTurns(id, n) {
      return need(id).turns.slice(-n);
    },
    async turnsSince(id, since, kind) {
      return need(id).turns.filter((t) => t.seq > since && (!kind || t.kind === kind));
    },
    async latestSeq(id) {
      const t = need(id).turns;
      return t.length ? t[t.length - 1].seq : 0;
    },
    async setMedications(id, list) {
      const h = need(id);
      h.medications = normalizeMeds(list);
      return h.medications;
    },
    async addMedicationIfMissing(id, { name, time }) {
      const h = need(id);
      if (h.medications.some((m) => m.name === name && m.time === time)) return null;
      const [m] = normalizeMeds([{ name, time }]);
      h.medications.push(m);
      return m;
    },
    async markTaken(id, medId, date) {
      (need(id).taken[date] ||= {})[medId] = new Date().toISOString();
    },
    async medicationsWithStatus(id, date) {
      const h = need(id);
      const taken = h.taken[date] || {};
      return h.medications.map((m) => ({ ...m, taken_today: Boolean(taken[m.id]), taken_at: taken[m.id] || null }));
    },
    async getVoiceProfile(id, { audio = false } = {}) {
      const v = voices.get(id);
      if (!v) return null;
      const { audio: data, ...meta } = v;
      return audio ? { ...meta, audio: data } : meta;
    },
    async saveVoiceProfile(id, p) {
      voices.set(id, { ...p, consent_at: new Date().toISOString(), created_at: new Date().toISOString() });
    },
    async deleteVoiceProfile(id) {
      for (const [k, v] of ttsCache) if (v.householdId === id) ttsCache.delete(k);
      return voices.delete(id);
    },
    async getTtsCache(key) {
      const v = ttsCache.get(key);
      if (!v) return null;
      ttsCache.delete(key);
      ttsCache.set(key, v); // refresh LRU position
      return { wav: v.wav, seconds: v.seconds };
    },
    async putTtsCache(key, householdId, wav, seconds, keep = 300) {
      if (!ttsCache.has(key)) ttsCache.set(key, { householdId, wav, seconds });
      const mine = [...ttsCache].filter(([, v]) => v.householdId === householdId);
      for (const [k] of mine.slice(0, Math.max(0, mine.length - keep))) ttsCache.delete(k);
    },
    async close() {},
  };
}
