// SMS Blast web app — plain JavaScript, no build step.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

const state = { me: null, lines: [], lineId: null, timers: [] };

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/login') && !path.startsWith('/api/me/')) { state.me = null; if (location.hash !== '#/login') location.hash = '#/login'; throw new Error(data.error || 'Not logged in'); }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}
function toast(msg, isError) {
  const d = document.createElement('div'); d.textContent = msg; if (isError) d.className = 'error';
  $('#toast').appendChild(d); setTimeout(() => d.remove(), isError ? 6000 : 3000);
}
const fail = (e) => toast(e.message || String(e), true);
function every(ms, fn) { const t = setInterval(fn, ms); state.timers.push(t); }
function clearTimers() { state.timers.forEach(clearInterval); state.timers = []; }

function fmtTime(t) {
  if (!t) return '';
  const d = new Date(t), today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + (d.getFullYear() !== today.getFullYear() ? ' ' + d.getFullYear() : '');
}
const fmtFull = (t) => (t ? new Date(t).toLocaleString() : '');
const pill = (s) => `<span class="pill ${esc(s)}">${esc(s)}</span>`;

// SMS length: GSM-7 = 160 chars (153 per part), anything else (emoji, ñ etc.) = Unicode 70 (67 per part)
const GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€';
function smsInfo(text) {
  let gsm = true, len = 0;
  for (const ch of text) { if (GSM.includes(ch)) len++; else if (GSM_EXT.includes(ch)) len += 2; else { gsm = false; break; } }
  if (!gsm) len = [...text].length;
  const single = gsm ? 160 : 70, multi = gsm ? 153 : 67;
  const parts = len === 0 ? 0 : len <= single ? 1 : Math.ceil(len / multi);
  return { len, parts, enc: gsm ? 'GSM' : 'Unicode', single };
}

// ---------- file parsing (CSV built in, Excel via SheetJS loaded on demand) ----------
function parseCSV(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  text = text.replace(/^﻿/, '');
  const delim = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
let xlsxLoading;
function loadXLSX() {
  if (window.XLSX) return Promise.resolve();
  xlsxLoading ||= new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js'; s.onload = ok; s.onerror = () => no(new Error('Could not load the Excel reader (needs internet). Save the sheet as CSV instead.')); document.head.appendChild(s); });
  return xlsxLoading;
}
async function readSheetFile(file) {
  let grid;
  if (/\.(xlsx|xls|ods)$/i.test(file.name)) {
    await loadXLSX();
    const wb = XLSX.read(await file.arrayBuffer());
    grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
  } else grid = parseCSV(await file.text());
  grid = grid.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (grid.length < 2) throw new Error('The file needs a header row and at least one data row');
  const headers = grid[0].map((h, i) => String(h).trim() || `Column${i + 1}`);
  const rows = grid.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, String(r[i] ?? '').trim()])));
  const guess = (re) => headers.find((h) => re.test(h)) || '';
  return { headers, rows, phoneGuess: guess(/phone|mobile|number|cell|contact/i) || headers[0], nameGuess: guess(/name/i) };
}

// ---------- modal ----------
function modal(html, onMount) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal">${html}</div>`;
  const close = () => bg.remove();
  bg.addEventListener('mousedown', (e) => { if (e.target === bg) close(); });
  document.body.appendChild(bg);
  onMount?.(bg.firstElementChild, close);
  return close;
}

// ---------- auth screens ----------
async function viewLogin() {
  const { needed } = await api('GET', '/api/setup-needed');
  app.innerHTML = `
    <div class="authbox">
      <h1><span style="font-size:26px">💬</span> SMS Blast</h1>
      ${needed ? '<p class="muted">First run: create the admin account. The admin manages phones and phone-number logins.</p>' : '<p class="muted">Log in with your phone number (or admin username) and password.</p>'}
      <form id="f">
        <label>${needed ? 'Admin username' : 'Phone number / username'}</label><input name="username" autocomplete="username" required autofocus>
        <label>Password</label><input name="password" type="password" autocomplete="${needed ? 'new-password' : 'current-password'}" required>
        <div style="margin-top:16px"><button class="primary" style="width:100%;justify-content:center">${needed ? 'Create admin account' : 'Log in'}</button></div>
        <div class="err" id="err"></div>
      </form>
    </div>`;
  $('#f').onsubmit = async (e) => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    try { if (needed) await api('POST', '/api/setup', f); await api('POST', '/api/login', f); go('#/inbox'); }
    catch (err) { $('#err').textContent = err.message; }
  };
}

// ---------- shell ----------
async function loadMe() {
  const r = await api('GET', '/api/me');
  state.me = r.user; state.lines = r.lines;
  const saved = Number(localStorage.getItem('lineId'));
  state.lineId = r.user.role === 'line' ? r.user.line_id : (r.lines.find((l) => l.id === saved)?.id || r.lines[0]?.id || null);
}
const curLine = () => state.lines.find((l) => l.id === state.lineId);

