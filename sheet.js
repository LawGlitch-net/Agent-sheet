/* AgentSheet — local-first, DOM-first spreadsheet + /docs structured Markdown surface.
   Agent surfaces: DOM attrs · #/json & #/docs modes · window.sheet API · postMessage bridge · keyboard/click handling. */
(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const BIG = 200; // chars shown in-cell; full value always lives in data-raw / data-value
let db, S, all = [], sel = { r: 0, c: 0 }, editing = false, editAt = null, dirty = false, undoStack = [], saveT;
const pending = new Set();

/* ---------- agent-facing styles (headers + cells must look/behave interactive) ---------- */
(() => {
  const st = document.createElement('style');
  st.textContent =
    'th[data-col]{cursor:text}' +
    'th[data-col]:focus{outline:2px solid #4fd1c5;outline-offset:-2px}' +
    'td[data-ref]{cursor:cell}' +
    'td[data-ref]:focus{outline:none}';
  document.head.appendChild(st);
})();

/* ---------- storage (IndexedDB v2) ---------- */
const open = () => new Promise((ok, no) => {
  const q = indexedDB.open('agentsheet', 2);
  q.onupgradeneeded = e => {
    const d = e.target.result;
    if (d.objectStoreNames.contains('sheets')) d.deleteObjectStore('sheets');
    d.createObjectStore('sheets', { keyPath: 'id' });
  };
  q.onsuccess = () => ok(q.result);
  q.onerror = () => no(q.error);
});
const tx = (mode, f) => new Promise((ok, no) => {
  const t = db.transaction('sheets', mode);
  const r = f(t.objectStore('sheets'));
  t.oncomplete = () => ok(r?.result);
  t.onerror = () => no(t.error);
});
// Debounced save that remembers every sheet touched in the window (so saving sheet A then B writes both).
const save = (sheetObj = S) => {
  if (!sheetObj) return;
  pending.add(sheetObj);
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    const list = [...pending]; pending.clear();
    if (!list.length) return;
    list.forEach(s => { s.t = Date.now(); });
    tx('readwrite', st => list.map(s => st.put(s)).pop());
  }, 150);
};
function L(i) { let s = ''; for (i++; i; i = ((i - 1) / 26) | 0) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; }
// Default headers are stored as '' and displayed as the column letter, so they re-letter after add/delete column.
const hd = (i, s = S) => s.h[i] || L(i);
const colTag = h => `column_header "${h}"`;
const mk = (name = 'Sheet ' + (all.length + 1), cols = 6, rows = 20) => ({
  id: crypto.randomUUID(),
  name,
  t: Date.now(),
  v: 3,
  h: Array.from({ length: cols }, () => ''),
  d: Array.from({ length: rows }, () => Array(cols).fill('')),
  md: ''
});

