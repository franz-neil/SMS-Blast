// Database layer with three backends and one async API:
//  - Postgres (e.g. Supabase) when POSTGRES_URL / DATABASE_URL is set → use this on Vercel
//  - Turso (hosted SQLite) when TURSO_DATABASE_URL is set
//  - a local SQLite file (Node's built-in node:sqlite)                → used on your PC
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const now = () => Date.now();

let impl = null;
let readyPromise = null;

const clean = (args = []) => args.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','line')),
  line_id INTEGER REFERENCES lines(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT UNIQUE NOT NULL,
  last_seen INTEGER,
  app_version TEXT,
  model TEXT,
  resync_requested INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_sims (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  sub_id INTEGER NOT NULL,
  slot INTEGER,
  carrier TEXT,
  number TEXT,
  updated_at INTEGER,
  PRIMARY KEY (device_id, sub_id)
);
CREATE TABLE IF NOT EXISTS lines (
  id INTEGER PRIMARY KEY,
  phone_number TEXT UNIQUE NOT NULL,
  label TEXT,
  device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  sub_id INTEGER,
  delay_sec INTEGER NOT NULL DEFAULT 8,
  daily_cap INTEGER NOT NULL DEFAULT 200,
  paused INTEGER NOT NULL DEFAULT 0,
  last_dispatch_at INTEGER,
  rev INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  phone_norm TEXT NOT NULL,
  name TEXT,
  attrs TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE (line_id, phone_norm)
);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, contact_id)
);
CREATE TABLE IF NOT EXISTS blasts (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  template TEXT NOT NULL,
  scheduled_at INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled',
  total INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  line_id INTEGER REFERENCES lines(id) ON DELETE CASCADE,
  device_id INTEGER,
  sub_id INTEGER,
  blast_id INTEGER REFERENCES blasts(id) ON DELETE SET NULL,
  contact_name TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  address TEXT NOT NULL,
  address_norm TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  parts_total INTEGER,
  parts_ok INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  android_id INTEGER,
  scheduled_at INTEGER,
  dispatched_at INTEGER,
  sent_at INTEGER,
  delivered_at INTEGER,
  msg_time INTEGER NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`;

// Indexes and triggers run after the migration below (they need the "rev" column on old databases).
const SCHEMA_2 = `
CREATE UNIQUE INDEX IF NOT EXISTS ux_msg_android ON messages(device_id, android_id) WHERE android_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_msg_thread ON messages(line_id, address_norm, msg_time);
CREATE INDEX IF NOT EXISTS ix_msg_queue ON messages(line_id, status);
CREATE INDEX IF NOT EXISTS ix_msg_blast ON messages(blast_id);
CREATE INDEX IF NOT EXISTS ix_msg_day ON messages(line_id, direction, dispatched_at);
CREATE INDEX IF NOT EXISTS ix_msg_dev ON messages(device_id, status);
CREATE INDEX IF NOT EXISTS ix_msg_dev_out ON messages(device_id, direction, dispatched_at);
-- "rev" goes up whenever a line's messages change, so web pages only reload when something is new
CREATE TRIGGER IF NOT EXISTS trg_msg_ins AFTER INSERT ON messages WHEN NEW.line_id IS NOT NULL
BEGIN UPDATE lines SET rev = rev + 1 WHERE id = NEW.line_id; END;
CREATE TRIGGER IF NOT EXISTS trg_msg_upd AFTER UPDATE ON messages
BEGIN UPDATE lines SET rev = rev + 1 WHERE id = NEW.line_id OR id = OLD.line_id; END;
CREATE TRIGGER IF NOT EXISTS trg_msg_del AFTER DELETE ON messages WHEN OLD.line_id IS NOT NULL
BEGIN UPDATE lines SET rev = rev + 1 WHERE id = OLD.line_id; END;
`;

// ---------- running totals (v1.3) ----------
// Turso bills by rows read, so instead of re-counting thousands of messages every few seconds,
// triggers keep totals up to date as messages change: per line (queued, unread, conversations)
// and per blast (queued, sending, sent, delivered, failed, cancelled, replied).
const COUNTER_COLUMNS = {
  lines: ['queued_n INTEGER NOT NULL DEFAULT 0', 'unread_n INTEGER NOT NULL DEFAULT 0', 'sent_day TEXT', 'sent_day_n INTEGER NOT NULL DEFAULT 0'],
  blasts: ['n_queued INTEGER NOT NULL DEFAULT 0', 'n_sending INTEGER NOT NULL DEFAULT 0', 'n_sent INTEGER NOT NULL DEFAULT 0', 'n_delivered INTEGER NOT NULL DEFAULT 0',
    'n_failed INTEGER NOT NULL DEFAULT 0', 'n_cancelled INTEGER NOT NULL DEFAULT 0', 'n_replied INTEGER NOT NULL DEFAULT 0'],
  messages: ['reply_body TEXT', 'reply_at INTEGER'],
};
const UNREAD = (r) => `(${r}.direction='in' AND ${r}.is_read=0)`;
const BLAST_DELTA = (sign, r) => ['queued', 'sending', 'sent', 'delivered', 'failed', 'cancelled']
  .map((st) => `n_${st}=n_${st}${sign}(${r}.status='${st}')`).join(', ') + `, n_replied=n_replied${sign}(${r}.reply_at IS NOT NULL)`;
const THREAD_UPSERT = (r, extraWhere = '') => `
  INSERT INTO threads(line_id,address_norm,address,last_id,last_time,unread,total)
  SELECT ${r}.line_id, ${r}.address_norm, ${r}.address, ${r}.id, ${r}.msg_time, ${UNREAD(r)}, 1 WHERE ${r}.line_id IS NOT NULL ${extraWhere}
  ON CONFLICT(line_id,address_norm) DO UPDATE SET total=total+1, unread=unread+excluded.unread,
    last_id=CASE WHEN excluded.last_time>=last_time THEN excluded.last_id ELSE last_id END,
    address=CASE WHEN excluded.last_time>=last_time THEN excluded.address ELSE address END,
    last_time=MAX(last_time, excluded.last_time);`;
const MOVED = `(OLD.line_id IS NOT NEW.line_id OR OLD.address_norm IS NOT NEW.address_norm)`;

const SCHEMA_3 = `
CREATE TABLE IF NOT EXISTS threads (
  line_id INTEGER NOT NULL,
  address_norm TEXT NOT NULL,
  address TEXT,
  last_id INTEGER,
  last_time INTEGER,
  unread INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (line_id, address_norm)
);
CREATE INDEX IF NOT EXISTS ix_threads_recent ON threads(line_id, last_time);
CREATE INDEX IF NOT EXISTS ix_msg_blast_status ON messages(blast_id, status, id);
CREATE INDEX IF NOT EXISTS ix_msg_manual_queue ON messages(line_id, status, blast_id, id);
CREATE INDEX IF NOT EXISTS ix_blasts_line ON blasts(line_id, status);

CREATE TRIGGER IF NOT EXISTS trg_cnt_ins AFTER INSERT ON messages BEGIN
  UPDATE lines SET queued_n=queued_n+(NEW.status='queued'), unread_n=unread_n+${UNREAD('NEW')}
    WHERE id=NEW.line_id AND (NEW.status='queued' OR ${UNREAD('NEW')});
  UPDATE blasts SET ${BLAST_DELTA('+', 'NEW')} WHERE id=NEW.blast_id;
  ${THREAD_UPSERT('NEW')}
END;

CREATE TRIGGER IF NOT EXISTS trg_cnt_upd AFTER UPDATE OF status, is_read, line_id, blast_id, msg_time, reply_at, address_norm ON messages BEGIN
  -- line totals: same line
  UPDATE lines SET queued_n=queued_n+(NEW.status='queued')-(OLD.status='queued'), unread_n=unread_n+${UNREAD('NEW')}-${UNREAD('OLD')}
    WHERE id=NEW.line_id AND OLD.line_id IS NEW.line_id
      AND ((NEW.status='queued')<>(OLD.status='queued') OR ${UNREAD('NEW')}<>${UNREAD('OLD')});
  -- line totals: moved to another line
  UPDATE lines SET queued_n=queued_n-(OLD.status='queued'), unread_n=unread_n-${UNREAD('OLD')} WHERE id=OLD.line_id AND OLD.line_id IS NOT NEW.line_id;
  UPDATE lines SET queued_n=queued_n+(NEW.status='queued'), unread_n=unread_n+${UNREAD('NEW')} WHERE id=NEW.line_id AND OLD.line_id IS NOT NEW.line_id;
  -- blast totals
  UPDATE blasts SET ${BLAST_DELTA('-', 'OLD')} WHERE id=OLD.blast_id
    AND (OLD.blast_id IS NOT NEW.blast_id OR OLD.status IS NOT NEW.status OR (OLD.reply_at IS NULL)<>(NEW.reply_at IS NULL));
  UPDATE blasts SET ${BLAST_DELTA('+', 'NEW')} WHERE id=NEW.blast_id
    AND (OLD.blast_id IS NOT NEW.blast_id OR OLD.status IS NOT NEW.status OR (OLD.reply_at IS NULL)<>(NEW.reply_at IS NULL));
  -- conversation list: same conversation
  UPDATE threads SET unread=unread+${UNREAD('NEW')}-${UNREAD('OLD')},
      last_id=CASE WHEN NEW.msg_time>=last_time THEN NEW.id ELSE last_id END, last_time=MAX(last_time, NEW.msg_time)
    WHERE line_id=NEW.line_id AND address_norm=NEW.address_norm AND NOT ${MOVED}
      AND (OLD.is_read IS NOT NEW.is_read OR OLD.msg_time IS NOT NEW.msg_time);
  -- conversation list: moved to another line/number
  UPDATE threads SET total=total-1, unread=unread-${UNREAD('OLD')} WHERE line_id=OLD.line_id AND address_norm=OLD.address_norm AND ${MOVED};
  DELETE FROM threads WHERE line_id=OLD.line_id AND address_norm=OLD.address_norm AND total<=0 AND ${MOVED};
  ${THREAD_UPSERT('NEW', `AND ${MOVED}`)}
END;

CREATE TRIGGER IF NOT EXISTS trg_cnt_del AFTER DELETE ON messages BEGIN
  UPDATE lines SET queued_n=queued_n-(OLD.status='queued'), unread_n=unread_n-${UNREAD('OLD')}
    WHERE id=OLD.line_id AND (OLD.status='queued' OR ${UNREAD('OLD')});
  UPDATE blasts SET ${BLAST_DELTA('-', 'OLD')} WHERE id=OLD.blast_id;
  UPDATE threads SET total=total-1, unread=unread-${UNREAD('OLD')} WHERE line_id=OLD.line_id AND address_norm=OLD.address_norm;
  DELETE FROM threads WHERE line_id=OLD.line_id AND address_norm=OLD.address_norm AND total<=0;
END;
`;

const REBUILD_THREADS = (where) => [
  `DELETE FROM threads WHERE ${where.replace(/\bline_id\b/g, 'threads.line_id')}`,
  `INSERT INTO threads(line_id,address_norm,address,last_id,last_time,unread,total)
   SELECT m.line_id, m.address_norm, m.address, m.id, t.lt, t.un, t.tot
   FROM (SELECT line_id, address_norm, MAX(id) mid, MAX(msg_time) lt, COUNT(*) tot,
                SUM(CASE WHEN direction='in' AND is_read=0 THEN 1 ELSE 0 END) un
         FROM messages WHERE line_id IS NOT NULL AND ${where} GROUP BY line_id, address_norm) t
   JOIN messages m ON m.id=t.mid`,
  `UPDATE lines SET queued_n=(SELECT COUNT(*) FROM messages x WHERE x.line_id=lines.id AND x.status='queued'),
      unread_n=(SELECT COUNT(*) FROM messages x WHERE x.line_id=lines.id AND x.direction='in' AND x.is_read=0)
   WHERE ${where.replace(/\bline_id\b/g, 'lines.id')}`,
];
/** Recount totals for some lines from scratch (used after messages move between lines). */
export async function rebuildLineTotals(lineIds) {
  const ids = [...new Set(lineIds.filter((x) => x != null).map(Number))];
  if (!ids.length) return;
  const where = `line_id IN (${ids.join(',')})`;
  await impl.batch(REBUILD_THREADS(where).map((sql) => [sql, []]));
}

async function migrateCounters() {
  if (impl.kind !== 'postgres') await migrateSqliteCounters();
  const done = await impl.get("SELECT value FROM settings WHERE key='counters_v1'");
  if (done) return;
  await fillCounters();
}
async function migrateSqliteCounters() {
  for (const [table, cols] of Object.entries(COUNTER_COLUMNS)) {
    const have = new Set((await impl.all(`PRAGMA table_info(${table})`)).map((c) => c.name));
    for (const def of cols) { const name = def.split(' ')[0]; if (!have.has(name)) await impl.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`); }
  }
  await impl.exec(SCHEMA_3);
}
async function fillCounters() {
  // One-time fill of the totals from existing data (reads everything once).
  const day = todayKey(); const start = startOfToday();
  await impl.batch([
    [`UPDATE messages SET
        reply_at=(SELECT r.msg_time FROM messages r WHERE r.line_id=messages.line_id AND r.direction='in' AND r.address_norm=messages.address_norm AND r.msg_time>=COALESCE(messages.sent_at,messages.dispatched_at,messages.created_at) ORDER BY r.msg_time LIMIT 1),
        reply_body=(SELECT r.body FROM messages r WHERE r.line_id=messages.line_id AND r.direction='in' AND r.address_norm=messages.address_norm AND r.msg_time>=COALESCE(messages.sent_at,messages.dispatched_at,messages.created_at) ORDER BY r.msg_time LIMIT 1)
      WHERE blast_id IS NOT NULL AND direction='out' AND reply_at IS NULL`, []],
    ...REBUILD_THREADS('1=1').map((sql) => [sql, []]),
    [`UPDATE blasts SET ${['queued', 'sending', 'sent', 'delivered', 'failed', 'cancelled'].map((st) => `n_${st}=(SELECT COUNT(*) FROM messages x WHERE x.blast_id=blasts.id AND x.status='${st}')`).join(', ')},
        n_replied=(SELECT COUNT(*) FROM messages x WHERE x.blast_id=blasts.id AND x.reply_at IS NOT NULL)`, []],
    [`UPDATE lines SET sent_day=?, sent_day_n=(SELECT COUNT(*) FROM messages x WHERE x.line_id=lines.id AND x.direction='out' AND x.dispatched_at>=? AND x.status<>'failed')`, [day, start]],
    ["INSERT INTO settings(key,value) VALUES('counters_v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [String(Date.now())]],
  ]);
  console.log('Database: running totals set up');
}


// ---------- Postgres (Supabase) ----------
const PG_BLAST_DELTA = (sign, r) => ['queued', 'sending', 'sent', 'delivered', 'failed', 'cancelled']
  .map((st) => `n_${st} = n_${st} ${sign} (${r}.status = '${st}')::int`).join(', ') + `, n_replied = n_replied ${sign} (${r}.reply_at IS NOT NULL)::int`;
const PG_TABLES = ['devices', 'lines', 'users', 'sessions', 'device_sims', 'contacts', 'groups', 'group_members', 'blasts', 'messages', 'settings', 'threads'];
const SCHEMA_PG = `
BEGIN;
SELECT pg_advisory_xact_lock(727274);
CREATE TABLE IF NOT EXISTS devices (
  id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE NOT NULL, last_seen BIGINT, app_version TEXT, model TEXT,
  resync_requested INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS lines (
  id BIGSERIAL PRIMARY KEY, phone_number TEXT UNIQUE NOT NULL, label TEXT, device_id BIGINT REFERENCES devices(id) ON DELETE SET NULL,
  sub_id INTEGER, delay_sec INTEGER NOT NULL DEFAULT 8, daily_cap INTEGER NOT NULL DEFAULT 200, paused INTEGER NOT NULL DEFAULT 0,
  last_dispatch_at BIGINT, rev BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL,
  queued_n INTEGER NOT NULL DEFAULT 0, unread_n INTEGER NOT NULL DEFAULT 0, sent_day TEXT, sent_day_n INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin','line')),
  line_id BIGINT REFERENCES lines(id) ON DELETE CASCADE, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS device_sims (
  device_id BIGINT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, sub_id INTEGER NOT NULL, slot INTEGER, carrier TEXT, number TEXT,
  updated_at BIGINT, PRIMARY KEY (device_id, sub_id));
CREATE TABLE IF NOT EXISTS contacts (
  id BIGSERIAL PRIMARY KEY, line_id BIGINT NOT NULL REFERENCES lines(id) ON DELETE CASCADE, phone TEXT NOT NULL, phone_norm TEXT NOT NULL,
  name TEXT, attrs TEXT NOT NULL DEFAULT '{}', created_at BIGINT NOT NULL, UNIQUE (line_id, phone_norm));
CREATE TABLE IF NOT EXISTS groups (
  id BIGSERIAL PRIMARY KEY, line_id BIGINT NOT NULL REFERENCES lines(id) ON DELETE CASCADE, name TEXT NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS group_members (
  group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, contact_id BIGINT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, contact_id));
CREATE TABLE IF NOT EXISTS blasts (
  id BIGSERIAL PRIMARY KEY, line_id BIGINT NOT NULL REFERENCES lines(id) ON DELETE CASCADE, name TEXT NOT NULL, template TEXT NOT NULL,
  scheduled_at BIGINT, status TEXT NOT NULL DEFAULT 'scheduled', total INTEGER NOT NULL DEFAULT 0, created_by TEXT,
  created_at BIGINT NOT NULL, completed_at BIGINT,
  n_queued INTEGER NOT NULL DEFAULT 0, n_sending INTEGER NOT NULL DEFAULT 0, n_sent INTEGER NOT NULL DEFAULT 0, n_delivered INTEGER NOT NULL DEFAULT 0,
  n_failed INTEGER NOT NULL DEFAULT 0, n_cancelled INTEGER NOT NULL DEFAULT 0, n_replied INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY, line_id BIGINT REFERENCES lines(id) ON DELETE CASCADE, device_id BIGINT, sub_id INTEGER,
  blast_id BIGINT REFERENCES blasts(id) ON DELETE SET NULL, contact_name TEXT, direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  address TEXT NOT NULL, address_norm TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, error TEXT, parts_total INTEGER,
  parts_ok INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, android_id BIGINT, scheduled_at BIGINT, dispatched_at BIGINT, sent_at BIGINT,
  delivered_at BIGINT, msg_time BIGINT NOT NULL, is_read INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL,
  reply_body TEXT, reply_at BIGINT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS threads (
  line_id BIGINT NOT NULL, address_norm TEXT NOT NULL, address TEXT, last_id BIGINT, last_time BIGINT,
  unread INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (line_id, address_norm));

CREATE UNIQUE INDEX IF NOT EXISTS ux_msg_android ON messages(device_id, android_id) WHERE android_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_msg_thread ON messages(line_id, address_norm, msg_time);
CREATE INDEX IF NOT EXISTS ix_msg_queue ON messages(line_id, status);
CREATE INDEX IF NOT EXISTS ix_msg_day ON messages(line_id, direction, dispatched_at);
CREATE INDEX IF NOT EXISTS ix_msg_dev ON messages(device_id, status);
CREATE INDEX IF NOT EXISTS ix_msg_dev_out ON messages(device_id, direction, dispatched_at);
CREATE INDEX IF NOT EXISTS ix_msg_blast_status ON messages(blast_id, status, id);
CREATE INDEX IF NOT EXISTS ix_msg_manual_queue ON messages(line_id, status, blast_id, id);
CREATE INDEX IF NOT EXISTS ix_blasts_line ON blasts(line_id, status);
CREATE INDEX IF NOT EXISTS ix_threads_recent ON threads(line_id, last_time);
CREATE INDEX IF NOT EXISTS ix_users_line ON users(line_id);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS ix_members_contact ON group_members(contact_id);

-- Keeps running totals (per line, per blast, per conversation) up to date as messages change.
CREATE OR REPLACE FUNCTION msg_totals() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  oq int := 0; ou int := 0; nq int := 0; nu int := 0;
  changed boolean := false; moved boolean := false; same_line boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN oq := (OLD.status = 'queued')::int; ou := (OLD.direction = 'in' AND OLD.is_read = 0)::int; END IF;
  IF TG_OP <> 'DELETE' THEN nq := (NEW.status = 'queued')::int; nu := (NEW.direction = 'in' AND NEW.is_read = 0)::int; END IF;
  IF TG_OP = 'UPDATE' THEN
    same_line := OLD.line_id IS NOT DISTINCT FROM NEW.line_id;
    changed := OLD.blast_id IS DISTINCT FROM NEW.blast_id OR OLD.status IS DISTINCT FROM NEW.status
               OR (OLD.reply_at IS NULL) <> (NEW.reply_at IS NULL);
    moved := OLD.line_id IS DISTINCT FROM NEW.line_id OR OLD.address_norm IS DISTINCT FROM NEW.address_norm;
  END IF;

  -- line totals + change counter
  IF same_line THEN
    UPDATE lines SET queued_n = queued_n + nq - oq, unread_n = unread_n + nu - ou, rev = rev + 1 WHERE id = NEW.line_id;
  ELSE
    IF TG_OP <> 'INSERT' THEN
      UPDATE lines SET queued_n = queued_n - oq, unread_n = unread_n - ou, rev = rev + 1 WHERE id = OLD.line_id;
    END IF;
    IF TG_OP <> 'DELETE' THEN
      UPDATE lines SET queued_n = queued_n + nq, unread_n = unread_n + nu, rev = rev + 1 WHERE id = NEW.line_id;
    END IF;
  END IF;

  -- blast totals
  IF TG_OP = 'DELETE' OR changed THEN
    IF OLD.blast_id IS NOT NULL THEN UPDATE blasts SET ${PG_BLAST_DELTA('-', 'OLD')} WHERE id = OLD.blast_id; END IF;
  END IF;
  IF TG_OP = 'INSERT' OR changed THEN
    IF NEW.blast_id IS NOT NULL THEN UPDATE blasts SET ${PG_BLAST_DELTA('+', 'NEW')} WHERE id = NEW.blast_id; END IF;
  END IF;

  -- conversation list
  IF TG_OP = 'DELETE' OR moved THEN
    IF OLD.line_id IS NOT NULL THEN
      UPDATE threads SET total = total - 1, unread = unread - ou WHERE line_id = OLD.line_id AND address_norm = OLD.address_norm;
      DELETE FROM threads WHERE line_id = OLD.line_id AND address_norm = OLD.address_norm AND total <= 0;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR moved THEN
    IF NEW.line_id IS NOT NULL THEN
      INSERT INTO threads(line_id, address_norm, address, last_id, last_time, unread, total)
      VALUES (NEW.line_id, NEW.address_norm, NEW.address, NEW.id, NEW.msg_time, nu, 1)
      ON CONFLICT (line_id, address_norm) DO UPDATE SET total = threads.total + 1, unread = threads.unread + EXCLUDED.unread,
        last_id = CASE WHEN EXCLUDED.last_time >= threads.last_time THEN EXCLUDED.last_id ELSE threads.last_id END,
        address = CASE WHEN EXCLUDED.last_time >= threads.last_time THEN EXCLUDED.address ELSE threads.address END,
        last_time = GREATEST(threads.last_time, EXCLUDED.last_time);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.line_id IS NOT NULL AND (OLD.is_read IS DISTINCT FROM NEW.is_read OR OLD.msg_time IS DISTINCT FROM NEW.msg_time) THEN
      UPDATE threads SET unread = unread + nu - ou,
        last_id = CASE WHEN NEW.msg_time >= last_time THEN NEW.id ELSE last_id END, last_time = GREATEST(last_time, NEW.msg_time)
      WHERE line_id = NEW.line_id AND address_norm = NEW.address_norm;
    END IF;
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_msg_totals AFTER INSERT OR UPDATE OR DELETE ON messages FOR EACH ROW EXECUTE FUNCTION msg_totals();

-- Supabase exposes the public schema through its web API; row level security with no policies keeps it closed.
-- (This app connects as the table owner, which is not affected.)
${PG_TABLES.map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join('\n')}
COMMIT;
`;

/** Turns the app's SQLite-style SQL into Postgres SQL. */
function toPostgres(sql) {
  let out = ''; let n = 0;
  const parts = sql.split("'"); // even parts are outside string literals
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (i % 2 === 0) {
      part = part.replace(/\?/g, () => `$${++n}`).replace(/\bLIKE\b/g, 'ILIKE').replace(/\bGROUP_CONCAT\(/g, 'STRING_AGG(');
    }
    out += (i ? "'" : '') + part;
  }
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(out)) out = out.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO').replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
  return out;
}

