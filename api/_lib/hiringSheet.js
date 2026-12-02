/**
 * The Hiring data in one Google Sheet (HIRING_SPREADSHEET_ID): reading the tabs, and saving a change to them.
 *
 * People type into the sheet too, so reading is forgiving: header names may differ in case or spacing ("Candidate ID" is candidate_id),
 * columns may be in any order, dates may be real sheet dates or text (2026-12-01, 1/12/2026, 1 Dec 2026), times real or text, numbers
 * with commas. Everything is handed to the page as the same text it always got (dates YYYY-MM-DD, times HH:MM).
 * Writing always puts dates in as YYYY-MM-DD text and numbers as numbers, and sets updated_at / updated_by when the tab has them.
 *
 * A sheet has no transactions. A save is serialised (one at a time on this server), reads the sheet fresh, checks the row once more
 * right before writing (any change to the row since is a 409), and after adding a row checks that nobody else added the same key at
 * the same moment. That makes a clash practically impossible but not strictly so, unlike the BigQuery version.
 */

import { createHash, randomUUID } from 'node:crypto';
import { googleGet, googleFetch, SCOPES } from './google.js';
import { createReadCache } from './readCache.js';
import { COLUMN_TYPES, KEY_TYPES, SPEC, HIRING_TABLES, HiringError, CONFLICT, INTERVIEW_DRIVEN_STAGE, canon, joiningDateProblem, nextCandidateId, shown, low } from './hiring.js';

const BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
export const HISTORY_TAB = 'candidate_stage_history';
export const HISTORY_COLUMNS = ['history_id', 'candidate_id', 'from_stage', 'to_stage', 'changed_at', 'changed_by', 'reason', 'source'];
const ID_ATTEMPTS = 3;

/** Other names a tab may have (the original hiring sheet's), besides the table name itself. Compared by headerKey. */
const TAB_ALIASES = {
  hiring: ['candidatesdata'],
  candidate_info: ['candidateinformation'],
  interview_details: ['candidateintervewdetails', 'candidateinterviewdetails', 'interviewdetails'],
  screening_calls: ['screeningcalls'],
};
const HISTORY_ALIASES = [HISTORY_TAB, 'candidatestagehistory', 'stagehistory'];
const firstTab = (byKey, names) => names.map((n) => byKey.get(n)).find(Boolean);

// ---------- reading cells ----------

/** "Candidate ID", "candidate_id " and "Candidate-Id" are all candidate_id. */
export const headerKey = (h) => String(h ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

const TIME_COLUMNS = new Set(['interview_time', 'call_time']);
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const two = (n) => String(n).padStart(2, '0');

function isoDay(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? `${y}-${two(m)}-${two(d)}` : null;
}

/** A sheet date number (days since 30 Dec 1899) as YYYY-MM-DD. */
const serialToDate = (n) => new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86_400_000).toISOString().slice(0, 10);

function parseDate(s) {
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(s);
  if (m) return isoDay(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s); // day first, as in India
  if (m) return isoDay(+m[3], +m[2], +m[1]);
  m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})$/.exec(s);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return isoDay(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
  return null;
}

function parseTime(s) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/.exec(s);
  if (!m) return null;
  let h = +m[1];
  if (m[3]) { h %= 12; if (m[3].toLowerCase() === 'pm') h += 12; }
  return h > 23 || +m[2] > 59 ? null : `${two(h)}:${m[2]}`;
}

/** What a cell holds as the text the page works with. `type` is the column's type (INT64, FLOAT64, DATE, TIME or STRING). */
export function cellText(type, value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (type === 'DATE' && value >= 1 && value < 80_000) return serialToDate(value);
    if (type === 'TIME' && value >= 0 && value < 1) { const mins = Math.round(value * 1440); return `${two(Math.floor(mins / 60) % 24)}:${two(mins % 60)}`; }
    return String(value);
  }
  const s = String(value).trim();
  if (s === '') return '';
  if (type === 'DATE') return parseDate(s) ?? s;
  if (type === 'TIME') return parseTime(s) ?? s;
  if (type === 'INT64' || type === 'FLOAT64') { const n = Number(s.replace(/,/g, '')); return Number.isFinite(n) ? String(n) : s; }
  return String(value);
}