/* ---------- refs & formulas ---------- */
const ref = a => {
  const m = /^([A-Z]+)(\d+)$/i.exec(a);
  if (!m) throw Error('Bad ref: ' + a);
  return { c: [...m[1].toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1, r: +m[2] - 1 };
};
const num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
const F = {
  SUM: (...a) => a.flat(9).reduce((x, y) => x + y, 0),
  AVG: (...a) => F.SUM(...a) / (a.flat(9).length || 1),
  MIN: (...a) => Math.min(...a.flat(9)),
  MAX: (...a) => Math.max(...a.flat(9)),
  COUNT: (...a) => a.flat(9).length
};
function val(r, c, seen = new Set()) {
  const raw = S.d[r]?.[c] ?? '';
  if (raw[0] !== '=') return raw;
  const k = r + ',' + c;
  if (seen.has(k)) return '#CYCLE';
  const p = new Set(seen).add(k);
  try {
    let e = raw.slice(1)
      .replace(/\b([A-Z]+\d+):([A-Z]+\d+)\b/gi, (_, a, b) => {
        a = ref(a); b = ref(b); const o = [];
        for (let y = Math.min(a.r, b.r); y <= Math.max(a.r, b.r); y++)
          for (let x = Math.min(a.c, b.c); x <= Math.max(a.c, b.c); x++) o.push(num(val(y, x, p)));
        return '[' + o + ']';
      })
      .replace(/\b([A-Z]+\d+)\b/gi, a => { a = ref(a); return num(val(a.r, a.c, p)); });
    if (!/^[\d\s+\-*/().,[\]eE]*$/.test(e.replace(/\b(SUM|AVG|MIN|MAX|COUNT)\b/gi, ''))) return '#ERR';
    const out = new Function('F', 'const {SUM,AVG,MIN,MAX,COUNT}=F;return ' + e.replace(/\b(sum|avg|min|max|count)\b/g, m => m.toUpperCase()))(F);
    return Number.isFinite(out) ? String(+out.toFixed(10)) : '#ERR';
  } catch { return '#ERR'; }
}
const typeOf = raw => raw[0] === '=' ? 'formula' : raw === '' ? 'empty' : /^-?\d+(\.\d+)?$/.test(raw.trim()) ? 'number' : /^\d{4}-\d\d-\d\d/.test(raw) ? 'date' : 'text';

/* ---------- mutate / undo ---------- */
const snap = () => JSON.stringify([S.h, S.d]);
const pushUndo = () => { undoStack.push(snap()); if (undoStack.length > 60) undoStack.shift(); };
function mut(fn) { pushUndo(); fn(); save(); render(); announce(); }
const undo = () => { const s = undoStack.pop(); if (!s) return false; [S.h, S.d] = JSON.parse(s); save(); render(); announce(); return true; };
const fit = (r, c) => {
  while (S.d.length <= r) S.d.push(Array(S.h.length).fill(''));
  while (S.h.length <= c) { S.h.push(''); S.d.forEach(row => row.push('')); }
};
function setCell(r, c, v) { mut(() => { fit(r, c); S.d[r][c] = String(v ?? ''); }); }

/* first row whose cells are all blank (-1 if none) — used so "add row" fills gaps before appending */
const firstEmptyRow = (s = S) => s.d.findIndex(r => r.every(v => String(v ?? '').trim() === ''));

/* ---------- sheet naming & deletion ---------- */
const findSheet = n => {
  if (!n && n !== 0) return null;
  const raw = String(n);
  return all.find(x => x.id === raw || x.name === raw)
    || all.find(x => x.name.toLowerCase() === raw.trim().toLowerCase());
};
function renameSheet(newName, nameOrId) {
  const target = nameOrId ? findSheet(nameOrId) : S;
  if (!target) throw Error('Sheet not found: ' + nameOrId);
  const cleaned = String(newName ?? '').trim();
  if (!cleaned) throw Error('Sheet name cannot be empty');
  target.name = cleaned;
  save(target);
  render();
  announce({ action: 'rename-sheet', sheetId: target.id, name: target.name });
  return target.name;
}
function deleteSheet(nameOrId) {
  const target = nameOrId ? findSheet(nameOrId) : S;
  if (!target) throw Error('Sheet not found: ' + nameOrId);
  if (all.length <= 1) {
    const fresh = mk(target.name, target.h.length, target.d.length);
    fresh.id = target.id;
    const idx = all.indexOf(target);
    all[idx] = fresh;
    pending.delete(target);
    useSheet(fresh);
    return true;
  }
  const wasActive = target === S;
  const idx = all.indexOf(target);
  all = all.filter(x => x !== target);
  pending.delete(target);
  tx('readwrite', st => st.delete(target.id));
  if (wasActive) {
    useSheet(all[Math.max(0, idx - 1)] || all[0]);
  } else {
    render();
    announce({ action: 'delete-sheet', sheetId: target.id });
  }
  return true;
}

/* ---------- extraction (shared by DOM, /json, API) ---------- */
function extract(full = true, s = S) {
  const cur = S; S = s;
  try {
    const H = s.h.map((h, i) => h || L(i));
    const rows = s.d.map((row, r) => Object.fromEntries(H.map((h, c) => [h, val(r, c)])));
    const columns = H.map((h, c) => ({ index: c, letter: L(c), name: h, label: colTag(h) }));
    const out = { sheet: s.name, id: s.id, headers: H, columns, rowCount: s.d.length, colCount: s.h.length, records: rows };
    if (full) {
      out.cells = s.d.flatMap((row, r) => row.map((raw, c) => raw === '' ? null : {
        ref: L(c) + (r + 1), row: r + 1, col: L(c), colLetter: L(c), colLabel: H[c], colTag: colTag(H[c]), rowLabel: val(r, 0),
        raw, value: val(r, c), type: typeOf(raw), truncated: raw.length > BIG
      })).filter(Boolean);
    }
    return out;
  } finally { S = cur; }
}
const toRows = () => [S.h.map((_, i) => hd(i)), ...S.d.map((_, r) => S.h.map((_, c) => val(r, c)))];
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- structured Markdown /docs model ---------- */
const slugify = t => String(t || 'section').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';

function sheetRowsToMarkdown(s = S) {
  const nonEmpty = s.d.filter(r => r.some(v => String(v ?? '').trim() !== ''));
  if (!nonEmpty.length) return `# ${s.name}\n`;
  const H = s.h.map((h, i) => h || L(i));
  const header = `| ${H.map(h => String(h).replace(/\|/g, '\\|')).join(' | ')} |`;
  const sep = `| ${H.map(() => '---').join(' | ')} |`;
  const body = nonEmpty.map(r => `| ${H.map((_, c) => String(r[c] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`).join('\n');
  return `# ${s.name}\n\n## Records\n\n${header}\n${sep}\n${body}\n`;
}

// Stored markdown wins; otherwise it is generated live from the grid (never cached, so it can't go stale).
function getMarkdown(s = S) {
  if (typeof s.md === 'string' && s.md.trim()) return s.md;
  return sheetRowsToMarkdown(s);
}

function parseMarkdownSections(mdText, s = S) {
  const md = String(mdText ?? '');
  const lines = md.split('\n');
  const sections = [];
  let current = null;
  let seq = 0;

  const finalize = endLine => {
    if (!current) return;
    current.endLine = endLine;
    current.body = current.bodyLines.join('\n').replace(/^\n+|\n+$/g, '');
    current.markdown = current.headingLine
      ? (current.body ? `${current.headingLine}\n\n${current.body}` : current.headingLine)
      : current.body;
    delete current.bodyLines;
    sections.push(current);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      finalize(i);
      seq += 1;
      const level = m[1].length;
      const title = m[2].trim() || `Section ${seq}`;
      current = {
        id: `sec-${seq}`, index: seq - 1, level, title, slug: slugify(title),
        headingLine: line, startLine: i + 1, endLine: i + 1,
        parentId: null, childrenIds: [], bodyLines: []
      };
    } else {
      if (!current) {
        if (!line.trim()) continue; // ignore leading blank lines
        seq += 1;
        current = {
          id: `sec-${seq}`, index: seq - 1, level: 1,
          title: s.name || 'Document', slug: slugify(s.name || 'document'),
          headingLine: '', startLine: i + 1, endLine: i + 1,
          parentId: null, childrenIds: [], bodyLines: []
        };
      }
      current.bodyLines.push(line);
    }
  }
  finalize(lines.length);

  const stack = [];
  for (const sec of sections) {
    while (stack.length && stack[stack.length - 1].level >= sec.level) stack.pop();
    if (stack.length) {
      const parent = stack[stack.length - 1];
      sec.parentId = parent.id;
      parent.childrenIds.push(sec.id);
    }
    stack.push(sec);
  }
  return sections;
}

function buildDocsModel(s = S) {
  const markdown = getMarkdown(s);
  const sections = parseMarkdownSections(markdown, s);
  const dataSummary = extract(true, s);
  return {
    docId: s.id,
    title: s.name,
    updatedAt: s.t,
    markdown,
    sections,
    mappedData: {
      headers: dataSummary.headers,
      columns: dataSummary.columns,
      rowCount: dataSummary.rowCount,
      colCount: dataSummary.colCount,
      records: dataSummary.records,
      cells: dataSummary.cells
    }
  };
}