async function makePostgres(rawUrl) {
  let pg;
  try { pg = (await import('pg')).default; }
  catch { throw new Error('Package "pg" is missing. Run "npm install" in the server folder (Vercel does this automatically).'); }
  // BIGINT / COUNT(*) / SUM come back as numbers, not strings
  pg.types.setTypeParser(20, (v) => Number(v));
  pg.types.setTypeParser(1700, (v) => Number(v));
  const u = new URL(rawUrl);
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'supa', 'pgbouncer']) u.searchParams.delete(k);
  const pool = new pg.Pool({
    connectionString: u.toString(),
    ssl: local ? false : { rejectUnauthorized: false }, // Supabase's pooler certificate isn't in Node's default list
    max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 15_000,
  });
  pool.on('error', (e) => console.error('Postgres pool error:', e.message));
  const res = (r) => ({ changes: r.rowCount ?? 0, lastInsertRowid: r.rows?.[0]?.id ?? 0 });
  return {
    kind: 'postgres',
    get: async (sql, args) => (await pool.query(toPostgres(sql), clean(args))).rows[0],
    all: async (sql, args) => (await pool.query(toPostgres(sql), clean(args))).rows,
    run: async (sql, args) => res(await pool.query(toPostgres(sql), clean(args))),
    insertId: async (sql, args) => Number((await pool.query(toPostgres(sql) + ' RETURNING id', clean(args))).rows[0].id),
    batch: async (stmts) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = [];
        for (const [sql, args] of stmts) out.push(res(await c.query(toPostgres(sql), clean(args))));
        await c.query('COMMIT');
        return out;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
    },
    exec: async (sql) => { await pool.query(sql); },
  };
}