/** The type of one column of one table (the keys of HIRING_TABLES). */
function typeOf(tableKey, column) {
  if (TIME_COLUMNS.has(column)) return 'TIME';
  if (tableKey === 'positions') return column === 'open_positions' ? 'INT64' : 'STRING';
  const spec = SPEC[tableKey];
  return (spec && COLUMN_TYPES[tableKey]?.[column]) || KEY_TYPES[column] || 'STRING';
}

/** The values of a tab (first row = headers) as { headers, rows: [{ n (sheet row, 1-based), raw, data: { column: text } }] }; blank rows are left out. */
export function parseTab(tableKey, title, sheetId, values) {
  const [head = [], ...body] = values ?? [];
  const headers = [];
  const index = {};
  head.forEach((h, i) => { const key = headerKey(h); if (key && !(key in index)) { index[key] = i; headers.push(key); } });
  const rows = [];
  body.forEach((raw, i) => {
    if (!raw.some((c) => c !== '' && c !== null && c !== undefined)) return;
    const data = {};
    for (const key of headers) data[key] = cellText(typeOf(tableKey, key), raw[index[key]]);
    rows.push({ n: i + 2, raw, data });
  });
  return { title, sheetId, headers, index, rows };
}

const colLetter = (i) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const quote = (title) => `'${String(title).replace(/'/g, "''")}'`;
const trimRow = (raw) => { const out = [...(raw ?? [])]; while (out.length && (out.at(-1) === '' || out.at(-1) === null || out.at(-1) === undefined)) out.pop(); return out; };

// ---------- talking to Google ----------

function failure(status, data) {
  console.error('Google Sheets error:', data?.error?.message || `HTTP ${status}`);
  if (status === 403) return new HiringError('The server is not allowed to edit the hiring sheet. Share the sheet with the server\'s service account as Editor.', 502);
  if (status === 404 || status === 400) return new HiringError('The hiring sheet or one of its tabs was not found.', 502);
  if (status === 429) return new HiringError('Google Sheets is busy. Wait a moment and try again.', 429);
  return new HiringError('Could not save to the hiring sheet. Reload the page to see what it holds, then try again.', 502);
}

