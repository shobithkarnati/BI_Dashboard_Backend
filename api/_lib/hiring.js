/**
 * Hiring dashboard (POST /api/hiring/save): candidates, their interview rounds and their screening calls. They live in the Hiring
 * dataset (BQ_HIRING_DATASET), created with docs/hiring-setup.sql, one table for each tab of the original hiring sheet, with real
 * column types (dates are DATE, ages and CTCs INT64, experience and scores FLOAT64; the rest is text):
 *
 *   candidates              one row per candidate, key candidate_id
 *   interview_details       one row per candidate per interview round, key candidate_id + round_no
 *   screening_calls         one row per candidate per screening call (the phone calls before any interview), key candidate_id + call_no
 *   candidate_stage_history one row per stage change of a candidate (from, to, when, by, why): written by this module, never edited
 *   open_positions          role + open_positions: the vacancies; also decides the role tabs (read only here)
 *   candidate_information   employment and education details per candidate_id (read only here)
 *
 * The request (the page sends and reads every value as text; the types are applied here):
 *   { type: 'hiring', action: 'append', record: { name, role, stage, ... } }          candidate_id is made here (HC-0001, HC-0002 ...)
 *   { type: 'hiring', action: 'update', key: 'HC-0001', changes: { stage: 'Selected', joining_date: '2026-12-01' }, expected?: { stage: 'Shortlisted' } }
 *   { type: 'interview_details', action: 'append' | 'update', record | key + changes: { candidate_id, round_no, round_name, ... } }
 *   { type: 'screening_calls',   action: 'append' | 'update', record | key + changes: { candidate_id, call_no, call_date, ... } }
 * `expected` holds the values the page last saw: if someone changed them meanwhile the save is refused (409). There is no delete.
 * Every value is checked here and goes in as a query parameter, never into the SQL text. Every write also sets updated_at and
 * updated_by, and an edit only goes through if the row is still the one that was read (its updated_at is the guard). Each plan carries
 * `log` entries for the change log (api/_lib/changeLog.js) and `after` statements (the stage history row), run once the save has gone through.
 */

import { randomUUID } from 'node:crypto';

export class HiringError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const MAX_FIELDS = 20;
const MAX_VALUE_LENGTH = 1000;
const MAX_ROUND_NO = 20;
const MAX_CALL_NO = 20;
const NAME_OK = /^[A-Za-z0-9_.-]+$/;
const KEY_OK = /^[A-Za-z0-9_.\-/ ]{1,40}$/;

/** The editable columns of each table with their BigQuery type (the key columns are not listed). */
const COLUMN_TYPES = {
  hiring: {
    name: 'STRING', phone_number: 'STRING', email: 'STRING', role: 'STRING', age: 'INT64', city: 'STRING', source: 'STRING', experience: 'FLOAT64',
    recruiter: 'STRING', applied_date: 'DATE', stage: 'STRING', stage_updated_date: 'DATE', interview_date: 'DATE', offer_status: 'STRING',
    expected_ctc: 'INT64', offered_ctc: 'INT64', joining_date: 'DATE', rejection_reason: 'STRING', notes: 'STRING',
  },
  interview_details: {
    round_name: 'STRING', interview_date: 'DATE', interview_time: 'STRING', interviewer: 'STRING', mode: 'STRING', status: 'STRING', result: 'STRING',
    technical_score: 'FLOAT64', communication_score: 'FLOAT64', feedback: 'STRING', is_final_round: 'STRING',
  },
  screening_calls: {
    call_date: 'DATE', call_time: 'STRING', caller: 'STRING', mode: 'STRING', status: 'STRING', outcome: 'STRING', notes: 'STRING',
  },
};
const KEY_TYPES = { candidate_id: 'STRING', round_no: 'INT64', call_no: 'INT64' };

/** What each editable kind of record is: table, key columns, the ONLY columns the dashboard may edit, the change-log entity. */
export const SPEC = {
  hiring: { table: 'candidates', key: ['candidate_id'], entity: 'hiring_candidate', editable: Object.keys(COLUMN_TYPES.hiring) },
  interview_details: { table: 'interview_details', key: ['candidate_id', 'round_no'], entity: 'hiring_interview', editable: Object.keys(COLUMN_TYPES.interview_details) },
  screening_calls: { table: 'screening_calls', key: ['candidate_id', 'call_no'], entity: 'hiring_call', editable: Object.keys(COLUMN_TYPES.screening_calls) },
};