async function makeTurso(url, authToken) {
  let createClient;
  try { ({ createClient } = await import('@libsql/client')); }
  catch { throw new Error('Package @libsql/client is missing. Run "npm install" in the server folder (Vercel does this automatically).'); }
  const c = createClient({ url, authToken });
  const objs = (rs) => rs.rows.map((r) => { const o = {}; rs.columns.forEach((col, i) => (o[col] = r[i])); return o; });
  const res = (rs) => ({ changes: rs.rowsAffected, lastInsertRowid: rs.lastInsertRowid == null ? 0 : Number(rs.lastInsertRowid) });
  return {
    kind: 'turso',
    get: async (sql, args) => objs(await c.execute({ sql, args: clean(args) }))[0],
    all: async (sql, args) => objs(await c.execute({ sql, args: clean(args) })),
    run: async (sql, args) => res(await c.execute({ sql, args: clean(args) })),
    insertId: async (sql, args) => res(await c.execute({ sql, args: clean(args) })).lastInsertRowid,
    batch: async (stmts) => (await c.batch(stmts.map(([sql, args]) => ({ sql, args: clean(args) })), 'write')).map(res),
    exec: async (sql) => { await c.executeMultiple(sql); },
  };
}

async function makeLocal() {
  if (process.env.VERCEL) {
    throw new Error('On Vercel the website needs an online database: connect Supabase to this Vercel project (it adds POSTGRES_URL), then redeploy.');
  }
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const d = new DatabaseSync(path.join(dataDir, 'smsblast.db'));
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const res = (r) => ({ changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) });
  return {
    kind: 'local',
    get: async (sql, args) => d.prepare(sql).get(...clean(args)),
    all: async (sql, args) => d.prepare(sql).all(...clean(args)),
    run: async (sql, args) => res(d.prepare(sql).run(...clean(args))),
    insertId: async (sql, args) => res(d.prepare(sql).run(...clean(args))).lastInsertRowid,
    batch: async (stmts) => {
      d.exec('BEGIN');
      try { const out = stmts.map(([sql, args]) => res(d.prepare(sql).run(...clean(args)))); d.exec('COMMIT'); return out; }
      catch (e) { d.exec('ROLLBACK'); throw e; }
    },
    exec: async (sql) => d.exec(sql),
  };
}