// strict=true -> exact id/slug/title only (used by anything that modifies or deletes)
function findSection(s, idOrSlugOrTitle, strict = false) {
  const model = buildDocsModel(s);
  const q = String(idOrSlugOrTitle ?? '').trim().toLowerCase();
  if (!q) return null;
  const exact = model.sections.find(sec =>
    sec.id.toLowerCase() === q || sec.slug.toLowerCase() === q || sec.title.toLowerCase() === q);
  if (exact || strict) return exact || null;
  return model.sections.find(sec => sec.title.toLowerCase().includes(q) || sec.slug.includes(slugify(q))) || null;
}

const refreshAfterDocsChange = () => { if (location.hash.startsWith('#/docs')) renderDocsMode(); else render(); };

function updateSection(idOrSlugOrTitle, nextContentOrMarkdown, sheetOrId) {
  const targetSheet = sheetOrId ? findSheet(sheetOrId) : S;
  if (!targetSheet) throw Error('Sheet not found: ' + sheetOrId);
  const sec = findSection(targetSheet, idOrSlugOrTitle, true);
  if (!sec) throw Error('Section not found: ' + idOrSlugOrTitle);

  const lines = getMarkdown(targetSheet).split('\n');
  const rawNext = String(nextContentOrMarkdown ?? '');
  const startsWithHeading = /^#{1,6}\s+/.test(rawNext.trim());
  const replacementBlock = startsWithHeading
    ? rawNext.trim()
    : (sec.headingLine ? `${sec.headingLine}\n\n${rawNext.trim()}` : rawNext.trim());

  const before = lines.slice(0, sec.startLine - 1);
  const after = lines.slice(sec.endLine);
  targetSheet.md = [...before, ...replacementBlock.split('\n'), ...after].join('\n');
  save(targetSheet);
  refreshAfterDocsChange();
  announce({ action: 'docs-update-section', sheetId: targetSheet.id, sectionId: sec.id });
  return buildDocsModel(targetSheet);
}

function insertSection(opts = {}, sheetOrId) {
  const targetSheet = sheetOrId ? findSheet(sheetOrId) : S;
  if (!targetSheet) throw Error('Sheet not found: ' + sheetOrId);
  const level = Math.max(1, Math.min(6, Number(opts.level) || 2));
  const title = String(opts.title || 'New Section').trim();
  const body = String(opts.body ?? opts.content ?? '').trim();
  const block = `${'#'.repeat(level)} ${title}${body ? `\n\n${body}` : ''}`;

  const currentMd = getMarkdown(targetSheet).replace(/\s*$/, '');
  const anchor = opts.after ? findSection(targetSheet, opts.after, true) : null;
  if (anchor) {
    const lines = currentMd.split('\n');
    lines.splice(anchor.endLine, 0, '', ...block.split('\n'));
    targetSheet.md = lines.join('\n') + '\n';
  } else {
    targetSheet.md = `${currentMd}\n\n${block}\n`;
  }

  save(targetSheet);
  refreshAfterDocsChange();
  announce({ action: 'docs-insert-section', sheetId: targetSheet.id, title });
  return buildDocsModel(targetSheet);
}

function deleteSection(idOrSlugOrTitle, sheetOrId) {
  const targetSheet = sheetOrId ? findSheet(sheetOrId) : S;
  if (!targetSheet) throw Error('Sheet not found: ' + sheetOrId);
  const sec = findSection(targetSheet, idOrSlugOrTitle, true);
  if (!sec) throw Error('Section not found: ' + idOrSlugOrTitle);
  const lines = getMarkdown(targetSheet).split('\n');
  lines.splice(sec.startLine - 1, sec.endLine - sec.startLine + 1);
  targetSheet.md = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (targetSheet.md) targetSheet.md += '\n';
  save(targetSheet);
  refreshAfterDocsChange();
  announce({ action: 'docs-delete-section', sheetId: targetSheet.id, sectionId: sec.id });
  return buildDocsModel(targetSheet);
}

function setMarkdown(mdText, sheetOrId) {
  const targetSheet = sheetOrId ? findSheet(sheetOrId) : S;
  if (!targetSheet) throw Error('Sheet not found: ' + sheetOrId);
  targetSheet.md = String(mdText ?? '');
  save(targetSheet);
  refreshAfterDocsChange();
  announce({ action: 'docs-set-markdown', sheetId: targetSheet.id });
  return buildDocsModel(targetSheet);
}

/* ---------- case-insensitive closest-match format export ---------- */
const FORMAT_CANDIDATES = {
  csv: ['csv', 'comma', 'comma separated', 'comma-separated', 'csv file'],
  tsv: ['tsv', 'tab', 'tab separated', 'tab-separated', 'tab delimited', 'tsv file'],
  json: ['json', 'records', 'json records', 'compact json'],
  'json-full': ['json-full', 'json full', 'full json', 'full', 'cells', 'json cells', 'detailed json'],
  md: ['md', 'markdown', 'markdown table', 'gfm', 'github markdown'],
  html: ['html', 'table', 'html table', 'web table']
};
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}
function resolveFormat(input) {
  const norm = String(input ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!norm) return 'json';
  const compact = norm.replace(/\s+/g, '');

  for (const [fmt, aliases] of Object.entries(FORMAT_CANDIDATES)) {
    if (fmt === norm || fmt === compact) return fmt;
    if (aliases.some(a => a === norm || a.replace(/[^a-z0-9]+/g, '') === compact)) return fmt;
  }
  for (const [fmt, aliases] of Object.entries(FORMAT_CANDIDATES)) {
    if (aliases.some(a => a.startsWith(norm) || norm.startsWith(a) || a.includes(norm))) return fmt;
  }
  let best = 'json', bestScore = Infinity;
  for (const [fmt, aliases] of Object.entries(FORMAT_CANDIDATES)) {
    for (const alias of [fmt, ...aliases]) {
      const aNorm = alias.replace(/[^a-z0-9]+/g, ' ').trim();
      const dist = levenshtein(norm, aNorm) / Math.max(norm.length, aNorm.length, 1);
      if (dist < bestScore) { bestScore = dist; best = fmt; }
    }
  }
  return best;
}