/** The tables the page reads (answer key -> table and columns). updated_at / updated_by are for people and reports, not for the page. */
export const HIRING_TABLES = {
  hiring: { table: SPEC.hiring.table, columns: [...SPEC.hiring.key, ...SPEC.hiring.editable] },
  positions: { table: 'open_positions', columns: ['role', 'open_positions'] },
  candidate_info: {
    table: 'candidate_information',
    columns: [
      'candidate_id', 'curr_company_name', 'curr_company_designation', 'notice_period_availability_to_join', 'under_graduation_degree',
      'ug_university_institute_name', 'pg_specialization', 'pg_university_institute_name', 'doctorate_specialization', 'doctorate_university_institute_name',
    ],
  },
  interview_details: { table: SPEC.interview_details.table, columns: [...SPEC.interview_details.key, ...SPEC.interview_details.editable] },
  screening_calls: { table: SPEC.screening_calls.table, columns: [...SPEC.screening_calls.key, ...SPEC.screening_calls.editable] },
};

const CHOICES = {
  interview_details: {
    status: ['Scheduled', 'Completed', 'Rescheduled', 'Cancelled', 'No Show'],
    mode: ['In Person', 'Video Call', 'Phone Call'],
    result: ['Passed', 'Failed', 'On Hold'],
  },
  screening_calls: {
    status: ['Scheduled', 'Completed', 'Rescheduled', 'Cancelled', 'No Answer'],
    mode: ['Phone Call', 'WhatsApp Call', 'Video Call'],
    outcome: ['Interested', 'Not Interested', 'Call Back Later'],
  },
};

// Stage values that come from the interview rows or screening calls themselves (see the frontend's utils/stages/stages.js).
const INTERVIEW_DRIVEN_STAGE = /^(round \d+ interview (scheduled|completed)|interview scheduled|interviewed|interview|screening call \d+ (scheduled|completed))$/;

const shown = (v) => (v === null || v === undefined ? '' : String(v));
const low = (v) => shown(v).trim().toLowerCase();
const VERSION_OF = "IFNULL(FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', updated_at), '')";

function validRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Today's date in India (yyyy-mm-dd). */
export const istToday = (now = Date.now()) => new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);

/** The values as text, or throws: only the allowed columns, 1 to 20 fields, plain values, not too long. */
function cleanValues(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new HiringError('Expected an object of fields.');
  const entries = Object.entries(obj);
  if (entries.length === 0 || entries.length > MAX_FIELDS) throw new HiringError(`Provide 1-${MAX_FIELDS} fields.`);
  const out = {};
  for (const [col, val] of entries) {
    if (!allowed.has(col)) throw new HiringError(`Column "${col}" cannot be edited.`);
    if (val !== null && !['string', 'number', 'boolean'].includes(typeof val)) throw new HiringError(`Invalid value for "${col}".`);
    const str = val === null ? '' : String(val);
    if (str.length > MAX_VALUE_LENGTH) throw new HiringError(`Value for "${col}" is too long.`);
    out[col] = str;
  }
  return out;
}

// ---- types: the page works in text, the tables in real types ----

const LABELS = {
  age: 'Age', experience: 'Experience', applied_date: 'Applied date', stage_updated_date: 'Stage updated date', interview_date: 'Interview date',
  expected_ctc: 'Expected CTC', offered_ctc: 'Offered CTC', joining_date: 'Joining date', technical_score: 'Technical score',
  communication_score: 'Communication score', call_date: 'Call date',
};
const RANGES = { age: [14, 90], experience: [0, 60], expected_ctc: [0, 1_000_000_000], offered_ctc: [0, 1_000_000_000], technical_score: [1, 10], communication_score: [1, 10] };

