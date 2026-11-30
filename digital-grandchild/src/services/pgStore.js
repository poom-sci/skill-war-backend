// Postgres (Neon) store. Same async interface as store.js. Every query is scoped by household_id.
import pg from 'pg';
import { householdSeed, makeCode, newMedId, normalizeCode, userName } from './seed.js';

const SCHEMA = `
create extension if not exists pgcrypto;
create table if not exists households (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  profile jsonb not null,
  created_at timestamptz not null default now()
);
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  name text not null,
  household_id uuid not null references households(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists users_household_idx on users(household_id);
create table if not exists medications (
  household_id uuid not null references households(id) on delete cascade,
  id text not null,
  name text not null,
  time text not null,
  note text not null default '',
  position int not null default 0,
  primary key (household_id, id)
);
create table if not exists medication_taken (
  household_id uuid not null references households(id) on delete cascade,
  med_id text not null,
  day date not null,
  taken_at timestamptz not null default now(),
  primary key (household_id, med_id, day)
);
create table if not exists turns (
  seq bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  at timestamptz not null default now(),
  data jsonb not null
);
create index if not exists turns_household_seq_idx on turns(household_id, seq);
create table if not exists tts_cache (
  key text primary key,
  household_id uuid not null references households(id) on delete cascade,
  wav bytea not null,
  seconds real not null,
  created_at timestamptz not null default now()
);
create index if not exists tts_cache_household_idx on tts_cache(household_id, created_at desc);
create table if not exists voice_profiles (
  household_id uuid primary key references households(id) on delete cascade,
  id uuid not null,
  label text not null,
  ref_text text not null,
  audio bytea not null,
  seconds real not null,
  consent_text text not null,
  consent_at timestamptz not null default now(),
  created_by uuid,
  created_at timestamptz not null default now()
);
`;