export function initDb() {
  readyPromise ||= (async () => {
    const pgUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;
    const url = process.env.TURSO_DATABASE_URL;
    if (pgUrl) {
      impl = await makePostgres(pgUrl);
      await impl.exec(SCHEMA_PG);
    } else {
      impl = url ? await makeTurso(url, process.env.TURSO_AUTH_TOKEN) : await makeLocal();
      await impl.exec(SCHEMA);
      const cols = await impl.all('PRAGMA table_info(lines)');
      if (!cols.some((c) => c.name === 'rev')) await impl.exec('ALTER TABLE lines ADD COLUMN rev INTEGER NOT NULL DEFAULT 0');
      await impl.exec(SCHEMA_2);
    }
    await migrateCounters();
    if (impl.kind === 'turso') await impl.exec('PRAGMA foreign_keys = ON');
    console.log(`Database: ${impl.kind === 'postgres' ? 'Postgres (' + new URL(pgUrl).hostname + ')' : impl.kind === 'turso' ? 'Turso (' + url.replace(/\?.*/, '') + ')' : 'local file'}`);
  })().catch((e) => { readyPromise = null; throw e; });
  return readyPromise;
}

export const get = (sql, ...args) => impl.get(sql, args);
export const all = (sql, ...args) => impl.all(sql, args);
export const run = (sql, ...args) => impl.run(sql, args);
/** INSERT that returns the new row's id (works on every backend). */
export const insertId = (sql, ...args) => impl.insertId(sql, args);
/** Runs [sql, args] statements as one all-or-nothing unit, in chunks if there are many. */
export async function batch(stmts, chunk = 300) {
  const out = [];
  for (let i = 0; i < stmts.length; i += chunk) out.push(...(await impl.batch(stmts.slice(i, i + chunk))));
  return out;
}
export const dbKind = () => impl?.kind;