/** One text value as the column's type: null for empty, a whole number, a number, or a real YYYY-MM-DD date. Throws a message for the page. */
function toTyped(col, type, text) {
  const s = text.trim();
  if (s === '') return null;
  const label = LABELS[col] ?? col;
  const [min, max] = RANGES[col] ?? [-Infinity, Infinity];
  if (type === 'INT64') {
    const n = Number(s.replace(/,/g, ''));
    if (!/^[\d,]+$/.test(s) || !Number.isSafeInteger(n) || n < min || n > max) throw new HiringError(`${label} must be a whole number${Number.isFinite(min) && Number.isFinite(max) ? ` from ${min} to ${max}` : ''}.`);
    return n;
  }
  if (type === 'FLOAT64') {
    const n = Number(s);
    if (!Number.isFinite(n) || n < min || n > max) throw new HiringError(`${label} must be a number${Number.isFinite(min) && Number.isFinite(max) ? ` from ${min} to ${max}` : ''}.`);
    return n;
  }
  if (type === 'DATE') {
    if (!validRealDate(s)) throw new HiringError(`${label} must be a valid date (YYYY-MM-DD).`);
    return s;
  }
  return text;
}

/** A value in one canonical text form, so '3', '3.0' and 3 compare equal, as do '' and null. Lenient: a value that does not parse stays as it is. */
function canon(type, value) {
  const s = shown(value).trim();
  if (s === '') return '';
  if (type === 'INT64' || type === 'FLOAT64') {
    const n = Number(s.replace(/,/g, ''));
    return Number.isFinite(n) ? String(n) : s;
  }
  if (type === 'DATE') return s.slice(0, 10);
  return shown(value);
}

/** Joining date rules. A date being written must be a real YYYY-MM-DD date (checkFormat), and a candidate whose stage is Selected must end up with a joining date. */
function joiningDateProblem({ stage, joiningDate, checkFormat }) {
  const date = shown(joiningDate).trim();
  if (checkFormat && date && !validRealDate(date)) return 'Joining date must be a valid date (YYYY-MM-DD).';
  if (low(stage) === 'selected' && !date) return 'A joining date is required when the stage is Selected.';
  return null;
}