export function createPgStore(config, { connectionString, log }) {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });
  // Neon closes idle connections; without this handler that would crash the process.
  pool.on('error', (e) => log?.warn('pg pool error', { error: e.message }));

  const one = async (text, params) => (await pool.query(text, params)).rows[0] ?? null;
  async function tx(fn) {
    const c = await pool.connect();
    try {
      await c.query('begin');
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  const insertMeds = async (c, householdId, meds) => {
    const used = new Set();
    for (const [i, m] of meds.entries()) {
      const id = m.id && !used.has(m.id) ? m.id : newMedId();
      used.add(id);
      await c.query(
        'insert into medications (household_id, id, name, time, note, position) values ($1,$2,$3,$4,$5,$6)',
        [householdId, id, m.name, m.time, m.note || '', i],
      );
    }
  };
  const turnRow = (r) => ({ seq: Number(r.seq), at: r.at.toISOString(), ...r.data });

  return {
    async migrate() {
      const c = await pool.connect();
      try {
        await c.query('select pg_advisory_lock(727001)');
        try {
          await c.query(SCHEMA);
        } finally {
          await c.query('select pg_advisory_unlock(727001)');
        }
      } finally {
        c.release();
      }
    },
    async createUser({ tokenHash }) {
      return tx(async (c) => {
        const seed = householdSeed(config);
        let h = null;
        for (let i = 0; i < 5 && !h; i++) {
          const r = await c.query(
            'insert into households (code, profile) values ($1,$2) on conflict (code) do nothing returning id, code',
            [makeCode(), seed.profile],
          );
          h = r.rows[0] ?? null;
        }
        if (!h) throw new Error('could not allocate a household code');
        await insertMeds(c, h.id, seed.medications);
        const u = (await c.query(
          'insert into users (token_hash, name, household_id) values ($1,$2,$3) returning id, name',
          [tokenHash, userName(), h.id],
        )).rows[0];
        return { id: u.id, name: u.name, householdId: h.id, code: h.code };
      });
    },
    async userByTokenHash(tokenHash) {
      const r = await one(
        `select u.id, u.name, u.household_id, h.code, u.last_seen_at < now() - interval '10 minutes' as stale
           from users u join households h on h.id = u.household_id where u.token_hash = $1`,
        [tokenHash],
      );
      if (!r) return null;
      if (r.stale) pool.query('update users set last_seen_at = now() where id = $1', [r.id]).catch(() => {});
      return { id: r.id, name: r.name, householdId: r.household_id, code: r.code };
    },
    async joinHousehold(userId, rawCode) {
      const r = await one(
        `update users u set household_id = h.id from households h
          where u.id = $1 and h.code = $2 returning h.id, h.code`,
        [userId, normalizeCode(rawCode)],
      );
      return r ? { householdId: r.id, code: r.code } : null;
    },
    async resetHousehold(id) {
      const seed = householdSeed(config);
      await tx(async (c) => {
        await c.query('delete from turns where household_id = $1', [id]);
        await c.query('delete from medication_taken where household_id = $1', [id]);
        await c.query('delete from medications where household_id = $1', [id]);
        await insertMeds(c, id, seed.medications);
      });
    },
    async get(id) {
      const r = await one('select profile from households where id = $1', [id]);
      return r ? { profile: r.profile } : null;
    },
    async updateProfile(id, changes) {
      const r = await one('update households set profile = profile || $2::jsonb where id = $1 returning profile', [id, changes]);
      return r?.profile ?? null;
    },
    async addTurn(id, turn) {
      const r = await one('insert into turns (household_id, data) values ($1,$2) returning seq, at', [id, turn]);
      await pool.query(
        `delete from turns where household_id = $1 and seq <=
           (select seq from turns where household_id = $1 order by seq desc offset $2 limit 1)`,
        [id, config.limits.turns_kept],
      );
      return { seq: Number(r.seq), at: r.at.toISOString(), ...turn };
    },
    async recentTurns(id, n) {
      const r = await pool.query('select seq, at, data from turns where household_id = $1 order by seq desc limit $2', [id, n]);
      return r.rows.reverse().map(turnRow);
    },
    async turnsSince(id, since, kind) {
      const r = await pool.query(
        `select seq, at, data from turns where household_id = $1 and seq > $2
           and ($3::text is null or data->>'kind' = $3) order by seq`,
        [id, since, kind ?? null],
      );
      return r.rows.map(turnRow);
    },
    async latestSeq(id) {
      const r = await one('select coalesce(max(seq), 0) as s from turns where household_id = $1', [id]);
      return Number(r.s);
    },
    async setMedications(id, list) {
      return tx(async (c) => {
        await c.query('delete from medications where household_id = $1', [id]);
        await insertMeds(c, id, list);
        const r = await c.query('select id, name, time, note from medications where household_id = $1 order by position', [id]);
        return r.rows;
      });
    },
    async addMedicationIfMissing(id, { name, time }) {
      return tx(async (c) => {
        const dup = await c.query('select 1 from medications where household_id = $1 and name = $2 and time = $3', [id, name, time]);
        if (dup.rowCount) return null;
        const pos = (await c.query('select coalesce(max(position), -1) + 1 as p from medications where household_id = $1', [id])).rows[0].p;
        const med = { id: newMedId(), name, time, note: '' };
        await c.query(
          'insert into medications (household_id, id, name, time, note, position) values ($1,$2,$3,$4,$5,$6)',
          [id, med.id, name, time, '', pos],
        );
        return med;
      });
    },
    async markTaken(id, medId, date) {
      await pool.query(
        'insert into medication_taken (household_id, med_id, day) values ($1,$2,$3::date) on conflict do nothing',
        [id, medId, date],
      );
    },
    async medicationsWithStatus(id, date) {
      const r = await pool.query(
        `select m.id, m.name, m.time, m.note, t.taken_at
           from medications m
           left join medication_taken t on t.household_id = m.household_id and t.med_id = m.id and t.day = $2::date
          where m.household_id = $1 order by m.position`,
        [id, date],
      );
      return r.rows.map(({ taken_at, ...m }) => ({ ...m, taken_today: Boolean(taken_at), taken_at: taken_at ? taken_at.toISOString() : null }));
    },
    // --- voice profile (one per household; the reference clip lives in Neon as bytea) ---
    async getVoiceProfile(id, { audio = false } = {}) {
      const r = await one(
        `select id, label, ref_text, seconds, consent_text, consent_at, created_at${audio ? ', audio' : ''} from voice_profiles where household_id = $1`, [id],
      );
      return r && { ...r, consent_at: r.consent_at.toISOString(), created_at: r.created_at.toISOString() };
    },
    async saveVoiceProfile(id, p) {
      await pool.query(
        `insert into voice_profiles (household_id, id, label, ref_text, audio, seconds, consent_text, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (household_id) do update set id = excluded.id, label = excluded.label, ref_text = excluded.ref_text,
           audio = excluded.audio, seconds = excluded.seconds, consent_text = excluded.consent_text,
           consent_at = now(), created_by = excluded.created_by, created_at = now()`,
        [id, p.id, p.label, p.ref_text, p.audio, p.seconds, p.consent_text, p.created_by ?? null],
      );
    },
    async deleteVoiceProfile(id) {
      await pool.query('delete from tts_cache where household_id = $1', [id]); // audio derived from the voice goes with it
      const r = await pool.query('delete from voice_profiles where household_id = $1', [id]);
      return r.rowCount > 0;
    },
    // --- synthesized audio cache: key = sha256(voiceId + text); repeated sentences skip the queue entirely ---
    async getTtsCache(key) {
      const r = await one('select wav, seconds from tts_cache where key = $1', [key]);
      return r && { wav: r.wav, seconds: r.seconds };
    },
    async putTtsCache(key, householdId, wav, seconds, keep = 300) {
      await pool.query('insert into tts_cache (key, household_id, wav, seconds) values ($1,$2,$3,$4) on conflict (key) do nothing', [key, householdId, wav, seconds]);
      await pool.query(
        `delete from tts_cache where household_id = $1 and key in
           (select key from tts_cache where household_id = $1 order by created_at desc offset $2)`,
        [householdId, keep],
      );
    },
    async close() {
      await pool.end();
    },
  };
}