function serialize(fmt, s = S) {
  const resolved = resolveFormat(fmt);
  const cur = S; S = s;
  try {
    let o;
    const R = toRows();
    const sep = resolved === 'tsv' ? '\t' : ',';
    const q = v => resolved === 'tsv'
      ? String(v).replace(/[\t\n]/g, ' ')
      : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
    if (resolved === 'csv' || resolved === 'tsv') o = R.map(r => r.map(q).join(sep)).join('\n');
    else if (resolved === 'json') o = JSON.stringify(extract(false, s), null, 2);
    else if (resolved === 'json-full') o = JSON.stringify(extract(true, s), null, 2);
    else if (resolved === 'md') o = R.map((r, i) => '| ' + r.map(v => String(v).replace(/\|/g, '\\|')).join(' | ') + ' |' + (i ? '' : '\n|' + r.map(() => ' --- |').join(''))).join('\n');
    else if (resolved === 'html') o = '<table>\n<thead><tr>' + R[0].map(h => `<th>${esc(h)}</th>`).join('') + '</tr></thead>\n<tbody>\n' +
      R.slice(1).map(r => '<tr>' + r.map(v => `<td>${esc(v)}</td>`).join('') + '</tr>').join('\n') + '\n</tbody></table>';
    else o = JSON.stringify(extract(false, s), null, 2);
    return o;
  } finally { S = cur; }
}

function parseCSV(t, d = ',') {
  const rows = []; let r = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') t[i + 1] === '"' ? (f += '"', i++) : q = false; else f += ch; }
    else if (ch === '"') q = true; else if (ch === d) { r.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; r.push(f); rows.push(r); r = []; f = ''; }
    else f += ch;
  }
  if (f || r.length) { r.push(f); rows.push(r); }
  return rows;
}
function load(rows, name) {
  const w = Math.max(1, ...rows.map(r => r.length));
  const s = mk(name || 'Import ' + (all.length + 1), w, 0);
  s.h = Array.from({ length: w }, (_, i) => rows[0]?.[i] || '');
  s.d = rows.slice(1).map(r => Array.from({ length: w }, (_, i) => r[i] ?? ''));
  all.push(s); useSheet(s);
}
function importText(text, name) {
  text = text.trim();
  if (text[0] === '{' || text[0] === '[') {
    const j = JSON.parse(text), recs = Array.isArray(j) ? j : j.records;
    if (!Array.isArray(recs)) throw Error('JSON must be an array of records or an object with a "records" array');
    const h = j.headers || [...new Set(recs.flatMap(Object.keys))];
    return load([h, ...recs.map(r => h.map(k => String(r[k] ?? '')))], j.sheet || name);
  }
  load(parseCSV(text, text.split('\n')[0].includes('\t') ? '\t' : ','), name);
}

/* ---------- Row Modal ---------- */
function buildRowModalFields() {
  const form = $('#row-modal-form');
  const meta = $('#row-modal-meta');
  if (!form) return;
  if (meta) meta.textContent = `${S.name} · ${S.d.length} rows · ${S.h.length} cols`;
  form.innerHTML = S.h.map((_, idx) => {
    const colName = hd(idx);
    const colLetter = L(idx);
    const id = `row-col-${colLetter}`;
    const headerLabel = colTag(colName);
    return `<div class="col-field" data-col-index="${idx}" data-col-letter="${colLetter}" data-header="${esc(colName)}" data-col-name="${esc(colName)}" data-agent-role="column_header" data-agent-label="${esc(headerLabel)}">
      <label for="${id}" aria-label="${esc(headerLabel)}">${esc(colName)}<span class="col-meta">${esc(headerLabel)} · ${colLetter}</span></label>
      <input id="${id}" name="${esc(colName)}" aria-label="${esc(headerLabel)}" data-col-input="${idx}" type="text" autocomplete="off" spellcheck="false">
    </div>`;
  }).join('');
}

function openRowModal() {
  const modal = $('#row-modal');
  if (!modal) return;
  buildRowModalFields();
  modal.hidden = false;
  modal.querySelector('[data-col-input="0"]')?.focus();
  announce({ action: 'open-row-modal' });
}

function closeRowModal() {
  const modal = $('#row-modal');
  if (!modal) return;
  modal.hidden = true;
  pick(sel.r, sel.c, false);
}

function collectRowModalValues() {
  const form = $('#row-modal-form');
  if (!form) return [];
  return S.h.map((_, idx) => String(form.querySelector(`[data-col-input="${idx}"]`)?.value ?? ''));
}

function clearRowModalValues() {
  const form = $('#row-modal-form');
  if (!form) return;
  form.querySelectorAll('[data-col-input]').forEach(inp => { inp.value = ''; });
  form.querySelector('[data-col-input="0"]')?.focus();
}

function submitRowModal({ keepOpen = true } = {}) {
  const values = collectRowModalValues();
  const hasAnyValue = values.some(v => v.trim() !== '');
  if (hasAnyValue) {
    mut(() => {
      // fill the first empty row; only append at the bottom when every row is already used
      const i = firstEmptyRow();
      if (i >= 0) { S.d[i] = values; sel = { r: i, c: 0 }; }
      else { S.d.push(values); sel = { r: S.d.length - 1, c: 0 }; }
    });
  }
  if (keepOpen) {
    buildRowModalFields();
    clearRowModalValues();
    announce({ action: 'modal-add-row', rowCount: S.d.length });
  } else {
    closeRowModal();
  }
}

