// In-memory state: elder profiles, medication schedule + today's taken status, conversation turns.
// Lost on restart by design (hackathon demo). Swap this module to add persistence.
export function createStore(config) {
  let seq = 0;
  let elders = new Map();
  let nextMedId = 1;

  const normalizeMeds = (list) => list.map((m) => ({
    id: m.id || `med-${nextMedId++}`, name: m.name, time: m.time, note: m.note || '',
  }));

  function reset() {
    seq = 0;
    elders = new Map(config.elders.map(({ medications = [], ...profile }) => [
      profile.id,
      { profile, medications: normalizeMeds(structuredClone(medications)), taken: {}, turns: [] },
    ]));
  }
  reset();

  const get = (id) => elders.get(id) || null;

  return {
    reset,
    get,
    addTurn(id, turn) {
      const e = get(id);
      const t = { seq: ++seq, at: new Date().toISOString(), ...turn };
      e.turns.push(t);
      if (e.turns.length > config.limits.turns_kept) e.turns.splice(0, e.turns.length - config.limits.turns_kept);
      return t;
    },
    recentTurns: (id, n) => get(id).turns.slice(-n),
    updateProfile(id, changes) {
      Object.assign(get(id).profile, changes);
      return get(id).profile;
    },
    turnsSince: (id, since, kind) => get(id).turns.filter((t) => t.seq > since && (!kind || t.kind === kind)),
    latestSeq: () => seq,
    setMedications(id, list) {
      get(id).medications = normalizeMeds(list);
      return get(id).medications;
    },
    addMedicationIfMissing(id, { name, time }) {
      const e = get(id);
      if (e.medications.some((m) => m.name === name && m.time === time)) return null;
      const [m] = normalizeMeds([{ name, time }]);
      e.medications.push(m);
      return m;
    },
    markTaken(id, medId, date) {
      const e = get(id);
      (e.taken[date] ||= {})[medId] = new Date().toISOString();
    },
    medicationsWithStatus(id, date) {
      const e = get(id);
      const taken = e.taken[date] || {};
      return e.medications.map((m) => ({ ...m, taken_today: Boolean(taken[m.id]), taken_at: taken[m.id] || null }));
    },
  };
}