function shell(active) {
  const isAdmin = state.me.role === 'admin';
  const line = curLine();
  const nav = [['inbox', 'Conversations', line?.unread], ['compose', 'New blast'], ['blasts', 'Blast reports'], ['contacts', 'Contacts']];
  if (isAdmin) nav.push(['admin', 'Phones & logins']);
  app.innerHTML = `
    <div class="shell">
      <aside class="side">
        <div class="logo">💬 SMS Blast</div>
        ${isAdmin ? `<select id="linePick">${state.lines.length ? state.lines.map((l) => `<option value="${l.id}" ${l.id === state.lineId ? 'selected' : ''}>${esc(l.phone_number)}${l.label ? ' · ' + esc(l.label) : ''}</option>`).join('') : '<option>No lines yet</option>'}</select>` : ''}
        ${nav.map(([k, t, b]) => `<a class="nav ${active === k ? 'active' : ''}" href="#/${k}">${t}${b ? `<span class="badge">${b}</span>` : ''}</a>`).join('')}
        <div class="spacer"></div>
        <div class="who">Logged in as <b>${esc(state.me.username)}</b><br>
          <button class="small" id="pwBtn">Change password</button> <button class="small" id="logout">Log out</button></div>
      </aside>
      <main class="main">
        ${line ? statusBar(line) : ''}
        <div id="view"></div>
      </main>
    </div>`;
  $('#logout').onclick = async () => { await api('POST', '/api/logout'); state.me = null; go('#/login'); };
  $('#pwBtn').onclick = changePassword;
  const lp = $('#linePick'); if (lp) lp.onchange = () => { state.lineId = Number(lp.value); localStorage.setItem('lineId', lp.value); location.hash = '#/' + active; route(); };
  return $('#view');
}
function statusBar(l) {
  return `<div class="statusbar" id="statusbar">
    <span><b>${esc(l.phone_number)}</b> ${l.label ? `<span class="muted">${esc(l.label)}</span>` : ''}</span>
    <span>${l.device_id ? `<span class="dot ${l.device_online ? 'on' : 'off'}"></span>${esc(l.device_name)} ${l.device_online ? 'online' : `offline${l.device_last_seen ? ' · last seen ' + fmtTime(l.device_last_seen) : ''}`}` : '<span class="dot off"></span>No phone assigned'}</span>
    <span>Sent today: <b>${l.sent_today}</b> / ${l.daily_cap}</span>
    <span>Queued: <b>${l.queued}</b></span>
    <span class="muted">Delay ${l.delay_sec}s between blast texts</span>
    ${l.paused ? pill('paused') : ''}
  </div>`;
}
async function refreshStatus() {
  if (!state.lineId) return;
  try {
    const l = await api('GET', `/api/lines/${state.lineId}/stats`);
    const i = state.lines.findIndex((x) => x.id === l.id); if (i >= 0) state.lines[i] = l;
    const sb = $('#statusbar'); if (sb) sb.outerHTML = statusBar(l);
    const badge = $('a.nav[href="#/inbox"]'); if (badge) badge.innerHTML = `Conversations${l.unread ? `<span class="badge">${l.unread}</span>` : ''}`;
    return l;
  } catch { return null; }
}
// Checks a cheap change counter every few seconds and reloads the page's data only when something changed.
function watchLine(onChange) {
  let lastRev = curLine()?.rev ?? null;
  every(6000, async () => {
    if (document.hidden) return;
    const l = await refreshStatus();
    if (l && l.rev !== lastRev) { lastRev = l.rev; onChange(); }
  });
}
function changePassword() {
  modal(`<h2>Change password</h2><form id="pw"><label>Current password</label><input type="password" name="current" required>
    <label>New password (6+ characters)</label><input type="password" name="password" required minlength="6">
    <div class="actions"><button type="button" id="c">Cancel</button><button class="primary">Save</button></div></form>`, (m, close) => {
    $('#c', m).onclick = close;
    $('#pw', m).onsubmit = async (e) => { e.preventDefault(); try { await api('POST', '/api/me/password', Object.fromEntries(new FormData(e.target))); toast('Password changed'); close(); } catch (err) { fail(err); } };
  });
}
function needLine(v) {
  v.innerHTML = `<div class="card"><h2>No phone line yet</h2><p>${state.me.role === 'admin' ? 'Go to <a href="#/admin">Phones &amp; logins</a> to register an Android phone and create a phone-number login.' : 'Ask the admin to set up your line.'}</p></div>`;
}

// ---------- conversations ----------
async function viewInbox(addr) {
  const v = shell('inbox'); if (!state.lineId) return needLine(v);
  v.innerHTML = `<div class="inbox">
    <div class="threads"><div class="top"><input id="search" placeholder="Search number, name, text"><button class="primary" id="newMsg" title="New message">＋</button></div><div class="list" id="tlist"></div></div>
    <div class="convo" id="convo"><div class="empty"><div style="font-size:34px">💬</div>Select a conversation<br><span class="small">Messages on the phone appear here automatically.</span></div></div></div>`;
  let search = '';
  const loadThreads = async () => {
    const list = await api('GET', `/api/conversations?lineId=${state.lineId}&q=${encodeURIComponent(search)}`);
    $('#tlist').innerHTML = list.length ? list.map((t) => `
      <div class="thread ${t.unread ? 'unread' : ''} ${t.address_norm === addr ? 'active' : ''}" data-a="${esc(t.address_norm)}">
        <div class="who">${esc(t.contact_name || t.address)}</div><div class="when">${fmtTime(t.msg_time)}</div>
        <div class="snip">${t.direction === 'out' ? 'You: ' : ''}${esc(t.body)}</div>${t.unread ? `<div class="ub">${t.unread}</div>` : '<div></div>'}
      </div>`).join('') : '<div class="empty small">No conversations yet</div>';
    $$('.thread', $('#tlist')).forEach((el) => (el.onclick = () => { location.hash = '#/inbox/' + encodeURIComponent(el.dataset.a); }));
  };
  let st; $('#search').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { search = e.target.value; loadThreads(); }, 250); };
  $('#newMsg').onclick = newMessageModal;
  if (addr) await loadConvo(addr).catch(fail);
  await loadThreads().catch(fail);
  if (addr) refreshStatus();
  watchLine(() => { loadThreads().catch(() => {}); if (addr) loadConvo(addr, true).catch(() => {}); });
}