/* ---------- render (semantic DOM) ---------- */
const g = $('#grid');
function syncSheetNameInput() {
  const nameEl = $('#sheet-name');
  if (nameEl && document.activeElement !== nameEl) nameEl.value = S.name;
}
function render() {
  if (!g) return;
  const rl = r => (val(r, 0) || '').slice(0, 60);
  const hs = S.h.map((_, i) => hd(i));
  g.dataset.sheet = S.name; g.dataset.rows = S.d.length; g.dataset.cols = S.h.length;
  g.innerHTML = '<thead><tr><th scope="col" aria-label="corner" tabindex="-1"></th>' + hs.map((assignedHeader, c) => {
    const letter = L(c);
    const headerTag = colTag(assignedHeader);
    return `<th scope="col" role="columnheader" id="col-${letter}" tabindex="0" name="${esc(assignedHeader)}" title="${esc(headerTag)}"` +
      ` data-col="${letter}" data-col-letter="${letter}" data-col-index="${c}" data-label="${esc(assignedHeader)}" data-header="${esc(assignedHeader)}" data-col-name="${esc(assignedHeader)}"` +
      ` data-agent-role="column_header" data-agent-label="${esc(headerTag)}" aria-label="${esc(headerTag)}"` +
      ` contenteditable="plaintext-only" spellcheck="false">${esc(assignedHeader)}</th>`;
  }).join('') + '</tr></thead><tbody>' +
    S.d.map((row, r) => `<tr data-row="${r + 1}" data-row-label="${esc(rl(r))}"><th scope="row" id="row-${r + 1}" aria-label="Row ${r + 1}: ${esc(rl(r))}">${r + 1}</th>` +
      hs.map((h, c) => {
        const raw = row[c] ?? '', v = val(r, c), t = typeOf(raw), big = v.length > BIG, a = L(c) + (r + 1);
        // cells are ALWAYS contenteditable, so click + type (human or agent) writes straight into them
        return `<td id="cell-${a}" role="gridcell" tabindex="-1" contenteditable="plaintext-only" spellcheck="false" data-agent-role="cell" data-ref="${a}" data-row="${r + 1}" data-col="${L(c)}" data-col-letter="${L(c)}" data-col-label="${esc(h)}" data-header="${esc(h)}" data-row-label="${esc(rl(r))}"` +
          ` data-type="${t}" data-raw="${esc(raw)}" data-value="${esc(v)}"${big ? ' data-truncated="true"' : ''}${v[0] === '#' && t === 'formula' ? ' data-error="true"' : ''}` +
          ` aria-label="${esc(colTag(h))} / row ${r + 1}: ${esc(v.slice(0, 80))}">${esc(big ? v.slice(0, BIG) : v)}</td>`;
      }).join('') + '</tr>').join('') + '</tbody>';
  const jsonEl = $('#sheet-json');
  if (jsonEl) jsonEl.textContent = JSON.stringify(extract(true));
  const docsJsonEl = $('#docs-json');
  if (docsJsonEl) docsJsonEl.textContent = JSON.stringify(buildDocsModel(S));
  if (!$('#row-modal')?.hidden) buildRowModalFields();
  syncSheetNameInput();
  renderTabs(); mark();
}
function renderTabs() {
  const tabs = $('#tabs');
  if (!tabs) return;
  tabs.innerHTML = all.map(s => `<button role="tab" name="${esc(s.name)}" data-sheet="${esc(s.name)}" data-id="${s.id}" aria-selected="${s === S}">${esc(s.name)}</button>`).join('');
}
const cellEl = (r, c) => $(`#cell-${L(c)}${r + 1}`);
const tdPos = td => ({ r: +td.dataset.row - 1, c: ref(td.dataset.col + '1').c });
function mark(focus) {
  if (!g) return;
  g.querySelectorAll('td.sel').forEach(x => { x.classList.remove('sel'); x.removeAttribute('aria-selected'); });
  const td = cellEl(sel.r, sel.c); if (!td) return;
  td.classList.add('sel'); td.setAttribute('aria-selected', 'true');
  const refEl = $('#ref'), fxEl = $('#fx');
  if (refEl) refEl.textContent = td.dataset.ref;
  if (fxEl) fxEl.value = td.dataset.raw;
  if (focus) td.focus({ preventScroll: false });
  td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function announce(detail = {}) {
  const st = $('#status');
  if (st) st.textContent = `${S.name} · ${S.d.length} rows × ${S.h.length} cols · selected ${L(sel.c)}${sel.r + 1} · saved locally (IndexedDB)`;
  const ev = { sheet: S.name, ...detail };
  document.dispatchEvent(new CustomEvent('sheet:change', { detail: ev }));
  parent !== window && parent.postMessage({ source: 'sheet', event: 'change', detail: ev }, '*');
}
function pick(r, c, focus = true) {
  sel = { r: Math.max(0, Math.min(S.d.length - 1, r)), c: Math.max(0, Math.min(S.h.length - 1, c)) };
  mark(focus); announce();
}
function useSheet(s) {
  S = s; undoStack = []; sel = { r: 0, c: 0 }; editing = false; editAt = null; dirty = false;
  try { localStorage.setItem('agentsheet:last', s.id); } catch {}
  save(S); render(); announce();
}

/* ---------- editing ---------- */
const caretToEnd = el => {
  const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
};
function edit(seed) {
  const td = cellEl(sel.r, sel.c); if (!td) return;
  editing = true; editAt = { ...sel }; dirty = false;
  td.textContent = seed ?? td.dataset.raw; td.focus();
  caretToEnd(td);
}
// Finish editing. move=true -> keyboard flow (Enter/Tab): move selection. move=false -> focus already went elsewhere.
function commit(dr = 0, dc = 0, move = true) {
  if (!editing) return;
  const p = editAt || sel;
  const td = cellEl(p.r, p.c);
  editing = false; editAt = null; dirty = false;
  const v = td ? td.textContent : null;
  if (v !== null && v !== (S.d[p.r]?.[p.c] ?? '')) { sel = p; setCell(p.r, p.c, v); } // setCell re-renders
  else render();
  if (move) pick(p.r + dr, p.c + dc); else mark();
}
function cancel() {
  if (!editing) return;
  const p = editAt || sel;
  editing = false; editAt = null;
  if (dirty) { dirty = false; undo(); } else render();
  pick(p.r, p.c);
}

// Native typing / paste / agent-inserted text: the first change begins an edit, every change is saved immediately.
g?.addEventListener('beforeinput', e => {
  const td = e.target.closest?.('td');
  if (!td || editing) return;
  const p = tdPos(td);
  sel = p; editing = true; editAt = p; dirty = false;
  if (td.textContent !== td.dataset.raw) { td.textContent = td.dataset.raw; caretToEnd(td); } // show formula / full text
});
g?.addEventListener('input', e => {
  const td = e.target.closest?.('td');
  if (!td) return;
  const p = tdPos(td);
  if (!editing || !editAt || editAt.r !== p.r || editAt.c !== p.c) { editing = true; editAt = p; dirty = false; }
  sel = p;
  if (!dirty) { pushUndo(); dirty = true; }
  fit(p.r, p.c);
  S.d[p.r][p.c] = td.textContent;
  save();
  const fx = $('#fx'); if (fx) fx.value = td.textContent;
  announce({ action: 'edit-cell', ref: td.dataset.ref });
});
g?.addEventListener('focusin', e => {
  const td = e.target.closest?.('td');
  if (!td) return;
  const p = tdPos(td);
  if (p.r !== sel.r || p.c !== sel.c) { sel = p; mark(); announce(); }
});

g?.addEventListener('click', e => {
  const td = e.target.closest('td');
  if (!td) return;
  const p = tdPos(td);
  if (editing && editAt && (editAt.r !== p.r || editAt.c !== p.c)) commit(0, 0, false);
  pick(p.r, p.c);
});
g?.addEventListener('dblclick', e => { if (e.target.closest('td') && !editing) edit(); });
g?.addEventListener('focusout', e => {
  const t = e.target;
  if (t.matches('th[data-col]')) {
    const i = +t.dataset.colIndex;
    const typed = t.textContent.replace(/\s+/g, ' ').trim();
    const next = typed === L(i) ? '' : typed; // typing the column's own letter (or nothing) = default header
    const nextId = e.relatedTarget?.id || '';
    if (next !== (S.h[i] || '')) {
      mut(() => { S.h[i] = next; });
      if (nextId) document.getElementById(nextId)?.focus(); // grid was rebuilt: restore focus (Tab between headers)
    } else if (t.textContent !== hd(i)) t.textContent = hd(i);
  } else if (editing && t.matches('td')) {
    setTimeout(() => {
      if (!editing || !editAt) return;
      const ae = document.activeElement;
      if (ae === cellEl(editAt.r, editAt.c)) return;
      const id = ae && ae !== document.body ? ae.id : '';
      commit(0, 0, false);
      if (id) document.getElementById(id)?.focus();
    }, 0);
  }
});
g?.addEventListener('keydown', e => {
  const t = e.target;
  if (t.matches('th')) {
    if (e.key === 'Enter') { e.preventDefault(); t.blur(); }
    else if (e.key === 'Escape') { t.textContent = hd(+t.dataset.colIndex); t.blur(); }
    return;
  }
  if (!t.matches('td')) return;
  const M = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  if (editing) {
    if (e.key === 'Enter') { e.preventDefault(); commit(1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); commit(0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') cancel();
    return;
  }
  if (M[e.key]) { e.preventDefault(); pick(sel.r + M[e.key][0], sel.c + M[e.key][1]); }
  else if (e.key === 'Tab') { e.preventDefault(); pick(sel.r, sel.c + (e.shiftKey ? -1 : 1)); }
  else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); edit(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); setCell(sel.r, sel.c, ''); pick(sel.r, sel.c); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); edit(e.key); }
});
$('#fx')?.addEventListener('keydown', e => {
  if (e.key === 'Enter') { setCell(sel.r, sel.c, e.target.value); pick(sel.r + 1, sel.c); }
  else if (e.key === 'Escape') mark(true);
});