/** The sheet, with a short read cache. Reads are cached (45 s, shared by everyone); a save clears the cache. */
export function createHiringSheets({ spreadsheetId, get = googleGet, call = googleFetch, cache = createReadCache() }) {
  const id = encodeURIComponent(spreadsheetId);
  const send = async (url, method, body) => {
    const { status, data } = await call(url, SCOPES.sheetsEdit, { method, body });
    if (status < 200 || status >= 300) throw failure(status, data);
    return data;
  };

  async function load() {
    const meta = await get(`${BASE}/${id}?fields=sheets.properties(sheetId,title)`, SCOPES.sheetsEdit, 'hiring sheet');
    const byKey = new Map((meta.sheets ?? []).flatMap(({ properties: p }) => [[headerKey(p.title), p], [headerKey(p.title).replace(/_/g, ''), p]]));
    const wanted = Object.entries(HIRING_TABLES).flatMap(([key, spec]) => {
      const found = firstTab(byKey, [spec.table, spec.table.replace(/_/g, ''), ...(TAB_ALIASES[key] ?? [])]);
      return found ? [[key, found]] : [];
    });
    const tabs = Object.fromEntries(Object.keys(HIRING_TABLES).map((key) => [key, null]));
    let version = '0';
    if (wanted.length) {
      const ranges = wanted.map(([, p]) => `ranges=${encodeURIComponent(quote(p.title))}`).join('&');
      const data = await get(`${BASE}/${id}/values:batchGet?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER&${ranges}`, SCOPES.sheetsEdit, 'hiring sheet');
      const ranges_ = data.valueRanges ?? [];
      wanted.forEach(([key, p], i) => { tabs[key] = parseTab(key, p.title, p.sheetId, ranges_[i]?.values); });
      version = createHash('sha1').update(JSON.stringify(ranges_.map((r) => r.values ?? []))).digest('hex').slice(0, 16);
    }
    return { tabs, historyTitle: firstTab(byKey, HISTORY_ALIASES)?.title ?? null, version };
  }

  return {
    /** Every tab: { tabs: { hiring, positions, ... (null when the tab does not exist) }, historyTitle, version }. `fresh` skips the cache. */
    read({ fresh = false } = {}) {
      if (fresh) cache.clear('all');
      return cache.get('all', load);
    },
    invalidate: () => cache.clear('all'),
    /** The cells of one sheet row, read again (to see whether it changed since the snapshot). */
    async readRow(tab, n) {
      const data = await get(`${BASE}/${id}/values/${encodeURIComponent(`${quote(tab.title)}!${n}:${n}`)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`, SCOPES.sheetsEdit, 'hiring sheet');
      return data.values?.[0] ?? [];
    },
    /** Sets some cells of row `n`: { column: value }. */
    async setCells(tab, n, changes) {
      const missing = Object.keys(changes).filter((c) => !(c in tab.index));
      if (missing.length) throw new HiringError(`The "${tab.title}" tab has no "${missing[0]}" column.`, 500);
      const data = Object.entries(changes).map(([c, v]) => ({ range: `${quote(tab.title)}!${colLetter(tab.index[c])}${n}`, values: [[v ?? '']] }));
      await send(`${BASE}/${id}/values:batchUpdate`, 'POST', { valueInputOption: 'RAW', data });
    },
    /** Adds a row at the end of the tab, its cells placed under the tab's own headers. Returns the sheet row number. */
    async appendRow(tab, values) {
      const missing = Object.keys(values).filter((c) => values[c] !== '' && values[c] !== null && !(c in tab.index));
      if (missing.length) throw new HiringError(`The "${tab.title}" tab has no "${missing[0]}" column.`, 500);
      const width = Math.max(0, ...Object.values(tab.index)) + 1;
      const row = Array.from({ length: width }, () => '');
      for (const [c, v] of Object.entries(values)) if (c in tab.index) row[tab.index[c]] = v ?? '';
      const data = await send(`${BASE}/${id}/values/${encodeURIComponent(`${quote(tab.title)}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST', { values: [row] });
      const m = /!?[A-Z]+(\d+)(?::[A-Z]+(\d+))?$/.exec(data.updates?.updatedRange ?? '');
      if (!m) throw new HiringError('Could not tell where the new row was added. Reload the page and check the sheet.', 502);
      return Number(m[1]);
    },
    /** Empties a row that was just added (only used to take back a row that lost a race for its key). */
    async clearRow(tab, n) {
      await send(`${BASE}/${id}/values/${encodeURIComponent(`${quote(tab.title)}!${n}:${n}`)}:clear`, 'POST', {});
    },
    /** Adds a row to the stage history tab, in the fixed column order of HISTORY_COLUMNS. */
    async appendHistory(title, values) {
      await send(`${BASE}/${id}/values/${encodeURIComponent(`${quote(title)}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST', { values: [HISTORY_COLUMNS.map((c) => values[c] ?? '')] });
    },
  };
}

const sheetsById = new Map();
/** One shared reader/writer per sheet, so the read cache is shared by every request. */
export function getHiringSheets(spreadsheetId) {
  if (!sheetsById.has(spreadsheetId)) sheetsById.set(spreadsheetId, createHiringSheets({ spreadsheetId }));
  return sheetsById.get(spreadsheetId);
}

let queue = Promise.resolve();
/** Runs saves one after the other on this server. */
export function serialised(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

// ---------- saving ----------

function tabOf(snapshot, key) {
  const tab = snapshot.tabs[key];
  if (!tab) throw new HiringError(`The hiring sheet has no "${HIRING_TABLES[key].table}" tab.`, 500);
  for (const col of SPEC[key]?.key ?? ['candidate_id']) {
    if (!(col in tab.index)) throw new HiringError(`The "${tab.title}" tab has no "${col}" column.`, 500);
  }
  return tab;
}
const cellValue = (v) => (v === null || v === undefined ? '' : v);
const entry = (spec, by, entityId, label, e) => ({ by, entityType: spec.entity, entityId, label, ...e });

/**
 * Checks the request (from checkHiringRequest) against what the sheet holds now and writes it. Returns
 * { summary, log, changed } (changed false when nothing differed); throws HiringError. The stage history row is written after the
 * save went through (one retry) and never undoes it.
 */
export async function saveHiring(sheets, req, { by, now = new Date() }) {
  const stamp = now.toISOString();
  const typesOf = COLUMN_TYPES[req.type];
  const spec = SPEC[req.type];
  const stampCells = (tab) => ({ ...('updated_at' in tab.index ? { updated_at: stamp } : {}), ...('updated_by' in tab.index ? { updated_by: by } : {}) });
  const differs = (stored, col, text) => canon(typesOf[col], stored[col]) !== canon(typesOf[col], text);
  const staleCheck = (stored) => {
    for (const [col, oldVal] of Object.entries(req.expected ?? {})) {
      if (canon(typesOf[col], stored[col]) !== canon(typesOf[col], oldVal)) throw new HiringError(`"${col}" was changed by someone else. Refresh and try again.`, 409);
    }
  };
  const typedCell = (col) => cellValue(req.typed[col]);
  const needColumns = (tab, cols) => { const m = cols.find((c) => !(c in tab.index)); if (m) throw new HiringError(`The "${tab.title}" tab has no "${m}" column.`, 500); };
  const writeRow = async (tab, row, changes) => {
    // The row must still be exactly as read a moment ago, else someone changed it (or the sheet was sorted) in between.
    const current = await sheets.readRow(tab, row.n);
    if (JSON.stringify(trimRow(current)) !== JSON.stringify(trimRow(row.raw))) throw new HiringError(CONFLICT, 409);
    await sheets.setCells(tab, row.n, changes);
    sheets.invalidate();
  };
  const addHistory = async (snapshot, { candidateId, from, to, reason, source }) => {
    if (!snapshot.historyTitle) { console.error(`HIRING HISTORY NOT WRITTEN: the sheet has no "${HISTORY_TAB}" tab`, candidateId, to); return; }
    const values = { history_id: randomUUID(), candidate_id: candidateId, from_stage: from, to_stage: to, changed_at: stamp, changed_by: by, reason: reason || '', source };
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await sheets.appendHistory(snapshot.historyTitle, values); return; } catch (err) {
        if (attempt === 1) console.error('HIRING HISTORY NOT WRITTEN:', err?.message || err, JSON.stringify(values));
      }
    }
  };

  const snapshot = await sheets.read({ fresh: true });
  const tab = tabOf(snapshot, req.type);
  const candidates = req.type === 'hiring' ? tab : tabOf(snapshot, 'hiring');
  const withId = (t, id) => t.rows.filter((r) => shown(r.data.candidate_id).trim() === id);

  if (req.type === 'hiring') {
    if (req.action === 'append') {
      const given = Boolean(req.candidateId);
      const ids = () => candidates.rows.map((r) => r.data.candidate_id);
      let id = given ? req.candidateId : nextCandidateId(ids());
      if (given && withId(tab, id).length) throw new HiringError('A record with this reference already exists. Please try again.', 409);
      needColumns(tab, Object.keys(req.typed));
      const rowOf = (cid) => ({ candidate_id: cid, ...Object.fromEntries(Object.keys(req.typed).map((c) => [c, typedCell(c)])), ...stampCells(tab) });
      const n = await sheets.appendRow(tab, rowOf(id));
      for (let attempt = 1; ; attempt++) {
        const fresh = tabOf(await sheets.read({ fresh: true }), 'hiring');
        const same = withId(fresh, id);
        if (same.length <= 1 || same[0].n === n) break; // we are the first with this id
        if (given || attempt >= ID_ATTEMPTS) { await sheets.clearRow(tab, n); sheets.invalidate(); throw new HiringError(given ? 'A record with this reference already exists. Please try again.' : 'Could not find a free candidate id. Please try again.', 409); }
        id = nextCandidateId(fresh.rows.map((r) => r.data.candidate_id));
        await sheets.setCells(tab, n, { candidate_id: id });
      }
      sheets.invalidate();
      const about = ['role', 'stage', 'city', 'source'].filter((c) => req.values[c]).map((c) => `${c}: ${req.values[c]}`).join(', ');
      const stage = shown(req.values.stage).trim();
      if (stage) await addHistory(snapshot, { candidateId: id, from: '', to: stage, source: 'manual' });
      return {
        changed: true, summary: { id, created: true },
        log: [entry(spec, by, id, `Added candidate ${req.values.name || id}${about ? ` (${about})` : ''}`, { field: 'row', op: 'ADD', newValue: { name: req.values.name ?? '', role: req.values.role ?? '', stage: req.values.stage ?? '' } })],
      };
    }

    const id = req.candidateId;
    const found = withId(tab, id);
    if (found.length === 0) throw new HiringError('Candidate not found. Refresh the page and try again.', 404);
    if (found.length > 1) throw new HiringError('This candidate appears more than once in the sheet; remove the duplicate row before editing.', 409);
    const row = found[0];
    const stored = row.data;
    staleCheck(stored);
    // While one of the candidate's interviews or screening calls is still Scheduled / Rescheduled the stage can not be changed by
    // hand. Writes of the interview- and screening-driven stages (what the dashboard derives) are always fine.
    if (Object.hasOwn(req.values, 'stage')) {
      const next = req.values.stage.trim().toLowerCase();
      if (next !== low(stored.stage) && !INTERVIEW_DRIVEN_STAGE.test(next)) {
        const pending = (key) => (snapshot.tabs[key]?.rows ?? []).some((r) => shown(r.data.candidate_id).trim() === id && ['scheduled', 'rescheduled'].includes(low(r.data.status)));
        const kind = pending('interview_details') ? 'interview' : pending('screening_calls') ? 'screening call' : null;
        if (kind) throw new HiringError(`${kind === 'interview' ? 'An' : 'A'} ${kind} is scheduled for this candidate and is still pending. Update its status or result first, then change the stage.`, 409);
      }
    }
    if (Object.hasOwn(req.values, 'stage') || Object.hasOwn(req.values, 'joining_date')) {
      const problem = joiningDateProblem({ stage: req.values.stage ?? stored.stage, joiningDate: req.values.joining_date ?? stored.joining_date, checkFormat: Object.hasOwn(req.values, 'joining_date') });
      if (problem) throw new HiringError(problem);
    }
    const changedCols = Object.keys(req.values).filter((col) => differs(stored, col, req.values[col]));
    if (!changedCols.length) return { changed: false, summary: { id, unchanged: true }, log: [] };
    needColumns(tab, changedCols);
    await writeRow(tab, row, { ...Object.fromEntries(changedCols.map((c) => [c, typedCell(c)])), ...stampCells(tab) });
    if (changedCols.includes('stage')) {
      const reason = shown(req.values.rejection_reason ?? stored.rejection_reason).trim();
      await addHistory(snapshot, {
        candidateId: id, from: shown(stored.stage), to: req.values.stage.trim(), source: INTERVIEW_DRIVEN_STAGE.test(low(req.values.stage)) ? 'auto' : 'manual',
        reason: low(req.values.stage) === 'rejected' ? reason : '',
      });
    }
    return {
      changed: true, summary: { id, updated: true },
      log: changedCols.map((col) => entry(spec, by, id, `Candidate ${shown(stored.name) || id}: ${col} ${shown(stored[col]) || '(none)'} -> ${req.values[col] || '(none)'}`, { field: col, oldValue: shown(stored[col]), newValue: req.values[col] })),
    };
  }

  // interview_details / screening_calls: the candidate must exist (also gives the name for the change log)
  const noCol = spec.key[1];
  const noun = req.type === 'interview_details' ? 'Round' : 'Call';
  const parent = withId(candidates, req.candidateId)[0];
  if (!parent) throw new HiringError('Candidate not found. Refresh the page and try again.', 404);
  const name = shown(parent.data.name) || req.candidateId;
  const entityId = `${req.candidateId}#${req.no}`;
  const matches = (t) => withId(t, req.candidateId).filter((r) => Number(r.data[noCol]) === req.no);
  const rows = matches(tab);

  if (req.action === 'append') {
    if (rows.length > 0) throw new HiringError(`${noun} ${req.no} already exists for this candidate.`, 409);
    needColumns(tab, Object.keys(req.typed));
    const n = await sheets.appendRow(tab, { candidate_id: req.candidateId, [noCol]: req.no, ...Object.fromEntries(Object.keys(req.typed).map((c) => [c, typedCell(c)])), ...stampCells(tab) });
    const fresh = tabOf(await sheets.read({ fresh: true }), req.type);
    const same = matches(fresh);
    if (same.length > 1 && same[0].n !== n) { await sheets.clearRow(tab, n); sheets.invalidate(); throw new HiringError(`${noun} ${req.no} already exists for this candidate.`, 409); }
    sheets.invalidate();
    const when = [req.values.interview_date ?? req.values.call_date, req.values.interview_time ?? req.values.call_time].filter(Boolean).join(' ');
    const about = (req.type === 'interview_details' ? [req.values.round_name, when, req.values.interviewer, req.values.status] : [when, req.values.caller, req.values.status]).filter(Boolean).join(', ');
    return {
      changed: true, summary: { id: entityId, created: true },
      log: [entry(spec, by, entityId, `Added ${noun.toLowerCase()} ${req.no} for ${name}${about ? `: ${about}` : ''}`, { field: 'row', op: 'ADD', newValue: { candidate_id: req.candidateId, [noCol]: req.no, status: req.values.status } })],
    };
  }

  if (rows.length === 0) throw new HiringError(`${noun} ${req.no} not found for this candidate.`, 404);
  if (rows.length > 1) throw new HiringError(`${noun} ${req.no} appears more than once for this candidate; remove the duplicate row first.`, 409);
  const row = rows[0];
  const stored = row.data;
  staleCheck(stored);
  // Consistency is checked on the final state; older hand-typed values in other columns never block an unrelated edit.
  const resultCol = req.type === 'interview_details' ? 'result' : 'outcome';
  const finalStatus = req.values.status ?? shown(stored.status);
  const finalResult = req.values[resultCol] ?? shown(stored[resultCol]);
  if (finalResult && finalStatus !== 'Completed') {
    throw new HiringError(`${req.type === 'interview_details' ? 'A result' : 'An outcome'} can only be set when the ${req.type === 'interview_details' ? 'round' : 'call'} is Completed.`);
  }
  const changedCols = Object.keys(req.values).filter((col) => differs(stored, col, req.values[col]));
  if (!changedCols.length) return { changed: false, summary: { id: entityId, unchanged: true }, log: [] };
  needColumns(tab, changedCols);
  await writeRow(tab, row, { ...Object.fromEntries(changedCols.map((c) => [c, typedCell(c)])), ...stampCells(tab) });
  return {
    changed: true, summary: { id: entityId, updated: true },
    log: changedCols.map((col) => entry(spec, by, entityId, `${noun} ${req.no} of ${name}: ${col} ${shown(stored[col]) || '(none)'} -> ${req.values[col] || '(none)'}`, { field: col, oldValue: shown(stored[col]), newValue: req.values[col] })),
  };
}
