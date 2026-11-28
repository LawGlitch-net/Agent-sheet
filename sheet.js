/* AgentSheet — local-first, DOM-first spreadsheet. No canvas, every cell is a labelled <td>.
   Agent surfaces: DOM attrs · #/json mode · window.sheet API · postMessage bridge · real keyboard/click handling. */
(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const BIG = 200; // chars shown in-cell; full value always lives in data-raw / data-value
let db, S, all = [], sel = { r: 0, c: 0 }, editing = false, undoStack = [], saveT;

/* ---------- storage (IndexedDB) ---------- */
const open = () => new Promise((ok, no) => { const q = indexedDB.open('agentsheet', 1);
  q.onupgradeneeded = () => q.result.createObjectStore('sheets', { keyPath: 'id' });
  q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
const tx = (mode, f) => new Promise((ok, no) => { const t = db.transaction('sheets', mode), r = f(t.objectStore('sheets'));
  t.oncomplete = () => ok(r.result); t.onerror = () => no(t.error); });
const save = () => { clearTimeout(saveT); saveT = setTimeout(() => { S.t = Date.now(); tx('readwrite', s => s.put(S)); }, 150); };
const mk = (name = 'Sheet ' + (all.length + 1), cols = 6, rows = 20) => ({ id: crypto.randomUUID(), name, t: Date.now(),
  h: Array.from({ length: cols }, (_, i) => L(i)), d: Array.from({ length: rows }, () => Array(cols).fill('')) });

/* ---------- refs & formulas ---------- */
function L(i) { let s = ''; for (i++; i; i = ((i - 1) / 26) | 0) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; }
const ref = a => { const m = /^([A-Z]+)(\d+)$/i.exec(a); if (!m) throw Error('Bad ref: ' + a);
  return { c: [...m[1].toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1, r: +m[2] - 1 }; };
const num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
const F = { SUM: (...a) => a.flat(9).reduce((x, y) => x + y, 0), AVG: (...a) => F.SUM(...a) / (a.flat(9).length || 1),
  MIN: (...a) => Math.min(...a.flat(9)), MAX: (...a) => Math.max(...a.flat(9)), COUNT: (...a) => a.flat(9).length };
function val(r, c, seen = new Set()) {
  const raw = S.d[r]?.[c] ?? ''; if (raw[0] !== '=') return raw;
  const k = r + ',' + c; if (seen.has(k)) return '#CYCLE'; const p = new Set(seen).add(k);
  try {
    let e = raw.slice(1).replace(/\b([A-Z]+\d+):([A-Z]+\d+)\b/gi, (_, a, b) => { a = ref(a); b = ref(b); const o = [];
      for (let y = Math.min(a.r, b.r); y <= Math.max(a.r, b.r); y++) for (let x = Math.min(a.c, b.c); x <= Math.max(a.c, b.c); x++) o.push(num(val(y, x, p)));
      return '[' + o + ']'; })
      .replace(/\b([A-Z]+\d+)\b/gi, a => { a = ref(a); return num(val(a.r, a.c, p)); });
    if (!/^[\d\s+\-*/().,[\]eE]*$/.test(e.replace(/\b(SUM|AVG|MIN|MAX|COUNT)\b/gi, ''))) return '#ERR';
    const out = new Function('F', 'const {SUM,AVG,MIN,MAX,COUNT}=F;return ' + e.replace(/\b(sum|avg|min|max|count)\b/g, m => m.toUpperCase()))(F);
    return Number.isFinite(out) ? String(+out.toFixed(10)) : '#ERR';
  } catch { return '#ERR'; }
}
const typeOf = (raw, v) => raw[0] === '=' ? 'formula' : raw === '' ? 'empty' : /^-?\d+(\.\d+)?$/.test(raw.trim()) ? 'number' : /^\d{4}-\d\d-\d\d/.test(raw) ? 'date' : 'text';

/* ---------- mutate / undo ---------- */
const snap = () => JSON.stringify([S.h, S.d]);
function mut(fn) { undoStack.push(snap()); if (undoStack.length > 60) undoStack.shift(); fn(); save(); render(); announce(); }
const undo = () => { const s = undoStack.pop(); if (!s) return false; [S.h, S.d] = JSON.parse(s); save(); render(); announce(); return true; };
const fit = (r, c) => { while (S.d.length <= r) S.d.push(Array(S.h.length).fill(''));
  while (S.h.length <= c) { S.h.push(L(S.h.length)); S.d.forEach(row => row.push('')); } };
function setCell(r, c, v) { mut(() => { fit(r, c); S.d[r][c] = String(v ?? ''); }); }

/* ---------- extraction (shared by DOM, /json, API) ---------- */
function extract(full = true, s = S) {
  const cur = S; S = s; const rows = s.d.map((row, r) => Object.fromEntries(s.h.map((h, c) => [h, val(r, c)])));
  const out = { sheet: s.name, id: s.id, headers: s.h.slice(), rowCount: s.d.length, colCount: s.h.length, records: rows };
  if (full) out.cells = s.d.flatMap((row, r) => row.map((raw, c) => raw === '' ? null : { ref: L(c) + (r + 1), row: r + 1, col: L(c),
    colLabel: s.h[c], rowLabel: val(r, 0), raw, value: val(r, c), type: typeOf(raw), truncated: raw.length > BIG })).filter(Boolean);
  S = cur; return out;
}
const toRows = () => [S.h, ...S.d.map((_, r) => S.h.map((_, c) => val(r, c)))];
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function serialize(fmt, s = S) {
  const cur = S; S = s; let o; const R = toRows();
  const sep = fmt === 'tsv' ? '\t' : ',', q = v => fmt === 'tsv' ? v.replace(/[\t\n]/g, ' ') : /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  if (fmt === 'csv' || fmt === 'tsv') o = R.map(r => r.map(q).join(sep)).join('\n');
  else if (fmt === 'json') o = JSON.stringify(extract(false), null, 2);
  else if (fmt === 'json-full') o = JSON.stringify(extract(true), null, 2);
  else if (fmt === 'md') o = R.map((r, i) => '| ' + r.map(v => v.replace(/\|/g, '\\|')).join(' | ') + ' |' + (i ? '' : '\n|' + r.map(() => ' --- |').join(''))).join('\n');
  else if (fmt === 'html') o = '<table>\n<thead><tr>' + s.h.map(h => `<th>${esc(h)}</th>`).join('') + '</tr></thead>\n<tbody>\n' +
    R.slice(1).map(r => '<tr>' + r.map(v => `<td>${esc(v)}</td>`).join('') + '</tr>').join('\n') + '\n</tbody></table>';
  else throw Error('Unknown format: ' + fmt);
  S = cur; return o;
}
function parseCSV(t, d = ',') { const rows = []; let r = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) { const ch = t[i];
    if (q) { if (ch === '"') t[i + 1] === '"' ? (f += '"', i++) : q = false; else f += ch; }
    else if (ch === '"') q = true; else if (ch === d) { r.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; r.push(f); rows.push(r); r = []; f = ''; }
    else f += ch; }
  if (f || r.length) { r.push(f); rows.push(r); } return rows; }
function load(rows, name) { const w = Math.max(1, ...rows.map(r => r.length)); const s = mk(name || 'Import ' + (all.length + 1), w, 0);
  s.h = Array.from({ length: w }, (_, i) => rows[0]?.[i] || L(i)); s.d = rows.slice(1).map(r => Array.from({ length: w }, (_, i) => r[i] ?? ''));
  all.push(s); useSheet(s); }
function importText(text, name) { text = text.trim();
  if (text[0] === '{' || text[0] === '[') { const j = JSON.parse(text), recs = Array.isArray(j) ? j : j.records;
    const h = j.headers || [...new Set(recs.flatMap(Object.keys))]; return load([h, ...recs.map(r => h.map(k => String(r[k] ?? '')))], j.sheet || name); }
  load(parseCSV(text, text.split('\n')[0].includes('\t') ? '\t' : ','), name); }

/* ---------- render (semantic DOM) ---------- */
const g = $('#grid');
function render() {
  const rl = r => (val(r, 0) || '').slice(0, 60);
  g.dataset.sheet = S.name; g.dataset.rows = S.d.length; g.dataset.cols = S.h.length;
  g.innerHTML = '<thead><tr><th scope="col" aria-label="corner"></th>' + S.h.map((h, c) =>
    `<th scope="col" id="col-${L(c)}" data-col="${L(c)}" data-col-index="${c}" data-label="${esc(h)}" aria-label="Column ${L(c)}: ${esc(h)}" contenteditable="plaintext-only" spellcheck="false">${esc(h)}</th>`).join('') + '</tr></thead><tbody>' +
    S.d.map((row, r) => `<tr data-row="${r + 1}" data-row-label="${esc(rl(r))}"><th scope="row" id="row-${r + 1}" aria-label="Row ${r + 1}: ${esc(rl(r))}">${r + 1}</th>` +
      S.h.map((h, c) => { const raw = row[c] ?? '', v = val(r, c), t = typeOf(raw), big = v.length > BIG, a = L(c) + (r + 1);
        return `<td id="cell-${a}" role="gridcell" tabindex="-1" data-ref="${a}" data-row="${r + 1}" data-col="${L(c)}" data-col-label="${esc(h)}" data-row-label="${esc(rl(r))}"` +
          ` data-type="${t}" data-raw="${esc(raw)}" data-value="${esc(v)}"${big ? ' data-truncated="true"' : ''}${v[0] === '#' && t === 'formula' ? ' data-error="true"' : ''}` +
          ` aria-label="${esc(h)} / row ${r + 1}: ${esc(v.slice(0, 80))}">${esc(big ? v.slice(0, BIG) : v)}</td>`; }).join('') + '</tr>').join('') + '</tbody>';
  $('#sheet-json').textContent = JSON.stringify(extract(true));
  renderTabs(); mark();
}
function renderTabs() { $('#tabs').innerHTML = all.map(s => `<button role="tab" data-sheet="${esc(s.name)}" data-id="${s.id}" aria-selected="${s === S}">${esc(s.name)}</button>`).join(''); }
const cellEl = (r, c) => $(`#cell-${L(c)}${r + 1}`);
function mark(focus) { g.querySelectorAll('td.sel').forEach(x => { x.classList.remove('sel'); x.removeAttribute('aria-selected'); });
  const td = cellEl(sel.r, sel.c); if (!td) return; td.classList.add('sel'); td.setAttribute('aria-selected', 'true');
  $('#ref').textContent = td.dataset.ref; $('#fx').value = td.dataset.raw; if (focus) td.focus({ preventScroll: false }); td.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
function announce(detail = {}) { $('#status').textContent = `${S.name} · ${S.d.length} rows × ${S.h.length} cols · selected ${L(sel.c)}${sel.r + 1} · saved locally (IndexedDB)`;
  const ev = { sheet: S.name, ...detail }; document.dispatchEvent(new CustomEvent('sheet:change', { detail: ev }));
  parent !== window && parent.postMessage({ source: 'sheet', event: 'change', detail: ev }, '*'); }
function pick(r, c, focus = true) { sel = { r: Math.max(0, Math.min(S.d.length - 1, r)), c: Math.max(0, Math.min(S.h.length - 1, c)) }; mark(focus); announce(); }
function useSheet(s) { S = s; undoStack = []; sel = { r: 0, c: 0 }; localStorage.setItem('agentsheet:last', s.id); save(); render(); announce(); }

/* ---------- editing ---------- */
function edit(seed) { const td = cellEl(sel.r, sel.c); editing = true; td.contentEditable = 'plaintext-only';
  td.textContent = seed ?? td.dataset.raw; td.focus(); const r = document.createRange(); r.selectNodeContents(td); r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
function commit(dr = 0, dc = 0) { if (!editing) return; const td = cellEl(sel.r, sel.c); editing = false; const v = td.textContent;
  td.contentEditable = 'false'; if (v !== td.dataset.raw) setCell(sel.r, sel.c, v); else render(); pick(sel.r + dr, sel.c + dc); }
function cancel() { if (!editing) return; editing = false; render(); pick(sel.r, sel.c); }

g.addEventListener('click', e => { const td = e.target.closest('td'); if (td) { if (editing && td !== cellEl(sel.r, sel.c)) commit(); pick(td.dataset.row - 1, td.parentNode.cells.length && [...td.parentNode.children].indexOf(td) - 1); } });
g.addEventListener('dblclick', e => { if (e.target.closest('td')) edit(); });
g.addEventListener('focusout', e => { const t = e.target;
  if (t.matches('th[data-col]')) { const i = +t.dataset.colIndex, v = t.textContent.trim() || L(i); if (v !== S.h[i]) mut(() => S.h[i] = v); }
  else if (editing && t.matches('td')) setTimeout(() => editing && !document.activeElement?.isSameNode(t) && commit(), 0); });
g.addEventListener('keydown', e => { const t = e.target; if (t.matches('th')) { if (e.key === 'Enter') { e.preventDefault(); t.blur(); } return; }
  if (!t.matches('td')) return; const M = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  if (editing) { if (e.key === 'Enter') { e.preventDefault(); commit(1, 0); } else if (e.key === 'Tab') { e.preventDefault(); commit(0, e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') cancel(); return; }
  if (M[e.key]) { e.preventDefault(); pick(sel.r + M[e.key][0], sel.c + M[e.key][1]); }
  else if (e.key === 'Tab') { e.preventDefault(); pick(sel.r, sel.c + (e.shiftKey ? -1 : 1)); }
  else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); edit(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); setCell(sel.r, sel.c, ''); pick(sel.r, sel.c); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); edit(e.key); } });
$('#fx').addEventListener('keydown', e => { if (e.key === 'Enter') { setCell(sel.r, sel.c, e.target.value); pick(sel.r + 1, sel.c); } else if (e.key === 'Escape') mark(true); });

/* ---------- operations ---------- */
const down = (name, text, type = 'text/plain') => { const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e3); };
const ext = { csv: 'csv', tsv: 'tsv', json: 'json', 'json-full': 'json', md: 'md', html: 'html' };
const ops = {
  'add-row': () => mut(() => S.d.splice(sel.r + 1, 0, Array(S.h.length).fill(''))),
  'add-col': () => mut(() => { S.h.splice(sel.c + 1, 0, 'Column ' + (S.h.length + 1)); S.d.forEach(r => r.splice(sel.c + 1, 0, '')); }),
  'del-row': () => S.d.length > 1 && mut(() => S.d.splice(sel.r, 1)),
  'del-col': () => S.h.length > 1 && mut(() => { S.h.splice(sel.c, 1); S.d.forEach(r => r.splice(sel.c, 1)); }),
  undo, import: () => $('#file').click(),
  export: () => { const f = $('#fmt').value; down(`${S.name}.${ext[f]}`, serialize(f)); },
  copy: () => navigator.clipboard.writeText(serialize($('#fmt').value)),
  'new-sheet': () => { const n = mk(); all.push(n); useSheet(n); },
};
$('#bar').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.action) { ops[b.dataset.action](); if (!b.dataset.action.startsWith('export') && b.dataset.action !== 'import') pick(sel.r, sel.c, false); }
  else if (b.dataset.id) useSheet(all.find(s => s.id === b.dataset.id)); });
$('#tabs').addEventListener('dblclick', e => { const b = e.target.closest('button'); const s = b && all.find(x => x.id === b.dataset.id);
  const n = s && prompt('Rename sheet (empty = delete)', s.name); if (n === null || !s) return;
  if (n.trim()) { s.name = n.trim(); save(); render(); } else if (all.length > 1) { tx('readwrite', st => st.delete(s.id)); all = all.filter(x => x !== s); useSheet(all[0]); } });
$('#file').addEventListener('change', async e => { const f = e.target.files[0]; if (f) importText(await f.text(), f.name.replace(/\.\w+$/, '')); e.target.value = ''; });

/* ---------- agent API ---------- */
const rng = a => { const [p, q] = a.split(':'), s = ref(p), t = ref(q || p); return { s, t }; };
const api = {
  help: () => Object.keys(api),
  sheets: () => all.map(s => ({ id: s.id, name: s.name, rows: s.d.length, cols: s.h.length, active: s === S })),
  use: n => { const s = all.find(x => x.name === n || x.id === n); if (!s) throw Error('No sheet ' + n); useSheet(s); return true; },
  newSheet: (name, rows) => { const n = mk(name); all.push(n); useSheet(n); if (rows) { S.h = rows[0].map(String); S.d = rows.slice(1).map(r => r.map(String)); save(); render(); } return n.id; },
  get: a => { const p = ref(a); return { ref: a.toUpperCase(), raw: S.d[p.r]?.[p.c] ?? '', value: val(p.r, p.c) }; },
  set: (a, v) => { const p = ref(a); setCell(p.r, p.c, v); return true; },
  getRange: a => { const { s, t } = rng(a); const o = []; for (let r = s.r; r <= t.r; r++) { const row = []; for (let c = s.c; c <= t.c; c++) row.push(val(r, c)); o.push(row); } return o; },
  setRange: (a, rows) => { const p = ref(a); mut(() => rows.forEach((row, i) => row.forEach((v, j) => { fit(p.r + i, p.c + j); S.d[p.r + i][p.c + j] = String(v); }))); return true; },
  addRow: (arr = [], at) => { mut(() => { const row = Array.from({ length: S.h.length }, (_, i) => String(arr[i] ?? '')); at == null ? S.d.push(row) : S.d.splice(at - 1, 0, row); }); return S.d.length; },
  addCol: (name, arr = []) => { mut(() => { S.h.push(name || L(S.h.length)); S.d.forEach((r, i) => r.push(String(arr[i] ?? ''))); }); return L(S.h.length - 1); },
  delRow: n => { mut(() => S.d.splice(n - 1, 1)); return true; },
  delCol: l => { const i = typeof l === 'number' ? l : ref(l + '1').c; mut(() => { S.h.splice(i, 1); S.d.forEach(r => r.splice(i, 1)); }); return true; },
  setHeader: (l, name) => { const i = typeof l === 'number' ? l : ref(l + '1').c; mut(() => S.h[i] = name); return true; },
  find: (q, exact = false) => extract(true).cells.filter(c => exact ? c.value === q : (c.value + ' ' + c.rowLabel + ' ' + c.colLabel).toLowerCase().includes(String(q).toLowerCase())),
  select: a => { const p = ref(a); pick(p.r, p.c); return true; },
  extract: (full = true) => extract(full),
  extractAll: () => all.map(s => extract(true, s)),
  export: (fmt = 'json') => serialize(fmt),
  importText: (t, n) => (importText(t, n), true),
  clear: () => { mut(() => S.d = S.d.map(r => r.map(() => ''))); return true; },
  undo,
};
window.sheet = api;
addEventListener('message', async e => { const m = e.data; if (m?.source !== 'sheet-agent') return;
  let res; try { res = { ok: true, result: await api[m.method](...(m.args || [])) }; } catch (x) { res = { ok: false, error: String(x.message || x) }; }
  (e.source || parent).postMessage({ source: 'sheet', id: m.id, ...res }, '*'); });

/* ---------- /json mode: #/json  #/json/full  #/json/all  #/csv  #/md  #/html  #/<fmt>/<sheet name> ---------- */
function rawMode() {
  const [fmt, arg] = decodeURIComponent(location.hash.slice(2)).split('/'); if (!fmt) return false;
  const f = fmt === 'json' && arg === 'full' ? 'json-full' : fmt; let text;
  if (fmt === 'json' && arg === 'all') text = JSON.stringify(all.map(s => extract(true, s)), null, 2);
  else { const s = all.find(x => x.name === arg) || S; try { text = serialize(f, s); } catch (x) { text = JSON.stringify({ error: x.message, formats: Object.keys(ext), usage: '#/json | #/json/full | #/json/all | #/csv | #/tsv | #/md | #/html | #/<fmt>/<sheet name>' }); } }
  document.title = 'AgentSheet ' + f; document.body.replaceChildren(Object.assign(document.createElement('pre'), { id: 'raw', textContent: text }));
  document.body.dataset.mode = f; return true;
}

/* ---------- boot ---------- */
(async () => {
  db = await open(); all = await tx('readonly', s => s.getAll()); all.sort((a, b) => a.t - b.t);
  if (!all.length) { const s = mk('Sheet 1'); s.h = ['Item', 'Qty', 'Price', 'Total', 'Notes', 'F'];
    s.d[0] = ['Widget', '3', '9.5', '=B1*C1', 'Edit me or call window.sheet.set("A2","x")', ''];
    s.d[1] = ['Gadget', '2', '20', '=B2*C2', '', '']; s.d[2] = ['Sum', '=SUM(B1:B2)', '', '=SUM(D1:D2)', '', '']; all.push(s); await tx('readwrite', st => st.put(s)); }
  S = all.find(s => s.id === localStorage.getItem('agentsheet:last')) || all[0];
  if (location.hash.startsWith('#/') && rawMode()) { addEventListener('hashchange', () => location.reload()); return; }
  addEventListener('hashchange', () => location.hash.startsWith('#/') && location.reload());
  render(); pick(0, 0, false); document.documentElement.dataset.ready = 'true'; document.dispatchEvent(new Event('sheet:ready'));
  parent !== window && parent.postMessage({ source: 'sheet', event: 'ready' }, '*');
})();
})();