const applySheetNameFromInput = () => {
  const el = $('#sheet-name');
  if (!el) return;
  const next = el.value.trim();
  if (next && next !== S.name) renameSheet(next, S.id);
  else el.value = S.name;
};
$('#sheet-name')?.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); applySheetNameFromInput(); e.target.blur(); }
  else if (e.key === 'Escape') { e.target.value = S.name; e.target.blur(); }
});
$('#sheet-name')?.addEventListener('change', applySheetNameFromInput);
$('#sheet-name')?.addEventListener('blur', applySheetNameFromInput);

/* Row modal button listeners */
$('#row-modal')?.addEventListener('click', e => {
  const btn = e.target.closest('[data-row-action]');
  if (!btn) return;
  const act = btn.dataset.rowAction;
  if (act === 'add-row') submitRowModal({ keepOpen: true });
  else if (act === 'discard') closeRowModal();
  else if (act === 'done') submitRowModal({ keepOpen: false });
});

/* ---------- operations ---------- */
const down = (name, text, type = 'text/plain') => {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e3);
};
const ext = { csv: 'csv', tsv: 'tsv', json: 'json', 'json-full': 'json', md: 'md', html: 'html' };
const fmtInput = () => resolveFormat($('#fmt')?.value ?? 'json');
const ops = {
  'open-row-modal': () => openRowModal(),
  'add-row': () => mut(() => S.d.splice(sel.r + 1, 0, Array(S.h.length).fill(''))),
  'add-col': () => mut(() => { const idx = sel.c + 1; S.h.splice(idx, 0, ''); S.d.forEach(r => r.splice(idx, 0, '')); }),
  'del-row': () => S.d.length > 1 && mut(() => S.d.splice(sel.r, 1)),
  'del-col': () => S.h.length > 1 && mut(() => { S.h.splice(sel.c, 1); S.d.forEach(r => r.splice(sel.c, 1)); }),
  undo,
  import: () => $('#file')?.click(),
  export: () => { const f = fmtInput(); down(`${S.name}.${ext[f]}`, serialize(f)); },
  copy: () => navigator.clipboard?.writeText(serialize(fmtInput())),
  'new-sheet': () => { const n = mk(); all.push(n); useSheet(n); $('#sheet-name')?.focus(); },
  'rename-sheet': () => { const el = $('#sheet-name'); if (el) { el.focus(); el.select(); } },
  'del-sheet': () => deleteSheet(S.id),
};
$('#bar')?.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.action) {
    ops[b.dataset.action]?.();
    if (!['export', 'import', 'rename-sheet', 'open-row-modal'].includes(b.dataset.action)) pick(sel.r, sel.c, false);
  } else if (b.dataset.id) {
    const s = all.find(x => x.id === b.dataset.id);
    if (s) useSheet(s);
  }
});
$('#file')?.addEventListener('change', async e => {
  const f = e.target.files[0];
  if (f) {
    try { importText(await f.text(), f.name.replace(/\.\w+$/, '')); }
    catch (x) { const st = $('#status'); if (st) st.textContent = 'Import failed: ' + (x.message || x); }
  }
  e.target.value = '';
});