let lastConvoSig = '';
async function loadConvo(addr, silent) {
  const { contact, messages } = await api('GET', `/api/conversations/${encodeURIComponent(addr)}?lineId=${state.lineId}`);
  const sig = messages.map((m) => m.id + m.status).join();
  if (silent && sig === lastConvoSig) return; lastConvoSig = sig;
  const c = $('#convo'); if (!c) return;
  const keepDraft = $('#reply')?.value || '';
  const title = contact?.name || messages[0]?.address || addr;
  let lastDay = '';
  const body = messages.map((m) => {
    const day = new Date(m.msg_time).toDateString(); let sep = '';
    if (day !== lastDay) { lastDay = day; sep = `<div class="daysep">${new Date(m.msg_time).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</div>`; }
    const dir = m.direction;
    const status = dir === 'out' ? ` · ${m.status}${m.error ? ' (' + esc(m.error) + ')' : ''}${m.status === 'failed' ? ` <a href="#" data-retry="${m.id}">retry</a>` : ''}` : '';
    const src = m.blast_name ? ` · blast “${esc(m.blast_name)}”` : m.source === 'phone' && dir === 'out' ? ' · sent from phone' : '';
    return `${sep}<div class="bubble ${dir} ${esc(m.status)}">${esc(m.body)}</div><div class="meta ${dir}">${new Date(m.msg_time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${src}${status}</div>`;
  }).join('');
  c.innerHTML = `
    <div class="head"><div><b>${esc(title)}</b>${contact?.name ? `<div class="small muted">${esc(contact.phone)}</div>` : ''}</div><span class="small muted">${messages.length} messages</span></div>
    <div class="msgs" id="msgs">${body || '<div class="empty">No messages</div>'}</div>
    <form class="composer" id="rf"><textarea id="reply" placeholder="Type a reply… (Enter to send, Shift+Enter for new line)"></textarea><div><div class="small muted" id="rcount" style="text-align:right"></div><button class="primary">Send</button></div></form>`;
  const msgs = $('#msgs'); msgs.scrollTop = msgs.scrollHeight;
  const ta = $('#reply'); ta.value = keepDraft;
  const upd = () => { const i = smsInfo(ta.value); $('#rcount').textContent = i.len ? `${i.len} chars · ${i.parts} SMS` : ''; }; upd();
  ta.oninput = upd;
  ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#rf').requestSubmit(); } };
  $('#rf').onsubmit = async (e) => {
    e.preventDefault(); if (!ta.value.trim()) return;
    try { await api('POST', '/api/send', { lineId: state.lineId, to: messages.find((m) => m.direction === 'out')?.address || messages[0]?.address || addr, body: ta.value }); ta.value = ''; lastConvoSig = ''; await loadConvo(addr); }
    catch (err) { fail(err); }
  };
  $$('[data-retry]', c).forEach((a) => (a.onclick = async (e) => { e.preventDefault(); try { await api('POST', `/api/messages/${a.dataset.retry}/retry`); lastConvoSig = ''; loadConvo(addr); } catch (err) { fail(err); } }));
  if (!silent) ta.focus();
}
function newMessageModal() {
  modal(`<h2>New message</h2><form id="nm"><label>To (phone number)</label><input name="to" required placeholder="09171234567">
    <label>Message</label><textarea name="body" rows="5" required></textarea><div class="small muted" id="nmc"></div>
    <div class="actions"><button type="button" id="c">Cancel</button><button class="primary">Send</button></div></form>`, (m, close) => {
    $('#c', m).onclick = close;
    $('textarea', m).oninput = (e) => { const i = smsInfo(e.target.value); $('#nmc', m).textContent = `${i.len} chars · ${i.parts} SMS · ${i.enc}`; };
    $('#nm', m).onsubmit = async (e) => {
      e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
      try { const msg = await api('POST', '/api/send', { lineId: state.lineId, ...f }); close(); location.hash = '#/inbox/' + encodeURIComponent(msg.address_norm); }
      catch (err) { fail(err); }
    };
  });
}