/** Checks the given fields of an interview round or a screening call. Returns an error message or null. */
function fieldProblem(type, values) {
  const choices = CHOICES[type];
  const word = (col) => (col === 'mode' ? 'Mode' : col === 'result' ? 'Result' : 'Outcome');
  for (const [col, v] of Object.entries(values)) {
    if (col === 'status' && !choices.status.includes(v)) return `Status must be one of: ${choices.status.join(', ')}.`;
    if ((col === 'mode' || col === 'result' || col === 'outcome') && v !== '' && !choices[col]?.includes(v)) return `${word(col)} must be one of: ${choices[col].join(', ')}.`;
    if ((col === 'interview_date' || col === 'call_date') && v !== '' && !validRealDate(v)) return `${col === 'call_date' ? 'Call' : 'Interview'} date must be a valid date (YYYY-MM-DD).`;
    if ((col === 'interview_time' || col === 'call_time') && v !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return `${col === 'call_time' ? 'Call' : 'Interview'} time must be HH:MM (24-hour).`;
    if ((col === 'technical_score' || col === 'communication_score') && v !== '') {
      const n = Number(v);
      if (!/^(10(\.0)?|[1-9](\.\d)?)$/.test(v) || !(n >= 1 && n <= 10)) return 'Scores must be between 1 and 10.';
    }
    if (col === 'is_final_round' && v !== '' && !['yes', 'no', 'true', 'false'].includes(v.toLowerCase())) return 'is_final_round must be Yes or No.';
    if (col === 'round_name' && v.trim() === '') return 'A round name is required.';
    if ((col === 'round_name' || col === 'interviewer') && v.length > 80) return `${col === 'round_name' ? 'Round name' : 'Interviewer'} is too long.`;
    if (col === 'caller' && v.length > 80) return 'Caller is too long.';
  }
  return null;
}

/** Reads a whole round / call number: 1 to the maximum. */
function numberOf(type, source) {
  const [column, max] = type === 'interview_details' ? ['round_no', MAX_ROUND_NO] : ['call_no', MAX_CALL_NO];
  const text = shown(source?.[column]).trim();
  if (!/^\d{1,2}$/.test(text) || parseInt(text, 10) < 1 || parseInt(text, 10) > max) throw new HiringError(`${column} must be a whole number from 1 to ${max}.`);
  return parseInt(text, 10);
}

const resultWord = (type) => (type === 'interview_details' ? ['A result', 'round'] : ['An outcome', 'call']);

/** Applies the column types to text values; the first value that does not fit throws. { column: typed value or null }. */
function typedValues(type, values) {
  return Object.fromEntries(Object.entries(values).filter(([col]) => col in COLUMN_TYPES[type]).map(([col, text]) => [col, toTyped(col, COLUMN_TYPES[type][col], text)]));
}

/** Checks the request's shape and values; returns what planHiringSave needs, or throws HiringError. */
export function checkHiringRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HiringError('Nothing to save.');
  const { type, action } = body;
  if (!Object.hasOwn(SPEC, type)) throw new HiringError(`Invalid type. Must be one of: ${Object.keys(SPEC).join(', ')}`);
  if (!['update', 'append'].includes(action)) throw new HiringError('action must be "update" or "append".');
  const editable = new Set(SPEC[type].editable);

  if (type === 'hiring') {
    if (action === 'append') {
      const { candidate_id: given, ...rest } = body.record && typeof body.record === 'object' ? body.record : {};
      // The id is made on the server (HC-0001, HC-0002 ...). One that is sent anyway (an import, an old page) is kept, and refused if taken.
      const candidateId = shown(given).trim();
      if (candidateId && !KEY_OK.test(candidateId)) throw new HiringError('"candidate_id" is not valid.');
      const values = cleanValues(Object.keys(rest).length ? rest : null, editable);
      const joining = joiningDateProblem({ stage: values.stage, joiningDate: values.joining_date, checkFormat: true });
      if (joining) throw new HiringError(joining);
      return { type, action, candidateId: candidateId || null, values, typed: typedValues(type, values) };
    }
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!key) throw new HiringError('key is required.');
    if (!KEY_OK.test(key)) throw new HiringError('key is not valid.');
    const values = cleanValues(body.changes, editable);
    const out = { type, action, candidateId: key, values, typed: typedValues(type, values) };
    if (body.expected) out.expected = cleanValues(body.expected, editable);
    return out;
  }

  // interview_details / screening_calls
  const source = action === 'append' ? body.record : body.key;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new HiringError(action === 'append' ? 'record is required.' : 'key is required.');
  const candidateId = shown(source.candidate_id).trim();
  if (!candidateId) throw new HiringError('candidate_id is required.');
  if (!KEY_OK.test(candidateId)) throw new HiringError('candidate_id is not valid.');
  const no = numberOf(type, source);
  const [Result, noun] = resultWord(type);
  if (action === 'append') {
    const { candidate_id: _id, round_no: _r, call_no: _c, ...fields } = body.record; // eslint-disable-line no-unused-vars
    if (!fields.status) fields.status = 'Scheduled';
    const values = cleanValues(fields, editable);
    if (type === 'interview_details' && !(values.round_name ?? '').trim()) throw new HiringError('A round name is required.');
    const problem = fieldProblem(type, values);
    if (problem) throw new HiringError(problem);
    const outcome = type === 'interview_details' ? values.result : values.outcome;
    if (outcome && values.status !== 'Completed') throw new HiringError(`${Result} can only be set when the ${noun} is Completed.`);
    return { type, action, candidateId, no, values, typed: typedValues(type, values) };
  }
  const values = cleanValues(body.changes, editable);
  const problem = fieldProblem(type, values);
  if (problem) throw new HiringError(problem);
  const out = { type, action, candidateId, no, values, typed: typedValues(type, values) };
  if (body.expected) out.expected = cleanValues(body.expected, editable);
  return out;
}

/** Fully qualified table names for a project and dataset (both checked: they are put in the SQL text). */
export function hiringTables(project, dataset) {
  if (!NAME_OK.test(String(project)) || !NAME_OK.test(String(dataset))) throw new HiringError('The Hiring dashboard is not set up correctly on the server.', 500);
  const name = (table) => `\`${project}.${dataset}.${table}\``;
  return {
    hiring: name(SPEC.hiring.table),
    interview_details: name(SPEC.interview_details.table),
    screening_calls: name(SPEC.screening_calls.table),
    history: name('candidate_stage_history'),
  };
}