/* ---------- /docs structured Markdown surface ---------- */
function renderDocsMode(arg) {
  const targetSheet = findSheet(arg) || S;
  const model = buildDocsModel(targetSheet);
  document.title = `AgentSheet Docs — ${model.title}`;
  document.body.dataset.mode = 'docs';

  const navLinks = model.sections.map(sec =>
    `<a href="#section-${esc(sec.id)}" data-section-id="${esc(sec.id)}" data-slug="${esc(sec.slug)}" style="padding-left:${8 + (sec.level - 1) * 10}px">H${sec.level}: ${esc(sec.title)}</a>`
  ).join('');

  const sectionCards = model.sections.map(sec => `
    <section id="section-${esc(sec.id)}" class="docs-section" data-section-id="${esc(sec.id)}" data-level="${sec.level}" data-title="${esc(sec.title)}" data-slug="${esc(sec.slug)}" data-start-line="${sec.startLine}" data-end-line="${sec.endLine}">
      <div class="docs-sec-head">
        <h${sec.level} style="margin:0">${esc(sec.title)}</h${sec.level}>
        <span class="docs-sec-meta">${esc(sec.id)} · ${esc(sec.slug)} · L${sec.startLine}-L${sec.endLine}</span>
      </div>
      <div class="docs-sec-body">${sec.body ? `<pre style="margin:0;white-space:pre-wrap;font:inherit">${esc(sec.body)}</pre>` : '<em>No body content</em>'}</div>
      <textarea class="docs-editor" data-section-editor="${esc(sec.id)}" aria-label="Edit ${esc(sec.title)}">${esc(sec.markdown)}</textarea>
      <div style="margin-top:8px;display:flex;gap:8px">
        <button type="button" data-docs-save="${esc(sec.id)}">Save Section</button>
        <button type="button" data-docs-del="${esc(sec.id)}">Delete Section</button>
      </div>
    </section>
  `).join('');

  // JSON inside <script> must not be HTML-escaped; only neutralise "<" so it can't close the tag.
  const safeJson = JSON.stringify(model).replace(/</g, '\\u003c');

  const shell = document.createElement('div');
  shell.className = 'docs-shell';
  shell.dataset.surface = 'docs';
  shell.innerHTML = `
    <aside class="docs-nav">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>/docs Outline</strong>
        <a href="#/" style="font-size:12px">← Sheet</a>
      </div>
      <div class="docs-sec-meta">Sheet: ${esc(model.title)} · ${model.sections.length} sections · ${model.mappedData.rowCount} rows</div>
      <nav class="docs-nav-list" aria-label="Document sections">${navLinks}</nav>
      <div style="border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:6px">
        <input id="new-sec-title" type="text" aria-label="New section title" style="font:12px inherit;padding:5px 7px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink)">
        <input id="new-sec-level" type="number" min="1" max="6" value="2" aria-label="Heading level" style="font:12px inherit;padding:5px 7px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink)">
        <textarea id="new-sec-body" aria-label="Section content" style="min-height:64px;font:12px monospace;padding:5px 7px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink)"></textarea>
        <button type="button" id="btn-insert-section" class="primary">+ Add Section</button>
      </div>
    </aside>
    <main class="docs-main">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
        <h1 style="margin:0;font-size:20px">${esc(model.title)} — Structured Markdown</h1>
        <span class="docs-sec-meta">Mapped rows: ${model.mappedData.rowCount} · Cols: ${model.mappedData.colCount}</span>
      </div>
      ${sectionCards}
      <script id="docs-json" type="application/json">${safeJson}<\/script>
    </main>
  `;

  document.body.replaceChildren(shell);

  shell.addEventListener('click', e => {
    const saveBtn = e.target.closest('[data-docs-save]');
    if (saveBtn) {
      const secId = saveBtn.dataset.docsSave;
      const ta = shell.querySelector(`[data-section-editor="${secId}"]`);
      if (ta) updateSection(secId, ta.value, targetSheet.id);
      return;
    }
    const delBtn = e.target.closest('[data-docs-del]');
    if (delBtn) {
      deleteSection(delBtn.dataset.docsDel, targetSheet.id);
      return;
    }
    if (e.target.closest('#btn-insert-section')) {
      const title = $('#new-sec-title', shell)?.value.trim() || 'Untitled Section';
      const level = Number($('#new-sec-level', shell)?.value || 2);
      const body = $('#new-sec-body', shell)?.value || '';
      insertSection({ title, level, body }, targetSheet.id);
    }
  });

  return true;
}