// ---------- new blast ----------
async function viewCompose() {
  const v = shell('compose'); if (!state.lineId) return needLine(v);
  const [groups, contacts] = await Promise.all([api('GET', `/api/groups?lineId=${state.lineId}`), api('GET', `/api/contacts?lineId=${state.lineId}`)]);
  const contactFields = new Set(); contacts.forEach((c) => Object.keys(c.attrs || {}).forEach((k) => contactFields.add(k)));
  const file = { rows: null, headers: [], phoneColumn: '', nameColumn: '' };
  v.innerHTML = `
    <h1>New SMS blast</h1>
    <div class="grid2">
      <div>
        <div class="card"><h2>1. Recipients</h2>
          <div class="tabs"><button class="active" data-t="groups">Contact groups</button><button data-t="paste">Paste numbers</button><button data-t="file">Upload CSV / Excel</button></div>
          <div data-p="groups">${groups.length ? `<div class="checklist">${groups.map((g) => `<label class="inline"><input type="checkbox" name="g" value="${g.id}"> ${esc(g.name)} <span class="muted">(${g.members})</span></label><br>`).join('')}</div>` : '<p class="muted">No groups yet. Create them in <a href="#/contacts">Contacts</a>, or use the other tabs.</p>'}</div>
          <div data-p="paste" class="hidden"><textarea id="numbers" rows="7" placeholder="One number per line (or separated by commas)&#10;09171234567&#10;09281234567"></textarea>
            <div class="small muted">If a pasted number is already a contact, its name and fields are used for personalization.</div></div>
          <div data-p="file" class="hidden">
            <input type="file" id="fileIn" accept=".csv,.txt,.xlsx,.xls,.ods">
            <div id="fileMap" class="hidden">
              <div class="row"><div><label>Phone number column</label><select id="phoneCol"></select></div><div><label>Name column (optional)</label><select id="nameCol"></select></div></div>
              <div class="small muted" id="fileInfo" style="margin-top:6px"></div>
              <label class="inline" style="margin-top:8px"><input type="checkbox" id="saveGroup"> Also save these people as contacts in a new group:</label>
              <input id="saveGroupName" placeholder="Group name" class="hidden">
            </div>
          </div>
        </div>
        <div class="card"><h2>3. When</h2>
          <label class="inline"><input type="radio" name="when" value="now" checked> Send now</label>
          <label class="inline"><input type="radio" name="when" value="later"> Schedule</label>
          <input type="datetime-local" id="schedAt" class="hidden" style="margin-top:8px">
          <p class="small muted" id="eta"></p>
        </div>
      </div>
      <div>
        <div class="card"><h2>2. Message</h2>
          <label>Blast name (for reports)</label><input id="bname" placeholder="e.g. November promo">
          <label>Message</label><textarea id="tpl" rows="7" placeholder="Hi {name}, ..."></textarea>
          <div class="small muted" id="count"></div>
          <div class="small muted" style="margin-top:8px">Insert a field (filled in per person). Add a fallback for blanks like {name|there}:</div><div class="chips" id="chips"></div>
        </div>
        <div class="card"><h2>4. Preview &amp; send</h2>
          <div id="prev" class="muted small">Click Preview to check recipients and see personalized messages.</div>
          <div style="display:flex;gap:8px;margin-top:12px"><button id="pv">Preview</button><button class="primary" id="go">Send blast</button></div>
        </div>
      </div>
    </div>`;
  let tab = 'groups';
  $$('.tabs button', v).forEach((b) => (b.onclick = () => { tab = b.dataset.t; $$('.tabs button', v).forEach((x) => x.classList.toggle('active', x === b)); $$('[data-p]', v).forEach((p) => p.classList.toggle('hidden', p.dataset.p !== tab)); renderChips(); }));
  const tpl = $('#tpl');
  const renderChips = () => {
    const fields = new Set(['name', 'phone', ...contactFields]); if (file.rows) file.headers.forEach((h) => h !== file.phoneColumn && fields.add(h));
    $('#chips').innerHTML = [...fields].map((f) => `<button class="chip" data-f="${esc(f)}">{${esc(f)}}</button>`).join('');
    $$('.chip', v).forEach((c) => (c.onclick = () => { const s = tpl.selectionStart; tpl.value = tpl.value.slice(0, s) + `{${c.dataset.f}}` + tpl.value.slice(tpl.selectionEnd); tpl.focus(); tpl.selectionStart = tpl.selectionEnd = s + c.dataset.f.length + 2; upd(); }));
  };
  const upd = () => { const i = smsInfo(tpl.value); $('#count').textContent = `${i.len} characters · ${i.parts} SMS per person · ${i.enc}${i.enc === 'Unicode' ? ' (emoji/special characters make each SMS only 70 chars)' : ''}. Fields like {name} change the length per person.`; };
  tpl.oninput = upd; upd(); renderChips();
  $$('input[name=when]', v).forEach((r) => (r.onchange = () => $('#schedAt').classList.toggle('hidden', r.value !== 'later' || !r.checked)));
  $('#saveGroup').onchange = (e) => $('#saveGroupName').classList.toggle('hidden', !e.target.checked);
  $('#fileIn').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const r = await readSheetFile(f); Object.assign(file, { rows: r.rows, headers: r.headers, phoneColumn: r.phoneGuess, nameColumn: r.nameGuess });
      $('#phoneCol').innerHTML = r.headers.map((h) => `<option ${h === r.phoneGuess ? 'selected' : ''}>${esc(h)}</option>`).join('');
      $('#nameCol').innerHTML = '<option value="">(none)</option>' + r.headers.map((h) => `<option ${h === r.nameGuess ? 'selected' : ''}>${esc(h)}</option>`).join('');
      $('#fileInfo').textContent = `${r.rows.length} rows · columns: ${r.headers.join(', ')}`;
      $('#fileMap').classList.remove('hidden'); $('#saveGroupName').value = f.name.replace(/\.\w+$/, ''); renderChips();
    } catch (err) { fail(err); }
  };
  $('#phoneCol').onchange = (e) => { file.phoneColumn = e.target.value; renderChips(); };
  $('#nameCol').onchange = (e) => { file.nameColumn = e.target.value; };

  const payload = () => {
    const p = { lineId: state.lineId, template: tpl.value, name: $('#bname').value };
    if (tab === 'groups') p.groupIds = $$('input[name=g]:checked', v).map((c) => Number(c.value));
    if (tab === 'paste') p.numbers = $('#numbers').value;
    if (tab === 'file' && file.rows) { Object.assign(p, { rows: file.rows, phoneColumn: file.phoneColumn, nameColumn: file.nameColumn }); if ($('#saveGroup').checked) p.saveToGroupName = $('#saveGroupName').value || 'Imported'; }
    const later = $('input[name=when]:checked', v).value === 'later';
    if (later) { const d = $('#schedAt').value; if (!d) throw new Error('Pick a date and time for the schedule'); p.scheduledAt = new Date(d).getTime(); }
    return p;
  };
  const preview = async () => {
    const p = payload(); const r = await api('POST', '/api/blasts/preview', p);
    const line = curLine(); const mins = Math.ceil((r.count * Math.max(line.delay_sec, 3)) / 60);
    const days = Math.ceil(r.count / line.daily_cap);
    $('#eta').textContent = r.count ? `About ${mins} min to send ${r.count} texts at ${line.delay_sec}s apart${days > 1 ? ` — more than this line's daily cap of ${line.daily_cap}, so it will continue over ${days} days` : ''}.` : '';
    $('#prev').innerHTML = `<b>${r.count}</b> recipient${r.count === 1 ? '' : 's'} (duplicates removed)${r.invalid.length ? `<div style="color:var(--bad)">${r.invalid.length} invalid number(s) skipped: ${esc(r.invalid.slice(0, 10).join(', '))}${r.invalid.length > 10 ? '…' : ''}</div>` : ''}
      ${r.samples.map((s) => `<div class="sample"><div class="small muted">To ${esc(s.phone)}</div>${esc(s.text)}</div>`).join('')}`;
    return r;
  };
  $('#pv').onclick = () => preview().catch(fail);
  $('#go').onclick = async () => {
    try {
      const r = await preview(); if (!r.count) throw new Error('No valid recipients');
      if (!tpl.value.trim()) throw new Error('Message is empty');
      const p = payload();
      if (!confirm(`${p.scheduledAt ? 'Schedule' : 'Send'} this blast to ${r.count} people from ${curLine().phone_number}?`)) return;
      $('#go').disabled = true;
      const res = await api('POST', '/api/blasts', p);
      toast(`Blast created: ${res.total} messages queued`); location.hash = '#/blasts/' + res.id;
    } catch (err) { fail(err); $('#go').disabled = false; }
  };
}