/** The next candidate id: one more than the highest number in use, keeping the prefix and the zero padding (HC-0020 -> HC-0021). */
export function nextCandidateId(ids) {
  let best = null;
  for (const id of ids) {
    const m = String(id ?? '').trim().match(/^(.*?)(\d+)$/);
    if (!m) continue;
    const n = parseInt(m[2], 10);
    if (!best || n > best.n) best = { prefix: m[1], n, width: m[2].length };
  }
  return best ? `${best.prefix}${String(best.n + 1).padStart(best.width, '0')}` : 'HC-0001';
}

const none = (summary) => ({ sql: null, params: {}, types: {}, summary, log: [], after: [] });
const CONFLICT = 'Someone else changed this at the same moment. Reload the page and try again.';

/** BigQuery parameter types for the typed (not text) parameters among `typed` (column -> value), named with `prefix`. */
const paramTypes = (table, typed, prefix) => Object.fromEntries(Object.keys(typed).filter((c) => COLUMN_TYPES[table][c] !== 'STRING').map((c) => [`${prefix}${c}`, COLUMN_TYPES[table][c]]));

/**
 * SET a = @v_a, ... plus updated_at / updated_by. It only goes through if the row is still the one that was read: its updated_at
 * (read as text in `_v`) is part of the WHERE, so any change made in between, to any column, is noticed.
 */
function updateStatement(table, name, keyWhere, keyParams, keyTypes, stored, typed, by) {
  const cols = Object.keys(typed);
  const params = { ...keyParams, o_version: shown(stored._v), updated_by: by };
  for (const c of cols) params[`v_${c}`] = typed[c];
  return {
    sql: `UPDATE ${table} SET ${cols.map((c) => `${c} = @v_${c}`).join(', ')}, updated_at = CURRENT_TIMESTAMP(), updated_by = @updated_by WHERE ${keyWhere} AND ${VERSION_OF} = @o_version`,
    params, types: { ...keyTypes, ...paramTypes(name, typed, 'v_') }, expect: 1, conflict: CONFLICT,
  };
}

/** INSERT of one row (key columns + values) with updated_at / updated_by, written only if no row with that key exists yet (`where` finds one). */
function insertStatement(table, name, keyValues, typed, where, whereParams, by, clash) {
  const cols = [...Object.keys(keyValues), ...Object.keys(typed)];
  const params = { updated_by: by, ...whereParams };
  const types = {};
  for (const [c, v] of Object.entries(keyValues)) { params[`v_${c}`] = v; if (KEY_TYPES[c] !== 'STRING') types[`v_${c}`] = KEY_TYPES[c]; }
  for (const [c, v] of Object.entries(typed)) params[`v_${c}`] = v;
  Object.assign(types, paramTypes(name, typed, 'v_'));
  return {
    sql: `INSERT INTO ${table} (${cols.join(', ')}, updated_at, updated_by)
SELECT ${cols.map((c) => `@v_${c}`).join(', ')}, CURRENT_TIMESTAMP(), @updated_by FROM (SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ${where})`,
    params, types, expect: 1, conflict: clash,
  };
}

/** The statement that records one stage change in candidate_stage_history (run after the save went through). */
function historyStatement(tables, { candidateId, from, to, by, reason, source }) {
  return {
    sql: `INSERT INTO ${tables.history} (history_id, candidate_id, from_stage, to_stage, changed_at, changed_by, reason, source)
VALUES (@history_id, @candidate_id, @from_stage, @to_stage, CURRENT_TIMESTAMP(), @changed_by, @reason, @source)`,
    params: { history_id: randomUUID(), candidate_id: candidateId, from_stage: from === '' ? null : from, to_stage: to, changed_by: by, reason: reason ? reason : null, source },
    types: {},
  };
}

/**
 * Checks the request against what the tables hold now and builds the statement.
 * `q(sql, params, types)` reads rows; returns { sql, params, types, expect?, conflict?, regenerate?, summary, log, after } for `dml`
 * (sql is null when nothing changes), or throws HiringError. `regenerate` means a clash was only a taken candidate id: plan again.
 */