// ---------- settings (cached; read on every request is cheap) ----------
let settings = { at: 0, values: {} };
export async function loadSettings(force = false) {
  if (!force && now() - settings.at < 30_000) return;
  const rows = await all('SELECT key, value FROM settings');
  settings = { at: now(), values: Object.fromEntries(rows.map((r) => [r.key, r.value])) };
}
export const getSetting = (key, def = '') => settings.values[key] ?? def;
export async function setSetting(key, value) {
  await run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value));
  settings.values[key] = String(value);
}

// ---------- phone numbers ----------
// Normalise so "0917 123 4567" and "+639171234567" become the same conversation.
export function normPhone(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  const plus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (!digits) return s.toLowerCase(); // alphanumeric sender IDs like "GCASH"
  if (plus) return '+' + digits;
  const cc = getSetting('country_code', '').replace(/\D/g, '');
  if (cc) {
    if (digits.startsWith('00')) return '+' + digits.slice(2);
    if (digits.startsWith('0') && digits.length >= 8) return '+' + cc + digits.slice(1);
    if (digits.startsWith(cc) && digits.length >= cc.length + 8) return '+' + digits;
  }
  return digits;
}
export function isValidPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 7 && d.length <= 15;
}

// ---------- time zone (Vercel runs in UTC; the daily cap should reset at local midnight) ----------
export const TZ = process.env.APP_TIMEZONE || 'Asia/Manila';
export function startOfToday() {
  const t = Date.now();
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const localAsUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const offset = localAsUtc - Math.floor(t / 1000) * 1000;
  return Date.UTC(+p.year, +p.month - 1, +p.day) - offset;
}
/** Today's date in the app's time zone, e.g. "2026-11-23" (the daily cap resets when this changes). */
export function todayKey() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