// ---------- blast reports ----------
function progressBar(b) {
  const c = b.counts || {}, t = b.total || 1;
  const seg = (n, color) => (n ? `<span style="width:${(n / t) * 100}%;background:${color}"></span>` : '');
  return `<div class="progress">${seg(c.delivered, 'var(--ok)')}${seg(c.sent, 'var(--info)')}${seg(c.sending, 'var(--warn)')}${seg(c.failed, 'var(--bad)')}</div>`;
}
async function viewBlasts() {
  const v = shell('blasts'); if (!state.lineId) return needLine(v);
  const load = async () => {
    const list = await api('GET', `/api/blasts?lineId=${state.lineId}`);
    v.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><h1>Blast reports</h1><a class="btn primary" href="#/compose">＋ New blast</a></div>
      <div class="card" style="padding:0">${list.length ? `<table><tr><th>Blast</th><th>Created</th><th>Status</th><th style="width:22%">Progress</th><th>Total</th><th>Sent</th><th>Delivered</th><th>Failed</th><th>Replied</th></tr>
      ${list.map((b) => { const c = b.counts; return `<tr class="click" data-id="${b.id}"><td><b>${esc(b.name)}</b><div class="small muted">by ${esc(b.created_by)}</div></td>
        <td>${fmtFull(b.created_at)}${b.scheduled_at ? `<div class="small muted">scheduled ${fmtFull(b.scheduled_at)}</div>` : ''}</td><td>${pill(b.status)}</td><td style="padding-top:14px">${progressBar(b)}</td>
        <td>${b.total}</td><td>${(c.sent || 0) + (c.delivered || 0)}</td><td>${c.delivered || 0}</td><td>${c.failed || 0}</td><td>${b.replied}</td></tr>`; }).join('')}</table>`
      : '<div class="empty" style="padding:40px">No blasts yet.</div>'}</div>`;
    $$('tr.click', v).forEach((tr) => (tr.onclick = () => (location.hash = '#/blasts/' + tr.dataset.id)));
  };
  await load(); watchLine(() => load().catch(() => {}));
}
async function viewBlast(id) {
  const v = shell('blasts'); let filter = '', page = 0;
  const load = async () => {
    const b = await api('GET', `/api/blasts/${id}?status=${encodeURIComponent(filter)}&page=${page}`); const c = b.counts;
    const sent = (c.sent || 0) + (c.delivered || 0);
    const rows = b.recipients;
    const first = b.page * b.pageSize;
    v.innerHTML = `<a href="#/blasts" class="small">← All blasts</a>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px"><h1>${esc(b.name)} ${pill(b.status)}</h1>
        <div style="display:flex;gap:6px">
          ${['scheduled', 'sending'].includes(b.status) ? '<button data-a="pause">Pause</button>' : ''}
          ${b.status === 'paused' ? '<button data-a="resume" class="primary">Resume</button>' : ''}
          ${c.failed ? '<button data-a="retry-failed">Retry failed</button>' : ''}
          ${['scheduled', 'sending', 'paused'].includes(b.status) ? '<button data-a="cancel" class="danger">Cancel</button>' : ''}
          <a class="btn" href="/api/blasts/${b.id}/export.csv">Export CSV</a></div></div>
      <div class="stats">
        <div class="stat"><div class="n">${b.total}</div><div class="l">Recipients</div></div>
        <div class="stat"><div class="n">${(c.queued || 0) + (c.sending || 0)}</div><div class="l">Waiting / sending</div></div>
        <div class="stat"><div class="n" style="color:var(--info)">${sent}</div><div class="l">Sent (${Math.round((sent / b.total) * 100)}%)</div></div>
        <div class="stat"><div class="n" style="color:var(--ok)">${c.delivered || 0}</div><div class="l">Delivered*</div></div>
        <div class="stat"><div class="n" style="color:var(--bad)">${c.failed || 0}</div><div class="l">Failed</div></div>
        <div class="stat"><div class="n">${b.replied}</div><div class="l">Replied (${sent ? Math.round((b.replied / sent) * 100) : 0}%)</div></div>
        ${c.cancelled ? `<div class="stat"><div class="n">${c.cancelled}</div><div class="l">Cancelled</div></div>` : ''}
      </div>
      ${progressBar(b)}
      <div class="card" style="margin-top:16px"><div class="row" style="align-items:flex-start">
        <div><h3>Message template</h3><div class="sample">${esc(b.template)}</div></div>
        <div><h3>Details</h3><div class="small">Created ${fmtFull(b.created_at)} by ${esc(b.created_by)}<br>${b.scheduled_at ? 'Scheduled for ' + fmtFull(b.scheduled_at) + '<br>' : ''}${b.completed_at ? 'Finished ' + fmtFull(b.completed_at) : ''}</div>
        <p class="small muted">*Delivered needs delivery reports from the carrier; some networks don't send them, so "sent" may be the final status.</p></div></div></div>
      <div class="card"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px"><h2 style="margin:0">Recipients</h2>
        <select id="flt" style="width:auto"><option value="">All (${b.total})</option>${['queued', 'sending', 'sent', 'delivered', 'failed', 'cancelled'].filter((s) => c[s]).map((s) => `<option value="${s}" ${filter === s ? 'selected' : ''}>${s} (${c[s]})</option>`).join('')}<option value="replied" ${filter === 'replied' ? 'selected' : ''}>replied (${b.replied})</option></select></div>
        <div class="tablewrap"><table><tr><th>Number</th><th>Name</th><th>Status</th><th>Sent</th><th>Delivered</th><th>Reply</th></tr>
        ${rows.map((r) => `<tr class="click" data-a="${esc(r.address_norm)}"><td>${esc(r.address)}</td><td>${esc(r.contact_name)}</td><td>${pill(r.status)}${r.error ? `<div class="small" style="color:var(--bad)">${esc(r.error)}</div>` : ''}</td>
          <td class="small">${fmtFull(r.sent_at)}</td><td class="small">${fmtFull(r.delivered_at)}</td><td class="small">${r.reply ? esc(r.reply) + `<div class="muted">${fmtFull(r.reply_at)}</div>` : ''}</td></tr>`).join('')}</table>
        ${rows.length ? '' : '<div class="empty" style="padding:24px">No recipients here</div>'}</div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px"><span class="small muted">${rows.length ? `Showing ${first + 1}–${first + rows.length}` : ''}</span>
          <span style="display:flex;gap:6px"><button class="small" id="prevPg" ${b.page > 0 ? '' : 'disabled'}>← Previous</button><button class="small" id="nextPg" ${b.hasMore ? '' : 'disabled'}>Next →</button></span></div></div>`;
    $$('[data-a]', v).forEach((btn) => {
      if (btn.tagName === 'TR') btn.onclick = () => (location.hash = '#/inbox/' + encodeURIComponent(btn.dataset.a));
      else btn.onclick = async () => { if (btn.dataset.a === 'cancel' && !confirm('Cancel all unsent messages in this blast?')) return; try { await api('POST', `/api/blasts/${id}/${btn.dataset.a}`); load(); } catch (e) { fail(e); } };
    });
    $('#flt').onchange = (e) => { filter = e.target.value; page = 0; load(); };
    $('#prevPg').onclick = () => { page = Math.max(0, page - 1); load(); };
    $('#nextPg').onclick = () => { page += 1; load(); };
    return b;
  };
  const b = await load();
  if (b.line_id !== state.lineId && state.me.role === 'admin') { state.lineId = b.line_id; }
  watchLine(() => { if (!document.querySelector('.modal-bg')) load().catch(() => {}); });
}

// ---------- contacts ----------
async function viewContacts() {
  const v = shell('contacts'); if (!state.lineId) return needLine(v);
  let groupId = '', search = '', selected = new Set();
  const load = async () => {
    const [groups, contacts] = await Promise.all([api('GET', `/api/groups?lineId=${state.lineId}`), api('GET', `/api/contacts?lineId=${state.lineId}&groupId=${groupId}&q=${encodeURIComponent(search)}`)]);
    const fields = [...new Set(contacts.flatMap((c) => Object.keys(c.attrs)))].slice(0, 6);
    v.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><h1>Contacts</h1>
      <div style="display:flex;gap:8px"><button id="imp">Import CSV / Excel</button><button class="primary" id="add">＋ Add contact</button></div></div>
      <div style="display:grid;grid-template-columns:220px 1fr;gap:16px">
        <div class="card" style="padding:10px"><h3 style="padding:4px 6px">Groups</h3>
          <div class="thread ${groupId === '' ? 'active' : ''}" data-g=""><div class="who">All contacts</div></div>
          ${groups.map((g) => `<div class="thread ${String(groupId) === String(g.id) ? 'active' : ''}" data-g="${g.id}"><div class="who">${esc(g.name)}</div><div class="when">${g.members}</div></div>`).join('')}
          <button class="small" id="ng" style="margin:10px 6px 0">＋ New group</button>
          ${groupId ? '<button class="small danger" id="dg" style="margin:10px 6px 0">Delete this group</button>' : ''}
        </div>
        <div class="card">
          <div style="display:flex;gap:8px;margin-bottom:10px"><input id="cs" placeholder="Search" value="${esc(search)}">
            <select id="bulk" style="width:auto"><option value="">With selected…</option>${groups.map((g) => `<option value="add:${g.id}">Add to “${esc(g.name)}”</option>`).join('')}${groupId ? '<option value="remove">Remove from this group</option>' : ''}<option value="delete">Delete contacts</option></select></div>
          <div class="tablewrap"><table><tr><th><input type="checkbox" id="all"></th><th>Name</th><th>Phone</th>${fields.map((f) => `<th>${esc(f)}</th>`).join('')}<th>Groups</th><th></th></tr>
          ${contacts.map((c) => `<tr><td><input type="checkbox" class="sel" value="${c.id}" ${selected.has(c.id) ? 'checked' : ''}></td><td>${esc(c.name)}</td><td><a href="#/inbox/${encodeURIComponent(c.phone_norm)}">${esc(c.phone)}</a></td>
            ${fields.map((f) => `<td>${esc(c.attrs[f])}</td>`).join('')}<td class="small muted">${esc(c.group_names)}</td><td><button class="small" data-edit="${c.id}">Edit</button></td></tr>`).join('')}</table>
          ${contacts.length ? '' : '<div class="empty" style="padding:30px">No contacts</div>'}</div>
          <div class="small muted" style="margin-top:6px">${contacts.length} contact(s)</div>
        </div></div>`;
    $$('[data-g]', v).forEach((el) => (el.onclick = () => { groupId = el.dataset.g; selected.clear(); load(); }));
    let st; $('#cs').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { search = e.target.value; load().then(() => { const i = $('#cs'); i.focus(); i.selectionStart = i.value.length; }); }, 300); };
    $('#all').onchange = (e) => { $$('.sel', v).forEach((c) => { c.checked = e.target.checked; e.target.checked ? selected.add(Number(c.value)) : selected.delete(Number(c.value)); }); };
    $$('.sel', v).forEach((c) => (c.onchange = () => (c.checked ? selected.add(Number(c.value)) : selected.delete(Number(c.value)))));
    $('#bulk').onchange = async (e) => {
      const a = e.target.value; e.target.value = ''; if (!a || !selected.size) return toast('Select contacts first');
      try {
        const ids = [...selected];
        if (a.startsWith('add:')) await api('POST', `/api/groups/${a.slice(4)}/members`, { add: ids });
        else if (a === 'remove') await api('POST', `/api/groups/${groupId}/members`, { remove: ids });
        else if (a === 'delete') { if (!confirm(`Delete ${ids.length} contact(s)?`)) return; for (const id of ids) await api('DELETE', `/api/contacts/${id}`); }
        selected.clear(); load();
      } catch (err) { fail(err); }
    };
    $('#ng').onclick = async () => { const name = prompt('New group name'); if (name) { await api('POST', '/api/groups', { lineId: state.lineId, name }).catch(fail); load(); } };
    if ($('#dg')) $('#dg').onclick = async () => { if (confirm('Delete this group? (Contacts are kept.)')) { await api('DELETE', `/api/groups/${groupId}`).catch(fail); groupId = ''; load(); } };
    $('#add').onclick = () => contactModal(null, groups, load);
    $$('[data-edit]', v).forEach((b) => (b.onclick = () => contactModal(contacts.find((c) => c.id === Number(b.dataset.edit)), groups, load)));
    $('#imp').onclick = () => importModal(groups, load);
  };
  await load();
}
function contactModal(c, groups, done) {
  const attrs = c ? Object.entries(c.attrs).map(([k, val]) => `${k}=${val}`).join('\n') : '';
  modal(`<h2>${c ? 'Edit' : 'Add'} contact</h2><form id="cf">
    <label>Phone number</label><input name="phone" required value="${esc(c?.phone)}" ${c ? 'disabled' : ''}>
    <label>Name</label><input name="name" value="${esc(c?.name)}">
    <label>Extra fields for personalization (one per line, field=value)</label><textarea name="attrs" rows="4" placeholder="company=ACME&#10;balance=1,200">${esc(attrs)}</textarea>
    ${c ? '' : `<label>Add to group</label><select name="groupId"><option value="">(none)</option>${groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select>`}
    <div class="actions">${c ? '<button type="button" class="danger" id="del" style="margin-right:auto">Delete</button>' : ''}<button type="button" id="cc">Cancel</button><button class="primary">Save</button></div></form>`, (m, close) => {
    $('#cc', m).onclick = close;
    if (c) $('#del', m).onclick = async () => { if (confirm('Delete this contact?')) { await api('DELETE', `/api/contacts/${c.id}`).catch(fail); close(); done(); } };
    $('#cf', m).onsubmit = async (e) => {
      e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
      const a = {}; (f.attrs || '').split('\n').forEach((l) => { const i = l.indexOf('='); if (i > 0) a[l.slice(0, i).trim()] = l.slice(i + 1).trim(); });
      try {
        if (c) await api('PUT', `/api/contacts/${c.id}`, { name: f.name, attrs: a });
        else await api('POST', '/api/contacts', { lineId: state.lineId, phone: f.phone, name: f.name, attrs: a, groupId: f.groupId ? Number(f.groupId) : null });
        close(); done();
      } catch (err) { fail(err); }
    };
  });
}
function importModal(groups, done) {
  let parsed = null;
  modal(`<h2>Import contacts</h2><p class="small muted">CSV or Excel with a header row. Every extra column becomes a field you can use in messages, like {company}.</p>
    <input type="file" id="fi" accept=".csv,.txt,.xlsx,.xls,.ods"><div id="map" class="hidden">
    <div class="row"><div><label>Phone column</label><select id="pc"></select></div><div><label>Name column</label><select id="nc"></select></div></div>
    <label>Put into group</label><select id="gsel"><option value="new">New group…</option><option value="">(no group)</option>${groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select>
    <input id="gname" placeholder="New group name" style="margin-top:6px"><p class="small muted" id="info"></p></div>
    <div class="actions"><button type="button" id="cc">Cancel</button><button class="primary" id="ok" disabled>Import</button></div>`, (m, close) => {
    $('#cc', m).onclick = close;
    $('#gsel', m).onchange = (e) => $('#gname', m).classList.toggle('hidden', e.target.value !== 'new');
    $('#fi', m).onchange = async (e) => {
      try {
        parsed = await readSheetFile(e.target.files[0]);
        $('#pc', m).innerHTML = parsed.headers.map((h) => `<option ${h === parsed.phoneGuess ? 'selected' : ''}>${esc(h)}</option>`).join('');
        $('#nc', m).innerHTML = '<option value="">(none)</option>' + parsed.headers.map((h) => `<option ${h === parsed.nameGuess ? 'selected' : ''}>${esc(h)}</option>`).join('');
        $('#gname', m).value = e.target.files[0].name.replace(/\.\w+$/, '');
        $('#info', m).textContent = `${parsed.rows.length} rows found.`; $('#map', m).classList.remove('hidden'); $('#ok', m).disabled = false;
      } catch (err) { fail(err); }
    };
    $('#ok', m).onclick = async () => {
      const gs = $('#gsel', m).value;
      try {
        const r = await api('POST', '/api/contacts/import', { lineId: state.lineId, rows: parsed.rows, phoneColumn: $('#pc', m).value, nameColumn: $('#nc', m).value, groupId: gs && gs !== 'new' ? Number(gs) : null, newGroupName: gs === 'new' ? $('#gname', m).value || 'Imported' : null });
        toast(`${r.added} added, ${r.updated} updated${r.invalid.length ? `, ${r.invalid.length} invalid skipped` : ''}`); close(); done();
      } catch (err) { fail(err); }
    };
  });
}

// ---------- admin: phones & logins ----------
async function viewAdmin() {
  const v = shell('admin');
  const load = async () => {
    const [devices, lines, settings] = await Promise.all([api('GET', '/api/devices'), api('GET', '/api/lines'), api('GET', '/api/settings')]);
    v.innerHTML = `<h1>Phones &amp; logins</h1>
      <div class="card"><h2>How it works</h2><ol class="small" style="line-height:1.7;margin:0;padding-left:18px">
        <li><b>Add a phone</b> below → copy its pairing token.</li>
        <li>On the Android phone, open the <b>SMS Blast Gateway</b> app, enter your website's public URL (the tunnel URL) and the token, then tap <b>Start</b>. Its SIM cards show up here.</li>
        <li><b>Create a login</b> for each SIM: phone number + password, then pick the phone and SIM. That number logs in to see only its own messages.</li></ol></div>
      <div class="card"><div style="display:flex;justify-content:space-between;align-items:center"><h2>Android phones</h2><button class="primary" id="addDev">＋ Add phone</button></div>
        ${devices.length ? `<table><tr><th>Phone</th><th>Status</th><th>SIM cards reported</th><th>Synced messages</th><th>Pairing token</th><th></th></tr>
        ${devices.map((d) => `<tr><td><b>${esc(d.name)}</b><div class="small muted">${esc(d.model || '')} ${d.app_version ? 'app v' + esc(d.app_version) : ''}</div></td>
          <td><span class="dot ${d.online ? 'on' : 'off'}"></span>${d.online ? 'online' : d.last_seen ? 'last seen ' + fmtFull(d.last_seen) : 'never connected'}</td>
          <td class="small">${d.sims.map((s) => `SIM ${s.slot != null ? s.slot + 1 : '?'}: ${esc(s.carrier || '')} ${esc(s.number || '')} <span class="muted">(id ${s.sub_id})</span>`).join('<br>') || '<span class="muted">none yet</span>'}</td>
          <td>${d.messages}</td><td><button class="small" data-tok="${esc(d.token)}">Show</button></td>
          <td style="white-space:nowrap"><button class="small" data-rs="${d.id}" title="Ask the phone to upload its whole SMS history again">Full resync</button> <button class="small danger" data-del="${d.id}">Remove</button></td></tr>`).join('')}</table>`
        : '<p class="muted">No phones yet.</p>'}</div>
      <div class="card"><div style="display:flex;justify-content:space-between;align-items:center"><h2>Phone-number logins (lines)</h2><button class="primary" id="addLine">＋ Create login</button></div>
        ${lines.length ? `<table><tr><th>Phone number (username)</th><th>Label</th><th>Phone / SIM</th><th>Delay</th><th>Daily cap</th><th>Sent today</th><th>Status</th><th></th></tr>
        ${lines.map((l) => { const d = devices.find((x) => x.id === l.device_id); const s = d?.sims.find((x) => x.sub_id === l.sub_id);
          return `<tr><td><b>${esc(l.phone_number)}</b></td><td>${esc(l.label)}</td><td>${d ? esc(d.name) + (s ? ` · SIM ${s.slot + 1}` : l.sub_id != null ? ` · sub ${l.sub_id}` : '') : '<span style="color:var(--bad)">not assigned</span>'}</td>
          <td>${l.delay_sec}s</td><td>${l.daily_cap}</td><td>${l.sent_today}</td><td>${l.paused ? pill('paused') : pill('active').replace('active"', 'delivered"')}</td>
          <td><button class="small" data-el="${l.id}">Edit</button></td></tr>`; }).join('')}</table>` : '<p class="muted">No logins yet.</p>'}</div>
      <div class="card"><h2>Settings</h2><form id="sf" class="row"><div><label>Default country code (used to match 0917… with +63917…)</label><input name="country_code" value="${esc(settings.country_code)}" placeholder="e.g. 63 for Philippines"></div><div style="flex:0"><button class="primary">Save</button></div></form></div>`;
    $('#sf').onsubmit = async (e) => { e.preventDefault(); await api('PUT', '/api/settings', Object.fromEntries(new FormData(e.target))).catch(fail); toast('Saved'); };
    $('#addDev').onclick = async () => { const name = prompt('Name for this phone (e.g. "Samsung A15 - office")'); if (!name) return; try { const d = await api('POST', '/api/devices', { name }); showToken(d.token); load(); } catch (e) { fail(e); } };
    $$('[data-tok]', v).forEach((b) => (b.onclick = () => showToken(b.dataset.tok)));
    $$('[data-rs]', v).forEach((b) => (b.onclick = async () => { await api('POST', `/api/devices/${b.dataset.rs}/resync`).catch(fail); toast('The phone will re-upload its history on its next check-in'); }));
    $$('[data-del]', v).forEach((b) => (b.onclick = async () => { if (confirm('Remove this phone? Its token stops working. Messages already synced are kept.')) { await api('DELETE', `/api/devices/${b.dataset.del}`).catch(fail); load(); } }));
    $('#addLine').onclick = () => lineModal(null, devices, load);
    $$('[data-el]', v).forEach((b) => (b.onclick = () => lineModal(lines.find((l) => l.id === Number(b.dataset.el)), devices, load)));
  };
  await load();
}
function showToken(tok) {
  modal(`<h2>Pair the Android phone</h2><p>In the <b>SMS Blast Gateway</b> app on the phone, enter:</p>
    <label>Server URL</label><code class="token">your public tunnel URL, e.g. https://sms.example.com</code>
    <label>Device token</label><code class="token" id="tk">${esc(tok)}</code>
    <p class="small muted">Keep this token private: anyone with it can send texts through this phone.</p>
    <div class="actions"><button id="cp">Copy token</button><button class="primary" id="ok">Done</button></div>`, (m, close) => {
    $('#ok', m).onclick = close; $('#cp', m).onclick = () => { navigator.clipboard?.writeText(tok); toast('Copied'); };
  });
}
async function lineModal(l, devices, done) {
  const simOpts = (devId) => { const d = devices.find((x) => x.id === Number(devId)); return d ? d.sims.map((s) => `<option value="${s.sub_id}" ${l?.sub_id === s.sub_id ? 'selected' : ''}>SIM ${s.slot != null ? s.slot + 1 : '?'} · ${esc(s.carrier || '')} ${esc(s.number || '')}</option>`).join('') || '<option value="">(phone has not reported SIMs yet — open the app)</option>' : '<option value="">—</option>'; };
  modal(`<h2>${l ? 'Edit login ' + esc(l.phone_number) : 'Create phone-number login'}</h2><form id="lf">
    ${l ? '' : '<label>Phone number of the SIM (this is the username)</label><input name="phone_number" required placeholder="09171234567">'}
    <label>Label (optional)</label><input name="label" value="${esc(l?.label)}" placeholder="e.g. Sales line">
    <label>${l ? 'New password (leave blank to keep)' : 'Password (6+ characters)'}</label><input name="password" type="password" ${l ? '' : 'required minlength="6"'} autocomplete="new-password">
    <div class="row"><div><label>Android phone</label><select name="device_id" id="dsel"><option value="">(none yet)</option>${devices.map((d) => `<option value="${d.id}" ${l?.device_id === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select></div>
      <div><label>SIM card</label><select name="sub_id" id="ssel">${simOpts(l?.device_id)}</select></div></div>
    <div class="row"><div><label>Seconds between blast texts</label><input name="delay_sec" type="number" min="0" value="${l?.delay_sec ?? 8}"></div>
      <div><label>Max texts per day</label><input name="daily_cap" type="number" min="1" value="${l?.daily_cap ?? 200}"></div></div>
    <p class="small muted">Slower sending and a daily cap lower the risk of the carrier flagging the SIM as spam.</p>
    ${l ? `<label class="inline"><input type="checkbox" name="paused" ${l.paused ? 'checked' : ''}> Pause all sending on this line</label>` : ''}
    <div class="actions">${l ? '<button type="button" class="danger" id="del" style="margin-right:auto">Delete login</button>' : ''}<button type="button" id="cc">Cancel</button><button class="primary">Save</button></div></form>`, (m, close) => {
    $('#cc', m).onclick = close;
    $('#dsel', m).onchange = (e) => ($('#ssel', m).innerHTML = simOpts(e.target.value));
    if (l) $('#del', m).onclick = async () => { if (confirm('Delete this login, its contacts, blasts and message history on the website? (Nothing is deleted on the phone.)')) { await api('DELETE', `/api/lines/${l.id}`).catch(fail); close(); await loadMe(); done(); } };
    $('#lf', m).onsubmit = async (e) => {
      e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
      const body = { label: f.label, device_id: f.device_id ? Number(f.device_id) : null, sub_id: f.sub_id !== '' && f.sub_id != null ? Number(f.sub_id) : null, delay_sec: Number(f.delay_sec), daily_cap: Number(f.daily_cap) };
      if (f.password) body.password = f.password;
      try {
        if (l) await api('PUT', `/api/lines/${l.id}`, { ...body, paused: !!f.paused });
        else await api('POST', '/api/lines', { ...body, phone_number: f.phone_number });
        close(); await loadMe(); done();
      } catch (err) { fail(err); }
    };
  });
}

// ---------- router ----------
function go(h) { if (location.hash === h) route(); else location.hash = h; }
async function route() {
  clearTimers(); document.querySelectorAll('.modal-bg').forEach((m) => m.remove());
  const [, page, arg] = (location.hash || '#/inbox').split('/');
  try {
    if (page === 'login') return await viewLogin();
    if (!state.me) await loadMe();
    if (page === 'compose') return await viewCompose();
    if (page === 'blasts') return arg ? await viewBlast(arg) : await viewBlasts();
    if (page === 'contacts') return await viewContacts();
    if (page === 'admin' && state.me.role === 'admin') return await viewAdmin();
    return await viewInbox(arg ? decodeURIComponent(arg) : null);
  } catch (e) {
    if (!state.me) return viewLogin();
    fail(e);
  }
}
window.addEventListener('hashchange', route);
route();