/* ---------- agent API ---------- */
const rng = a => { const [p, q] = a.split(':'), s = ref(p), t = ref(q || p); return { s, t }; };
const api = {
  help: () => Object.keys(api),
  sheets: () => all.map(s => ({ id: s.id, name: s.name, rows: s.d.length, cols: s.h.length, active: s === S })),
  use: n => { const s = findSheet(n); if (!s) throw Error('No sheet ' + n); useSheet(s); return true; },
  newSheet: (name, rows) => {
    const n = mk(name); all.push(n); useSheet(n);
    if (rows) { S.h = rows[0].map(String); S.d = rows.slice(1).map(r => r.map(String)); save(S); render(); }
    return n.id;
  },
  renameSheet: (name, nameOrId) => renameSheet(name, nameOrId || S.id),
  deleteSheet: nameOrId => deleteSheet(nameOrId || S.id),
  openRowModal,
  closeRowModal,
  addRowFromModal: (keepOpen = true) => { submitRowModal({ keepOpen }); return true; },
  resolveFormat,
  get: a => { const p = ref(a); return { ref: a.toUpperCase(), raw: S.d[p.r]?.[p.c] ?? '', value: val(p.r, p.c) }; },
  set: (a, v) => { const p = ref(a); setCell(p.r, p.c, v); return true; },
  getRange: a => {
    const { s, t } = rng(a); const o = [];
    for (let r = s.r; r <= t.r; r++) { const row = []; for (let c = s.c; c <= t.c; c++) row.push(val(r, c)); o.push(row); }
    return o;
  },
  setRange: (a, rows) => {
    const p = ref(a);
    mut(() => rows.forEach((row, i) => row.forEach((v, j) => { fit(p.r + i, p.c + j); S.d[p.r + i][p.c + j] = String(v); })));
    return true;
  },
  // addRow(values) fills the first empty row, appending only if none is free. addRow(values, n) inserts at row n.
  // Returns the 1-based row number that was written.
  addRow: (arr = [], at) => {
    let written = 0;
    mut(() => {
      const row = Array.from({ length: S.h.length }, (_, i) => String(arr[i] ?? ''));
      if (at != null) { S.d.splice(at - 1, 0, row); written = at; return; }
      const i = firstEmptyRow();
      if (i >= 0) { S.d[i] = row; written = i + 1; }
      else { S.d.push(row); written = S.d.length; }
    });
    return written;
  },
  addCol: (name, arr = []) => {
    mut(() => { S.h.push(name || ''); S.d.forEach((r, i) => r.push(String(arr[i] ?? ''))); });
    return L(S.h.length - 1);
  },
  delRow: n => { mut(() => S.d.splice(n - 1, 1)); return true; },
  delCol: l => {
    const i = typeof l === 'number' ? l : ref(l + '1').c;
    mut(() => { S.h.splice(i, 1); S.d.forEach(r => r.splice(i, 1)); });
    return true;
  },
  setHeader: (l, name) => { const i = typeof l === 'number' ? l : ref(l + '1').c; mut(() => { S.h[i] = name || ''; }); return true; },
  find: (q, exact = false) => extract(true).cells.filter(c => exact ? c.value === q : (c.value + ' ' + c.rowLabel + ' ' + c.colLabel).toLowerCase().includes(String(q).toLowerCase())),
  select: a => { const p = ref(a); pick(p.r, p.c); return true; },
  extract: (full = true) => extract(full),
  extractAll: () => all.map(s => extract(true, s)),
  export: (fmt = fmtInput()) => serialize(fmt),
  importText: (t, n) => (importText(t, n), true),
  clear: () => { mut(() => { S.d = S.d.map(r => r.map(() => '')); }); return true; },
  undo,
  docs: {
    open: sheetNameOrId => {
      location.hash = sheetNameOrId ? `#/docs/${encodeURIComponent(sheetNameOrId)}` : '#/docs';
      return buildDocsModel(findSheet(sheetNameOrId) || S);
    },
    get: sheetNameOrId => buildDocsModel(findSheet(sheetNameOrId) || S),
    sections: sheetNameOrId => buildDocsModel(findSheet(sheetNameOrId) || S).sections,
    getSection: (idOrSlugOrTitle, sheetNameOrId) => findSection(findSheet(sheetNameOrId) || S, idOrSlugOrTitle),
    updateSection,
    insertSection,
    deleteSection,
    setMarkdown,
  },
};
window.sheet = api;
addEventListener('message', async e => {
  const m = e.data; if (m?.source !== 'sheet-agent') return;
  let res;
  try {
    const target = m.method.startsWith('docs.') ? api.docs[m.method.slice(5)] : api[m.method];
    if (typeof target !== 'function') throw Error('Unknown method: ' + m.method);
    res = { ok: true, result: await target(...(m.args || [])) };
  } catch (x) { res = { ok: false, error: String(x.message || x) }; }
  (e.source || parent).postMessage({ source: 'sheet', id: m.id, ...res }, '*');
});

/* ---------- /json and /docs router ---------- */
function rawMode() {
  const rawHash = decodeURIComponent(location.hash.slice(2));
  const [fmt, arg] = rawHash.split('/');
  if (!fmt) return false;
  if (fmt === 'docs') return renderDocsMode(arg);

  const f = fmt === 'json' && arg === 'full' ? 'json-full' : resolveFormat(fmt);
  let text;
  if (fmt === 'json' && arg === 'all') text = JSON.stringify(all.map(s => extract(true, s)), null, 2);
  else {
    const s = (arg !== 'full' && findSheet(arg)) || S;
    text = serialize(f, s);
  }
  document.title = 'AgentSheet ' + f;
  document.body.replaceChildren(Object.assign(document.createElement('pre'), { id: 'raw', textContent: text }));
  document.body.dataset.mode = f;
  return true;
}

/* ---------- boot ---------- */
(async () => {
  db = await open();
  all = await tx('readonly', s => s.getAll());
  all.sort((a, b) => a.t - b.t);
  // one-time migrations for sheets saved by older builds
  for (const s of all) {
    let changed = false;
    if (typeof s.md === 'string' && s.md.startsWith('# Overview\nWelcome to AgentSheet Docs')) { s.md = ''; changed = true; }
    if (s.v !== 3) {
      // older builds stored default headers as literal text ("A", "Header B", stale "D"...): turn those back into blanks
      s.h = s.h.map(h => /^(Header )?[A-Z]{1,3}$/.test(String(h).trim()) ? '' : h);
      s.v = 3; changed = true;
    }
    if (changed) await tx('readwrite', st => st.put(s));
  }
  if (!all.length) {
    const s = mk('Sheet 1');
    all.push(s);
    await tx('readwrite', st => st.put(s));
  }
  let last = null;
  try { last = localStorage.getItem('agentsheet:last'); } catch {}
  S = all.find(s => s.id === last) || all[0];
  if (location.hash.startsWith('#/') && rawMode()) {
    addEventListener('hashchange', () => location.reload());
    return;
  }
  addEventListener('hashchange', () => location.hash.startsWith('#/') && location.reload());
  render(); pick(0, 0, false);
  document.documentElement.dataset.ready = 'true';
  document.dispatchEvent(new Event('sheet:ready'));
  parent !== window && parent.postMessage({ source: 'sheet', event: 'ready' }, '*');
})();
})();
