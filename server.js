// SMS Blast server. Runs on your PC (node server.js) or on Vercel (with a Turso database).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { initDb, get, all, run, insertId, batch, now, loadSettings, getSetting, setSetting, normPhone, isValidPhone, startOfToday, todayKey, rebuildLineTotals, TZ } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const SENDING_TIMEOUT_MS = 15 * 60 * 1000;   // no confirmation from phone after 15 min = failed
const DEVICE_ONLINE_MS = 60 * 1000;          // phone counts as online if seen in the last 60s
const POLL_BUSY_MS = 3000;                   // phone checks in this often while texts are waiting
const POLL_IDLE_MS = 10000;                  // ...and this often when there is nothing to send

// ---------- helpers ----------
const hashPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPw = (pw, stored) => { const [salt, h] = stored.split(':'); const a = Buffer.from(h, 'hex'); const b = crypto.scryptSync(pw, salt, 64); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const token = (n = 24) => crypto.randomBytes(n).toString('base64url');
const placeholders = (arr) => arr.map(() => '?').join(',');
const fmtTime = (t) => (t ? new Date(t).toLocaleString('en-US', { timeZone: TZ }) : '');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new HttpError(400, msg); };

function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function readBody(req) {
  if (req.body !== undefined && req.body !== null) { // some hosts pre-parse the body
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
    try { return Promise.resolve(JSON.parse(String(req.body) || '{}')); } catch { return Promise.reject(new HttpError(400, 'Invalid JSON')); }
  }
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 25e6) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); if (!raw) return resolve({}); try { resolve(JSON.parse(raw)); } catch { reject(new HttpError(400, 'Invalid JSON')); } });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {}; (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
const isHttps = (req) => (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';

function render(template, vars) {
  const lower = {}; for (const [k, v] of Object.entries(vars)) lower[k.toLowerCase().trim()] = v;
  // {field} or {field|fallback}, e.g. "Hi {name|there}"
  return template.replace(/\{\s*([^{}|]+?)\s*(?:\|([^{}]*))?\}/g, (m, key, fb) => { const v = lower[key.toLowerCase()]; return v == null || v === '' ? (fb ?? '') : String(v); });
}

function cleanForSending(raw) {
  const s = String(raw).trim();
  const n = normPhone(s);
  return n.startsWith('+') ? n : s.replace(/[\s\-().]/g, '');
}

// ---------- auth ----------
async function getUser(req) {
  const sid = parseCookies(req).sid; if (!sid) return null;
  return (await get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?', sid, now())) || null;
}
async function requireUser(req) { const u = await getUser(req); if (!u) throw new HttpError(401, 'Not logged in'); return u; }
async function requireAdmin(req) { const u = await requireUser(req); if (u.role !== 'admin') throw new HttpError(403, 'Admin only'); return u; }
// Which line is this request about? Line users are locked to their own line.
async function lineFor(u, lineId) {
  if (u.role !== 'admin' && lineId != null && lineId !== '' && Number(lineId) !== u.line_id) throw new HttpError(403, 'Not your line');
  const id = u.role === 'admin' ? Number(lineId) : u.line_id;
  if (!id) bad('No line selected');
  const line = await get('SELECT * FROM lines WHERE id=?', id);
  if (!line) throw new HttpError(404, 'Line not found');
  return line;
}
async function requireDevice(req) {
  const auth = req.headers.authorization || '';
  const t = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const d = t && (await get('SELECT * FROM devices WHERE token=?', t));
  if (!d) throw new HttpError(401, 'Unknown device token');
  const n = now();
  if (!d.last_seen || n - d.last_seen > 20_000) { await run('UPDATE devices SET last_seen=? WHERE id=?', n, d.id); d.last_seen = n; }
  return d;
}

// ---------- line / device stats ----------
async function lineStats(line) {
  const dev = line.device_id ? await get('SELECT id,name,last_seen FROM devices WHERE id=?', line.device_id) : null;
  return {
    id: line.id, phone_number: line.phone_number, label: line.label, device_id: line.device_id, sub_id: line.sub_id,
    delay_sec: line.delay_sec, daily_cap: line.daily_cap, paused: !!line.paused, rev: line.rev || 0,
    device_name: dev?.name || null, device_online: !!(dev && dev.last_seen && now() - dev.last_seen < DEVICE_ONLINE_MS), device_last_seen: dev?.last_seen || null,
    sent_today: sentToday(line), queued: line.queued_n || 0, unread: line.unread_n || 0,
  };
}
const sentToday = (line) => (line.sent_day === todayKey() ? line.sent_day_n || 0 : 0);

// Attach phone-synced messages to the right line once a line is (re)assigned to a device SIM.
async function reassignMessages(deviceId) {
  if (!deviceId) return;
  const lines = await all('SELECT id, sub_id FROM lines WHERE device_id=? ORDER BY id', deviceId);
  if (!lines.length) return;
  const stmts = lines.filter((l) => l.sub_id != null).map((l) => ['UPDATE messages SET line_id=? WHERE device_id=? AND sub_id=? AND (line_id IS NULL OR line_id<>?)', [l.id, deviceId, l.sub_id, l.id]]);
  const subs = lines.map((l) => l.sub_id).filter((s) => s != null);
  stmts.push([`UPDATE messages SET line_id=? WHERE device_id=? AND (line_id IS NULL OR line_id<>?) AND (sub_id IS NULL${subs.length ? ` OR sub_id NOT IN (${placeholders(subs)})` : ''})`, [lines[0].id, deviceId, lines[0].id, ...subs]]);
  const moved = (await batch(stmts)).reduce((n, r) => n + r.changes, 0);
  if (moved) await rebuildLineTotals(lines.map((l) => l.id));
}

async function refreshBlastStatus(blastId) {
  if (!blastId) return;
  const b = await get('SELECT status, n_queued, n_sending FROM blasts WHERE id=?', blastId);
  if (!b || !['scheduled', 'sending'].includes(b.status)) return;
  if (b.n_queued + b.n_sending <= 0) await run("UPDATE blasts SET status='completed', completed_at=? WHERE id=? AND status IN ('scheduled','sending')", now(), blastId);
}

function outgoingStmt({ line, to, body, blastId = null, contactName = null, scheduledAt = null, source }) {
  const t = now();
  return [`INSERT INTO messages(line_id,device_id,sub_id,blast_id,contact_name,direction,address,address_norm,body,status,source,scheduled_at,msg_time,created_at)
           VALUES(?,?,?,?,?,'out',?,?,?,'queued',?,?,?,?)`,
    [line.id, line.device_id, line.sub_id, blastId, contactName, cleanForSending(to), normPhone(to), body, source, scheduledAt, scheduledAt || t, t]];
}

async function contactMap(lineId) {
  const rows = await all('SELECT id, phone_norm, name, attrs FROM contacts WHERE line_id=?', lineId);
  return new Map(rows.map((c) => [c.phone_norm, c]));
}

// ---------- blast recipient building ----------
async function buildRecipients(line, body) {
  const map = new Map(); const invalid = [];
  const add = (phone, vars) => {
    if (!isValidPhone(phone)) { if (String(phone || '').trim()) invalid.push(String(phone)); return; }
    const n = normPhone(phone);
    if (!map.has(n)) map.set(n, { phone: String(phone).trim(), vars: { phone: String(phone).trim(), ...vars } });
  };
  const gids = (body.groupIds || []).map(Number).filter(Boolean);
  if (gids.length) {
    const rows = await all(`SELECT c.* FROM contacts c JOIN group_members gm ON gm.contact_id=c.id JOIN groups g ON g.id=gm.group_id WHERE gm.group_id IN (${placeholders(gids)}) AND g.line_id=?`, ...gids, line.id);
    for (const c of rows) add(c.phone, { name: c.name || '', ...JSON.parse(c.attrs || '{}') });
  }
  if (body.numbers) {
    const contacts = await contactMap(line.id);
    for (const p of String(body.numbers).split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
      const c = contacts.get(normPhone(p));
      add(p, c ? { name: c.name || '', ...JSON.parse(c.attrs || '{}') } : {});
    }
  }
  if (Array.isArray(body.rows) && body.phoneColumn) {
    for (const r of body.rows) {
      const vars = {}; for (const [k, v] of Object.entries(r)) if (k !== body.phoneColumn) vars[k] = v == null ? '' : String(v);
      if (body.nameColumn && r[body.nameColumn] != null) vars.name = String(r[body.nameColumn]);
      add(r[body.phoneColumn], vars);
    }
  }
  return { recipients: [...map.values()], invalid };
}

/** Builds the statements that add/update contacts (and put them in a group). */
function contactStmts(lineId, rows, phoneColumn, nameColumn, groupId, existing) {
  const stmts = []; let added = 0, updated = 0; const invalid = []; const seen = new Set();
  for (const r of rows) {
    const phone = r[phoneColumn];
    if (!isValidPhone(phone)) { if (String(phone || '').trim()) invalid.push(String(phone)); continue; }
    const attrs = {}; for (const [k, v] of Object.entries(r)) if (k !== phoneColumn && k !== nameColumn && v != null && v !== '') attrs[k] = String(v);
    const name = nameColumn ? String(r[nameColumn] ?? '') : '';
    const n = normPhone(phone);
    const ex = existing.get(n);
    if (ex) {
      const merged = { ...JSON.parse(ex.attrs || '{}'), ...attrs };
      stmts.push(["UPDATE contacts SET name=COALESCE(NULLIF(?,''),name), attrs=? WHERE id=?", [name, JSON.stringify(merged), ex.id]]);
      if (!seen.has(n)) updated++;
    } else {
      stmts.push([`INSERT INTO contacts(line_id,phone,phone_norm,name,attrs,created_at) VALUES(?,?,?,?,?,?)
                   ON CONFLICT(line_id, phone_norm) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),contacts.name), attrs=excluded.attrs`,
        [lineId, String(phone).trim(), n, name, JSON.stringify(attrs), now()]]);
      if (!seen.has(n)) added++;
    }
    seen.add(n);
    if (groupId) stmts.push(['INSERT OR IGNORE INTO group_members(group_id,contact_id) SELECT CAST(? AS BIGINT), id FROM contacts WHERE line_id=? AND phone_norm=?', [groupId, lineId, n]]);
  }
  return { stmts, added, updated, invalid };
}

function csvCell(v) { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = []; const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

// --- setup & auth ---
route('GET', '/api/setup-needed', async () => ({ needed: (await get('SELECT COUNT(*) c FROM users')).c === 0 }));
route('POST', '/api/setup', async (req, res, p, body) => {
  if ((await get('SELECT COUNT(*) c FROM users')).c > 0) bad('Setup already done');
  if (!body.username || !body.password || body.password.length < 6) bad('Username and a password of 6+ characters are required');
  await run("INSERT INTO users(username,password_hash,role,created_at) VALUES(?,?, 'admin', ?)", body.username.trim(), hashPw(body.password), now());
  return { ok: true };
});
route('POST', '/api/login', async (req, res, p, body) => {
  const u = await get('SELECT * FROM users WHERE username=?', String(body.username || '').trim());
  if (!u || !checkPw(String(body.password || ''), u.password_hash)) throw new HttpError(401, 'Wrong username or password');
  const t = token();
  await batch([
    ['DELETE FROM sessions WHERE expires_at<?', [now()]],
    ['INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,?)', [t, u.id, now() + 30 * 864e5]],
  ]);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${isHttps(req) ? '; Secure' : ''}`);
  return { ok: true };
});
route('POST', '/api/logout', async (req, res) => {
  const sid = parseCookies(req).sid; if (sid) await run('DELETE FROM sessions WHERE token=?', sid);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0'); return { ok: true };
});
route('GET', '/api/me', async (req) => {
  const u = await requireUser(req);
  const lines = u.role === 'admin' ? await all('SELECT * FROM lines ORDER BY id') : await all('SELECT * FROM lines WHERE id=?', u.line_id);
  const stats = []; for (const l of lines) stats.push(await lineStats(l));
  return { user: { id: u.id, username: u.username, role: u.role, line_id: u.line_id }, lines: stats, countryCode: getSetting('country_code', '') };
});
route('POST', '/api/me/password', async (req, res, p, body) => {
  const u = await requireUser(req);
  if (!checkPw(String(body.current || ''), u.password_hash)) bad('Current password is wrong');
  if (!body.password || body.password.length < 6) bad('New password must be 6+ characters');
  await run('UPDATE users SET password_hash=? WHERE id=?', hashPw(body.password), u.id); return { ok: true };
});

// --- admin: settings, devices, lines ---
route('GET', '/api/settings', async (req) => { await requireAdmin(req); return { country_code: getSetting('country_code', '') }; });
route('PUT', '/api/settings', async (req, res, p, body) => {
  await requireAdmin(req);
  if (body.country_code != null) await setSetting('country_code', String(body.country_code).replace(/\D/g, ''));
  return { ok: true };
});

route('GET', '/api/devices', async (req) => {
  await requireAdmin(req);
  const devices = await all('SELECT * FROM devices ORDER BY id');
  const sims = await all('SELECT * FROM device_sims ORDER BY slot');
  const counts = new Map((await all('SELECT l.device_id, SUM(t.total) c FROM threads t JOIN lines l ON l.id=t.line_id WHERE l.device_id IS NOT NULL GROUP BY l.device_id')).map((r) => [r.device_id, r.c]));
  return devices.map((d) => ({ ...d, online: !!(d.last_seen && now() - d.last_seen < DEVICE_ONLINE_MS), sims: sims.filter((s) => s.device_id === d.id), messages: counts.get(d.id) || 0 }));
});
route('POST', '/api/devices', async (req, res, p, body) => {
  await requireAdmin(req); if (!body.name) bad('Name required');
  const id = await insertId('INSERT INTO devices(name,token,created_at) VALUES(?,?,?)', body.name.trim(), token(18), now());
  return get('SELECT * FROM devices WHERE id=?', id);
});
route('POST', '/api/devices/:id/resync', async (req, res, p) => { await requireAdmin(req); await run('UPDATE devices SET resync_requested=1 WHERE id=?', p.id); return { ok: true }; });
route('DELETE', '/api/devices/:id', async (req, res, p) => {
  await requireAdmin(req);
  await batch([
    ['DELETE FROM device_sims WHERE device_id=?', [p.id]],
    ['UPDATE lines SET device_id=NULL, sub_id=NULL WHERE device_id=?', [p.id]],
    ['DELETE FROM devices WHERE id=?', [p.id]],
  ]);
  return { ok: true };
});

route('GET', '/api/lines', async (req) => { await requireAdmin(req); const out = []; for (const l of await all('SELECT * FROM lines ORDER BY id')) out.push(await lineStats(l)); return out; });
route('POST', '/api/lines', async (req, res, p, body) => {
  await requireAdmin(req);
  if (!body.phone_number || !isValidPhone(body.phone_number)) bad('A valid phone number is required');
  if (!body.password || body.password.length < 6) bad('Password must be 6+ characters');
  const phone = body.phone_number.trim();
  if (await get('SELECT 1 x FROM users WHERE username=?', phone)) bad('A login with this phone number already exists');
  await batch([
    ['INSERT INTO lines(phone_number,label,device_id,sub_id,delay_sec,daily_cap,created_at) VALUES(?,?,?,?,?,?,?)',
      [phone, body.label || '', body.device_id || null, body.sub_id ?? null, Number(body.delay_sec ?? 8), Number(body.daily_cap ?? 200), now()]],
    ["INSERT INTO users(username,password_hash,role,line_id,created_at) VALUES(?,?,'line',(SELECT id FROM lines WHERE phone_number=?),?)", [phone, hashPw(body.password), phone, now()]],
  ]);
  await reassignMessages(body.device_id);
  return lineStats(await get('SELECT * FROM lines WHERE phone_number=?', phone));
});
route('PUT', '/api/lines/:id', async (req, res, p, body) => {
  await requireAdmin(req);
  const line = await get('SELECT * FROM lines WHERE id=?', p.id); if (!line) throw new HttpError(404, 'Line not found');
  const f = { ...line, ...body };
  if (body.password && body.password.length < 6) bad('Password must be 6+ characters');
  const stmts = [
    ['UPDATE lines SET label=?, device_id=?, sub_id=?, delay_sec=?, daily_cap=?, paused=? WHERE id=?',
      [f.label || '', f.device_id || null, f.sub_id ?? null, Math.max(0, Number(f.delay_sec)), Math.max(1, Number(f.daily_cap)), f.paused ? 1 : 0, line.id]],
    // queued messages follow the line to its new SIM
    ["UPDATE messages SET device_id=?, sub_id=? WHERE line_id=? AND status='queued'", [f.device_id || null, f.sub_id ?? null, line.id]],
  ];
  if (body.password) stmts.push(["UPDATE users SET password_hash=? WHERE line_id=? AND role='line'", [hashPw(body.password), line.id]]);
  await batch(stmts);
  await reassignMessages(f.device_id); if (line.device_id && line.device_id !== f.device_id) await reassignMessages(line.device_id);
  return lineStats(await get('SELECT * FROM lines WHERE id=?', line.id));
});
route('DELETE', '/api/lines/:id', async (req, res, p) => {
  await requireAdmin(req);
  const id = Number(p.id);
  await batch([
    ['DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE line_id=?)', [id]],
    ['DELETE FROM users WHERE line_id=?', [id]],
    ['DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE line_id=?)', [id]],
    ['DELETE FROM groups WHERE line_id=?', [id]],
    ['DELETE FROM contacts WHERE line_id=?', [id]],
    ['DELETE FROM messages WHERE line_id=?', [id]],
    ['DELETE FROM threads WHERE line_id=?', [id]],
    ['DELETE FROM blasts WHERE line_id=?', [id]],
    ['DELETE FROM lines WHERE id=?', [id]],
  ]);
  return { ok: true };
});

route('GET', '/api/lines/:id/stats', async (req, res, p) => { const u = await requireUser(req); return lineStats(await lineFor(u, p.id)); });

// --- conversations ---
route('GET', '/api/conversations', async (req, res, p, body, url) => {
  const u = await requireUser(req); const line = await lineFor(u, url.searchParams.get('lineId'));
  const search = (url.searchParams.get('q') || '').trim();
  const cols = `t.address_norm, COALESCE(m.address, t.address) address, m.body, m.direction, m.status, t.last_time msg_time, t.unread, t.total, c.name contact_name`;
  const from = `FROM threads t LEFT JOIN messages m ON m.id=t.last_id LEFT JOIN contacts c ON c.line_id=t.line_id AND c.phone_norm=t.address_norm`;
  if (!search) {
    // only the 100 most recent conversations: a handful of rows instead of the whole message history
    return all(`SELECT ${cols} ${from} WHERE t.line_id=? ORDER BY t.last_time DESC LIMIT 100`, line.id);
  }
  const like = `%${search}%`;
  const byText = (await all('SELECT DISTINCT address_norm FROM messages WHERE line_id=? AND body LIKE ? LIMIT 100', line.id, like)).map((r) => r.address_norm);
  return all(`SELECT ${cols} ${from} WHERE t.line_id=? AND (t.address_norm LIKE ? OR t.address LIKE ? OR c.name LIKE ?${byText.length ? ` OR t.address_norm IN (${placeholders(byText)})` : ''})
              ORDER BY t.last_time DESC LIMIT 100`, line.id, like, like, like, ...byText);
});
route('GET', '/api/conversations/:addr', async (req, res, p, body, url) => {
  const u = await requireUser(req); const line = await lineFor(u, url.searchParams.get('lineId'));
  const addr = decodeURIComponent(p.addr);
  await run("UPDATE messages SET is_read=1 WHERE line_id=? AND address_norm=? AND direction='in' AND is_read=0", line.id, addr);
  const contact = await get('SELECT * FROM contacts WHERE line_id=? AND phone_norm=?', line.id, addr);
  const messages = await all('SELECT m.*, b.name blast_name FROM messages m LEFT JOIN blasts b ON b.id=m.blast_id WHERE m.line_id=? AND m.address_norm=? ORDER BY m.msg_time, m.id', line.id, addr);
  return { contact: contact || null, messages };
});
route('POST', '/api/send', async (req, res, p, body) => {
  const u = await requireUser(req); const line = await lineFor(u, body.lineId);
  if (!isValidPhone(body.to)) bad('Invalid phone number');
  if (!String(body.body || '').trim()) bad('Message is empty');
  const [sql, args] = outgoingStmt({ line, to: body.to, body: String(body.body), source: 'web' });
  const id = await insertId(sql, ...args);
  return get('SELECT * FROM messages WHERE id=?', id);
});
route('POST', '/api/messages/:id/retry', async (req, res, p) => {
  const u = await requireUser(req);
  const m = await get('SELECT * FROM messages WHERE id=?', p.id); if (!m) throw new HttpError(404, 'Not found');
  await lineFor(u, m.line_id);
  if (m.status !== 'failed') bad('Only failed messages can be retried');
  const stmts = [["UPDATE messages SET status='queued', error=NULL, parts_ok=0, parts_total=NULL, dispatched_at=NULL, scheduled_at=NULL WHERE id=?", [m.id]]];
  if (m.blast_id) stmts.push(["UPDATE blasts SET status='sending', completed_at=NULL WHERE id=? AND status='completed'", [m.blast_id]]);
  await batch(stmts);
  return { ok: true };
});

// --- contacts & groups ---
route('GET', '/api/groups', async (req, res, p, body, url) => {
  const u = await requireUser(req); const line = await lineFor(u, url.searchParams.get('lineId'));
  return all('SELECT g.*, (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id=g.id) members FROM groups g WHERE line_id=? ORDER BY name', line.id);
});
route('POST', '/api/groups', async (req, res, p, body) => {
  const u = await requireUser(req); const line = await lineFor(u, body.lineId); if (!body.name) bad('Group name required');
  const id = await insertId('INSERT INTO groups(line_id,name,created_at) VALUES(?,?,?)', line.id, body.name.trim(), now());
  return get('SELECT * FROM groups WHERE id=?', id);
});
async function getGroup(u, id) { const g = await get('SELECT * FROM groups WHERE id=?', id); if (!g) throw new HttpError(404, 'Not found'); await lineFor(u, g.line_id); return g; }
route('DELETE', '/api/groups/:id', async (req, res, p) => {
  const u = await requireUser(req); const g = await getGroup(u, p.id);
  await batch([['DELETE FROM group_members WHERE group_id=?', [g.id]], ['DELETE FROM groups WHERE id=?', [g.id]]]);
  return { ok: true };
});
route('POST', '/api/groups/:id/members', async (req, res, p, body) => {
  const u = await requireUser(req); const g = await getGroup(u, p.id);
  const stmts = [];
  for (const cid of body.add || []) stmts.push(['INSERT OR IGNORE INTO group_members(group_id,contact_id) SELECT CAST(? AS BIGINT), id FROM contacts WHERE id=? AND line_id=?', [g.id, cid, g.line_id]]);
  for (const cid of body.remove || []) stmts.push(['DELETE FROM group_members WHERE group_id=? AND contact_id=?', [g.id, cid]]);
  if (stmts.length) await batch(stmts);
  return { ok: true };
});
route('GET', '/api/contacts', async (req, res, p, body, url) => {
  const u = await requireUser(req); const line = await lineFor(u, url.searchParams.get('lineId'));
  const gid = url.searchParams.get('groupId'); const s = (url.searchParams.get('q') || '').trim();
  let sql = "SELECT c.*, (SELECT GROUP_CONCAT(g.name, ', ') FROM group_members gm JOIN groups g ON g.id=gm.group_id WHERE gm.contact_id=c.id) group_names FROM contacts c";
  const args = [];
  if (gid) { sql += ' JOIN group_members gm2 ON gm2.contact_id=c.id AND gm2.group_id=?'; args.push(gid); }
  sql += ' WHERE c.line_id=?'; args.push(line.id);
  if (s) { sql += ' AND (c.name LIKE ? OR c.phone LIKE ? OR c.attrs LIKE ?)'; args.push(`%${s}%`, `%${s}%`, `%${s}%`); }
  sql += " ORDER BY LOWER(COALESCE(c.name,'')), c.phone LIMIT 5000";
  return (await all(sql, ...args)).map((c) => ({ ...c, attrs: JSON.parse(c.attrs || '{}') }));
});
route('POST', '/api/contacts', async (req, res, p, body) => {
  const u = await requireUser(req); const line = await lineFor(u, body.lineId);
  if (!isValidPhone(body.phone)) bad('Invalid phone number');
  const existing = await contactMap(line.id);
  const r = contactStmts(line.id, [{ phone: body.phone, name: body.name || '', ...(body.attrs || {}) }], 'phone', 'name', body.groupId || null, existing);
  await batch(r.stmts);
  return { added: r.added, updated: r.updated, invalid: r.invalid };
});
async function getContact(u, id) { const c = await get('SELECT * FROM contacts WHERE id=?', id); if (!c) throw new HttpError(404, 'Not found'); await lineFor(u, c.line_id); return c; }
route('PUT', '/api/contacts/:id', async (req, res, p, body) => {
  const u = await requireUser(req); const c = await getContact(u, p.id);
  await run('UPDATE contacts SET name=?, attrs=? WHERE id=?', body.name ?? c.name, JSON.stringify(body.attrs ?? JSON.parse(c.attrs)), c.id);
  return { ok: true };
});
route('DELETE', '/api/contacts/:id', async (req, res, p) => {
  const u = await requireUser(req); const c = await getContact(u, p.id);
  await batch([['DELETE FROM group_members WHERE contact_id=?', [c.id]], ['DELETE FROM contacts WHERE id=?', [c.id]]]);
  return { ok: true };
});
route('POST', '/api/contacts/import', async (req, res, p, body) => {
  const u = await requireUser(req); const line = await lineFor(u, body.lineId);
  if (!Array.isArray(body.rows) || !body.phoneColumn) bad('Rows and phone column are required');
  let groupId = body.groupId || null;
  if (!groupId && body.newGroupName) groupId = await insertId('INSERT INTO groups(line_id,name,created_at) VALUES(?,?,?)', line.id, body.newGroupName.trim(), now());
  const r = contactStmts(line.id, body.rows, body.phoneColumn, body.nameColumn || null, groupId, await contactMap(line.id));
  await batch(r.stmts);
  return { added: r.added, updated: r.updated, invalid: r.invalid, groupId };
});

// --- blasts ---
route('POST', '/api/blasts/preview', async (req, res, p, body) => {
  const u = await requireUser(req); const line = await lineFor(u, body.lineId);
  const { recipients, invalid } = await buildRecipients(line, body);
  return { count: recipients.length, invalid, samples: recipients.slice(0, 5).map((r) => ({ phone: r.phone, text: render(body.template || '', r.vars) })) };
});
route('POST', '/api/blasts', async (req, res, p, body) => {
  const u = await requireUser(req); const line = await lineFor(u, body.lineId);
  if (!String(body.template || '').trim()) bad('Message is empty');
  const { recipients } = await buildRecipients(line, body);
  if (!recipients.length) bad('No valid recipients');
  const sched = body.scheduledAt ? Number(body.scheduledAt) : null;
  // Create the blast paused, add its messages, then switch it on, so the phone never sees a half-written blast.
  const bid = await insertId('INSERT INTO blasts(line_id,name,template,scheduled_at,status,total,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
    line.id, (body.name || '').trim() || `Blast ${fmtTime(now())}`, body.template, sched, 'paused', recipients.length, u.username, now());
  try {
    const stmts = recipients.map((r) => outgoingStmt({ line, to: r.phone, body: render(body.template, r.vars), blastId: bid, contactName: r.vars.name || null, scheduledAt: sched, source: 'blast' }));
    await batch(stmts);
    if (body.saveToGroupName && Array.isArray(body.rows) && body.phoneColumn) {
      const gid = await insertId('INSERT INTO groups(line_id,name,created_at) VALUES(?,?,?)', line.id, body.saveToGroupName.trim(), now());
      await batch(contactStmts(line.id, body.rows, body.phoneColumn, body.nameColumn || null, gid, await contactMap(line.id)).stmts);
    }
    await run("UPDATE blasts SET status='scheduled' WHERE id=?", bid);
  } catch (e) {
    await batch([['DELETE FROM messages WHERE blast_id=?', [bid]], ['DELETE FROM blasts WHERE id=?', [bid]]]).catch(() => {});
    throw e;
  }
  return { id: bid, total: recipients.length };
});
function blastSummary(b) {
  const counts = {};
  for (const st of ['queued', 'sending', 'sent', 'delivered', 'failed', 'cancelled']) if (b['n_' + st]) counts[st] = b['n_' + st];
  return { ...b, counts, replied: b.n_replied || 0 };
}
route('GET', '/api/blasts', async (req, res, p, body, url) => {
  const u = await requireUser(req); const line = await lineFor(u, url.searchParams.get('lineId'));
  const active = await all("SELECT id FROM blasts WHERE line_id=? AND status IN ('scheduled','sending')", line.id);
  for (const b of active) await refreshBlastStatus(b.id);
  return (await all('SELECT * FROM blasts WHERE line_id=? ORDER BY id DESC LIMIT 200', line.id)).map(blastSummary);
});
const RECIPIENT_COLS = 'm.id, m.address, m.address_norm, m.contact_name, m.body, m.status, m.error, m.dispatched_at, m.sent_at, m.delivered_at, m.reply_body reply, m.reply_at';
function blastRecipients(id) {
  return all(`SELECT ${RECIPIENT_COLS} FROM messages m WHERE m.blast_id=? ORDER BY m.id`, id);
}
const PAGE_SIZE = 100;
async function blastRecipientsPage(id, status, page) {
  const offset = Math.max(0, page) * PAGE_SIZE;
  let rows;
  if (status === 'replied') rows = await all(`SELECT ${RECIPIENT_COLS} FROM messages m WHERE m.blast_id=? AND m.reply_at IS NOT NULL ORDER BY m.id LIMIT ? OFFSET ?`, id, PAGE_SIZE + 1, offset);
  else if (status) rows = await all(`SELECT ${RECIPIENT_COLS} FROM messages m WHERE m.blast_id=? AND m.status=? ORDER BY m.id LIMIT ? OFFSET ?`, id, status, PAGE_SIZE + 1, offset);
  else rows = await all(`SELECT ${RECIPIENT_COLS} FROM messages m WHERE m.blast_id=? ORDER BY m.id LIMIT ? OFFSET ?`, id, PAGE_SIZE + 1, offset);
  return { recipients: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE, page: Math.max(0, page), pageSize: PAGE_SIZE };
}
async function getBlast(u, id) { const b = await get('SELECT * FROM blasts WHERE id=?', id); if (!b) throw new HttpError(404, 'Blast not found'); await lineFor(u, b.line_id); return b; }
route('GET', '/api/blasts/:id', async (req, res, p) => {
  const u = await requireUser(req); const b = await getBlast(u, p.id); await refreshBlastStatus(b.id);
  const url = new URL(req.url, 'http://localhost');
  const page = await blastRecipientsPage(b.id, url.searchParams.get('status') || '', Number(url.searchParams.get('page') || 0));
  return { ...blastSummary(await get('SELECT * FROM blasts WHERE id=?', b.id)), ...page };
});
route('POST', '/api/blasts/:id/:action', async (req, res, p) => {
  const u = await requireUser(req); const b = await getBlast(u, p.id);
  if (p.action === 'pause' && ['scheduled', 'sending'].includes(b.status)) await run("UPDATE blasts SET status='paused' WHERE id=?", b.id);
  else if (p.action === 'resume' && b.status === 'paused') { await run("UPDATE blasts SET status='sending' WHERE id=?", b.id); await refreshBlastStatus(b.id); }
  else if (p.action === 'cancel' && ['scheduled', 'sending', 'paused'].includes(b.status)) {
    await batch([["UPDATE messages SET status='cancelled' WHERE blast_id=? AND status='queued'", [b.id]], ["UPDATE blasts SET status='cancelled', completed_at=? WHERE id=?", [now(), b.id]]]);
  } else if (p.action === 'retry-failed') {
    const r = await run("UPDATE messages SET status='queued', error=NULL, parts_ok=0, parts_total=NULL, dispatched_at=NULL, scheduled_at=NULL WHERE blast_id=? AND status='failed'", b.id);
    if (r.changes) await run("UPDATE blasts SET status='sending', completed_at=NULL WHERE id=?", b.id);
  } else bad('Action not allowed in current state');
  return { ok: true };
});

// --- device (Android app) API ---
route('POST', '/api/device/hello', async (req, res, p, body) => {
  const d = await requireDevice(req);
  const stmts = [['UPDATE devices SET app_version=?, model=? WHERE id=?', [body.appVersion || null, body.model || null, d.id]]];
  if (Array.isArray(body.sims)) {
    stmts.push(['DELETE FROM device_sims WHERE device_id=?', [d.id]]);
    for (const s of body.sims) stmts.push(['INSERT INTO device_sims(device_id,sub_id,slot,carrier,number,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(device_id, sub_id) DO UPDATE SET slot=excluded.slot, carrier=excluded.carrier, number=excluded.number, updated_at=excluded.updated_at', [d.id, Number(s.subId), s.slot ?? null, s.carrier || null, s.number || null, now()]]);
  }
  await batch(stmts);
  return { ok: true, deviceName: d.name, lines: await all('SELECT phone_number, sub_id FROM lines WHERE device_id=?', d.id), resync: !!d.resync_requested, pollMs: POLL_IDLE_MS };
});

route('POST', '/api/device/poll', async (req) => {
  const d = await requireDevice(req); const t = now();
  // texts stuck in "sending" with no answer from the phone are marked failed
  const stuck = await all("SELECT id, blast_id FROM messages WHERE device_id=? AND status='sending' AND dispatched_at<?", d.id, t - SENDING_TIMEOUT_MS);
  if (stuck.length) {
    await batch(stuck.map((m) => ["UPDATE messages SET status='failed', error='No confirmation from phone' WHERE id=?", [m.id]]));
    for (const b of new Set(stuck.map((m) => m.blast_id).filter(Boolean))) await refreshBlastStatus(b);
  }

  const out = []; let busy = false; const day = todayKey();
  for (const line of await all('SELECT * FROM lines WHERE device_id=? AND paused=0', d.id)) {
    if (sentToday(line) >= line.daily_cap) continue;
    // 1) one-to-one replies typed on the website go first and skip the blast delay
    let m = await get("SELECT * FROM messages WHERE line_id=? AND status='queued' AND blast_id IS NULL AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY id LIMIT 1", line.id, t);
    let isBlast = false;
    // 2) blast messages, respecting the per-line delay (looked up per active blast: one row each)
    if (!m) {
      const delayOk = !line.last_dispatch_at || t - line.last_dispatch_at >= line.delay_sec * 1000;
      const blasts = await all("SELECT id FROM blasts WHERE line_id=? AND status IN ('scheduled','sending') AND n_queued>0 AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY id", line.id, t);
      for (const b of blasts) {
        const next = await get("SELECT * FROM messages WHERE blast_id=? AND status='queued' AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY id LIMIT 1", b.id, t);
        if (!next) continue;
        busy = true;
        if (delayOk) { m = next; isBlast = true; }
        break;
      }
    }
    if (!m) continue;
    busy = true;
    const stmts = [
      ["UPDATE messages SET status='sending', dispatched_at=?, msg_time=?, device_id=?, sub_id=? WHERE id=? AND status='queued'", [t, t, d.id, line.sub_id, m.id]],
      [`UPDATE lines SET sent_day_n=CASE WHEN sent_day=? THEN sent_day_n+1 ELSE 1 END, sent_day=?${isBlast ? ', last_dispatch_at=?' : ''} WHERE id=?`, isBlast ? [day, day, t, line.id] : [day, day, line.id]],
    ];
    if (m.blast_id) stmts.push(["UPDATE blasts SET status='sending' WHERE id=? AND status='scheduled'", [m.blast_id]]);
    await batch(stmts);
    out.push({ id: m.id, to: m.address, body: m.body, subId: line.sub_id });
  }
  return { messages: out, resync: !!d.resync_requested, nextPollMs: busy ? POLL_BUSY_MS : POLL_IDLE_MS };
});

route('POST', '/api/device/status', async (req, res, p, body) => {
  const d = await requireDevice(req);
  const m = await get('SELECT * FROM messages WHERE id=? AND device_id=?', body.id, d.id);
  if (!m) return { ok: false };
  const t = now();
  if (body.event === 'sent') {
    if (!body.ok) {
      const stmts = [["UPDATE messages SET status='failed', error=? WHERE id=?", [body.error || 'Send failed', m.id]]];
      // it never left the phone, so it shouldn't use up today's limit
      if (m.status !== 'failed' && m.dispatched_at && m.dispatched_at >= startOfToday()) stmts.push(['UPDATE lines SET sent_day_n=CASE WHEN sent_day_n>0 THEN sent_day_n-1 ELSE 0 END WHERE id=? AND sent_day=?', [m.line_id, todayKey()]]);
      await batch(stmts);
    } else if (m.status !== 'failed') {
      const parts = Number(body.parts || 1); const ok = m.parts_ok + 1;
      if (ok >= parts) await run("UPDATE messages SET status=CASE WHEN status='delivered' THEN status ELSE 'sent' END, parts_ok=?, parts_total=?, sent_at=?, msg_time=? WHERE id=?", ok, parts, t, t, m.id);
      else await run('UPDATE messages SET parts_ok=?, parts_total=? WHERE id=?', ok, parts, m.id);
    }
  } else if (body.event === 'delivered') {
    if (body.ok) await run("UPDATE messages SET status='delivered', delivered_at=? WHERE id=? AND status IN ('sent','sending')", t, m.id);
    else await run('UPDATE messages SET error=? WHERE id=?', 'Delivery report: not delivered', m.id);
  }
  await refreshBlastStatus(m.blast_id);
  return { ok: true };
});

// Phone uploads its SMS history (inbox + sent + failed) in batches of up to 300.
route('POST', '/api/device/sync', async (req, res, p, body) => {
  const d = await requireDevice(req);
  const list = (Array.isArray(body.messages) ? body.messages : []).filter((s) => s && s.androidId != null && s.address);
  let stored = 0, matched = 0;
  const stmts = [];
  if (list.length) {
    const ids = [...new Set(list.map((s) => Number(s.androidId)))];
    const existing = new Set((await all(`SELECT android_id FROM messages WHERE device_id=? AND android_id IN (${placeholders(ids)})`, d.id, ...ids)).map((r) => r.android_id));
    const lines = await all('SELECT id, sub_id FROM lines WHERE device_id=? ORDER BY id', d.id);
    const lineForSub = (sub) => (lines.find((l) => l.sub_id === sub) || lines[0])?.id ?? null;
    const outTypes = new Set([2, 4, 5, 6]);
    const outs = list.filter((s) => outTypes.has(Number(s.type)) && !existing.has(Number(s.androidId)));
    const minDate = outs.length ? Math.min(...outs.map((s) => Number(s.date) || now())) : 0;
    // texts sent from the website that the phone's own sent-folder copy should link to (instead of showing twice)
    const candidates = outs.length ? await all(`SELECT id, address_norm, body, dispatched_at FROM messages WHERE device_id=? AND direction='out' AND android_id IS NULL AND dispatched_at IS NOT NULL AND dispatched_at>?`, d.id, minDate - 3600_000) : [];
    const used = new Set(); const seen = new Set();
    for (const s of list) {
      const aid = Number(s.androidId);
      if (existing.has(aid) || seen.has(aid)) continue;
      seen.add(aid);
      const type = Number(s.type); const subId = s.subId == null || s.subId < 0 ? null : Number(s.subId);
      const lineId = lineForSub(subId);
      const an = normPhone(s.address); const date = Number(s.date) || now(); const text = s.body || '';
      if (outTypes.has(type)) {
        let best = null;
        for (const c of candidates) {
          if (used.has(c.id) || c.address_norm !== an || c.body !== text) continue;
          const diff = Math.abs(c.dispatched_at - date);
          if (diff < 3600_000 && (!best || diff < best.diff)) best = { id: c.id, diff };
        }
        if (best) { used.add(best.id); stmts.push(['UPDATE messages SET android_id=? WHERE id=?', [aid, best.id]]); matched++; continue; }
        const status = type === 5 ? 'failed' : type === 2 ? 'sent' : 'sending';
        stmts.push([`INSERT OR IGNORE INTO messages(line_id,device_id,sub_id,direction,address,address_norm,body,status,source,android_id,sent_at,msg_time,created_at)
           VALUES(?,?,?,'out',?,?,?,?,'phone',?,?,?,?)`, [lineId, d.id, subId, s.address, an, text, status, aid, date, date, now()]]);
      } else if (type === 1) {
        stmts.push([`INSERT OR IGNORE INTO messages(line_id,device_id,sub_id,direction,address,address_norm,body,status,source,android_id,msg_time,is_read,created_at)
           VALUES(?,?,?,'in',?,?,?,'received','phone',?,?,?,?)`, [lineId, d.id, subId, s.address, an, text, aid, date, s.read ? 1 : 0, now()]]);
        // remember it as the reply to any earlier blast text to this number (for the blast report)
        if (lineId) stmts.push([`UPDATE messages SET reply_body=?, reply_at=? WHERE line_id=? AND address_norm=? AND direction='out' AND blast_id IS NOT NULL
           AND reply_at IS NULL AND COALESCE(sent_at,dispatched_at,created_at)<=?`, [text, date, lineId, an, date]]);
      } else continue;
      stored++;
    }
  }
  if (body.fullSyncDone) stmts.push(['UPDATE devices SET resync_requested=0 WHERE id=?', [d.id]]);
  if (stmts.length) await batch(stmts);
  return { ok: true, stored, matched };
});

// ---------- CSV export ----------
async function exportBlastCsv(req, res, id) {
  const u = await requireUser(req); const b = await getBlast(u, id);
  const rows = [['Phone', 'Name', 'Status', 'Error', 'Sent at', 'Delivered at', 'First reply', 'Reply at', 'Message']];
  for (const r of await blastRecipients(b.id)) rows.push([r.address, r.contact_name, r.status, r.error, fmtTime(r.sent_at), fmtTime(r.delivered_at), r.reply, fmtTime(r.reply_at), r.body]);
  const csv = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="blast-${b.id}-report.csv"` });
  res.end(csv);
}

// ---------- static files ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC)) return send(res, 403, { error: 'Forbidden' });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

// ---------- server ----------
async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) {
      await initDb();
      await loadSettings();
      const m = url.pathname.match(/^\/api\/blasts\/(\d+)\/export\.csv$/);
      if (m && req.method === 'GET') return await exportBlastCsv(req, res, m[1]);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = url.pathname.match(r.re); if (!match) continue;
        const params = {}; r.keys.forEach((k, i) => (params[k] = match[i + 1]));
        const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {};
        const result = await r.handler(req, res, params, body, url);
        return send(res, 200, result ?? { ok: true });
      }
      return send(res, 404, { error: 'Not found' });
    }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error: ' + e.message });
    else res.end();
  }
}

const server = http.createServer(handler);
if (!process.env.VERCEL) server.listen(PORT, () => {
  console.log(`SMS Blast running at http://localhost:${PORT}`);
  initDb().then(async () => {
    if ((await get('SELECT COUNT(*) c FROM users')).c === 0) console.log('First run: open the site to create the admin account.');
  }).catch((e) => console.error('Database error:', e.message));
});
export default handler;