export async function planHiringSave(q, tables, req, { by }) {
  const entry = (spec, entityId, label, e) => ({ by, entityType: spec.entity, entityId, label, ...e });
  const candidate = async (id) => (await q(`SELECT * FROM ${tables.hiring} WHERE TRIM(candidate_id) = @id`, { id }))[0] ?? null;
  const typesOf = COLUMN_TYPES[req.type];
  const differs = (stored, col, text) => canon(typesOf[col], stored[col]) !== canon(typesOf[col], text);
  const staleCheck = (stored) => {
    for (const [col, oldVal] of Object.entries(req.expected ?? {})) {
      if (canon(typesOf[col], stored[col]) !== canon(typesOf[col], oldVal)) throw new HiringError(`"${col}" was changed by someone else. Refresh and try again.`, 409);
    }
  };

  if (req.type === 'hiring') {
    const spec = SPEC.hiring;
    if (req.action === 'append') {
      const given = Boolean(req.candidateId);
      const id = given ? req.candidateId : nextCandidateId((await q(`SELECT candidate_id FROM ${tables.hiring}`)).map((r) => r.candidate_id));
      const insert = insertStatement(tables.hiring, 'hiring', { candidate_id: id }, req.typed, 'TRIM(candidate_id) = @k_candidate_id', { k_candidate_id: id }, by, 'A record with this reference already exists. Please try again.');
      const about = ['role', 'stage', 'city', 'source'].filter((c) => req.values[c]).map((c) => `${c}: ${req.values[c]}`).join(', ');
      const stage = shown(req.values.stage).trim();
      return {
        ...insert, regenerate: !given, summary: { id, created: true }, after: stage ? [historyStatement(tables, { candidateId: id, from: '', to: stage, by, reason: '', source: 'manual' })] : [],
        log: [entry(spec, id, `Added candidate ${req.values.name || id}${about ? ` (${about})` : ''}`, { field: 'row', op: 'ADD', newValue: { name: req.values.name ?? '', role: req.values.role ?? '', stage: req.values.stage ?? '' } })],
      };
    }
    const id = req.candidateId;
    const found = await q(`SELECT *, ${VERSION_OF} AS _v FROM ${tables.hiring} WHERE TRIM(candidate_id) = @id`, { id });
    if (found.length === 0) throw new HiringError('Candidate not found. Refresh the page and try again.', 404);
    if (found.length > 1) throw new HiringError('This candidate appears more than once in the table; remove the duplicate row before editing.', 409);
    const stored = found[0];
    staleCheck(stored);
    // While one of the candidate's interviews or screening calls is still Scheduled / Rescheduled the stage can not be changed by
    // hand. Writes of the interview- and screening-driven stages (what the dashboard derives) are always fine.
    if (Object.hasOwn(req.values, 'stage')) {
      const next = req.values.stage.trim().toLowerCase();
      if (next !== low(stored.stage) && !INTERVIEW_DRIVEN_STAGE.test(next)) {
        const pending = async (table) => (await q(`SELECT 1 AS one FROM ${table} WHERE TRIM(candidate_id) = @id AND LOWER(TRIM(status)) IN ('scheduled', 'rescheduled') LIMIT 1`, { id })).length > 0;
        const kind = (await pending(tables.interview_details)) ? 'interview' : (await pending(tables.screening_calls)) ? 'screening call' : null;
        if (kind) throw new HiringError(`${kind === 'interview' ? 'An' : 'A'} ${kind} is scheduled for this candidate and is still pending. Update its status or result first, then change the stage.`, 409);
      }
    }
    if (Object.hasOwn(req.values, 'stage') || Object.hasOwn(req.values, 'joining_date')) {
      const problem = joiningDateProblem({
        stage: req.values.stage ?? stored.stage,
        joiningDate: req.values.joining_date ?? stored.joining_date,
        checkFormat: Object.hasOwn(req.values, 'joining_date'),
      });
      if (problem) throw new HiringError(problem);
    }
    const changedCols = Object.keys(req.values).filter((col) => differs(stored, col, req.values[col]));
    if (!changedCols.length) return none({ id, unchanged: true });
    const typed = Object.fromEntries(changedCols.map((c) => [c, req.typed[c]]));
    const stageChanged = changedCols.includes('stage');
    const reason = shown(req.values.rejection_reason ?? stored.rejection_reason).trim();
    return {
      ...updateStatement(tables.hiring, 'hiring', 'TRIM(candidate_id) = @id', { id }, {}, stored, typed, by), summary: { id, updated: true },
      after: stageChanged ? [historyStatement(tables, {
        candidateId: id, from: shown(stored.stage), to: req.values.stage.trim(), by, source: INTERVIEW_DRIVEN_STAGE.test(low(req.values.stage)) ? 'auto' : 'manual',
        reason: low(req.values.stage) === 'rejected' ? reason : '',
      })] : [],
      log: changedCols.map((col) => entry(spec, id, `Candidate ${shown(stored.name) || id}: ${col} ${shown(stored[col]) || '(none)'} -> ${req.values[col] || '(none)'}`, { field: col, oldValue: shown(stored[col]), newValue: req.values[col] })),
    };
  }

  // interview_details / screening_calls: the candidate must exist (also gives the name for the change log)
  const spec = SPEC[req.type];
  const table = tables[req.type];
  const noCol = spec.key[1];
  const noun = req.type === 'interview_details' ? 'Round' : 'Call';
  const parent = await candidate(req.candidateId);
  if (!parent) throw new HiringError('Candidate not found. Refresh the page and try again.', 404);
  const name = shown(parent.name) || req.candidateId;
  const entityId = `${req.candidateId}#${req.no}`;
  const where = `TRIM(candidate_id) = @id AND ${noCol} = @no`;
  const rows = await q(`SELECT *, ${VERSION_OF} AS _v FROM ${table} WHERE ${where}`, { id: req.candidateId, no: req.no }, { no: 'INT64' });

  if (req.action === 'append') {
    if (rows.length > 0) throw new HiringError(`${noun} ${req.no} already exists for this candidate.`, 409);
    const insert = insertStatement(table, req.type, { candidate_id: req.candidateId, [noCol]: req.no }, req.typed,
      `TRIM(candidate_id) = @k_candidate_id AND ${noCol} = @k_no`, { k_candidate_id: req.candidateId, k_no: req.no }, by, `${noun} ${req.no} already exists for this candidate.`);
    insert.types.k_no = 'INT64';
    const when = [req.values.interview_date ?? req.values.call_date, req.values.interview_time ?? req.values.call_time].filter(Boolean).join(' ');
    const about = (req.type === 'interview_details' ? [req.values.round_name, when, req.values.interviewer, req.values.status] : [when, req.values.caller, req.values.status]).filter(Boolean).join(', ');
    return {
      ...insert, summary: { id: entityId, created: true }, after: [],
      log: [entry(spec, entityId, `Added ${noun.toLowerCase()} ${req.no} for ${name}${about ? `: ${about}` : ''}`, { field: 'row', op: 'ADD', newValue: { candidate_id: req.candidateId, [noCol]: req.no, status: req.values.status } })],
    };
  }

  if (rows.length === 0) throw new HiringError(`${noun} ${req.no} not found for this candidate.`, 404);
  if (rows.length > 1) throw new HiringError(`${noun} ${req.no} appears more than once for this candidate; remove the duplicate row first.`, 409);
  const stored = rows[0];
  staleCheck(stored);
  // Consistency is checked on the final state; older hand-typed values in other columns never block an unrelated edit.
  const resultCol = req.type === 'interview_details' ? 'result' : 'outcome';
  const finalStatus = req.values.status ?? shown(stored.status);
  const finalResult = req.values[resultCol] ?? shown(stored[resultCol]);
  if (finalResult && finalStatus !== 'Completed') {
    const [Result, what] = resultWord(req.type);
    throw new HiringError(`${Result} can only be set when the ${what} is Completed.`);
  }
  const changedCols = Object.keys(req.values).filter((col) => differs(stored, col, req.values[col]));
  if (!changedCols.length) return none({ id: entityId, unchanged: true });
  const typed = Object.fromEntries(changedCols.map((c) => [c, req.typed[c]]));
  return {
    ...updateStatement(table, req.type, where, { id: req.candidateId, no: req.no }, { no: 'INT64' }, stored, typed, by), summary: { id: entityId, updated: true }, after: [],
    log: changedCols.map((col) => entry(spec, entityId, `${noun} ${req.no} of ${name}: ${col} ${shown(stored[col]) || '(none)'} -> ${req.values[col] || '(none)'}`, { field: col, oldValue: shown(stored[col]), newValue: req.values[col] })),
  };
}
