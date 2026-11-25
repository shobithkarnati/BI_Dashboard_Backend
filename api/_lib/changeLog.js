/**
 * The change log: one BigQuery table (BQ_CHANGE_LOG_TABLE, "dataset.table", default dashboard_data.change_logs) that records
 * every change made through the dashboard. It has exactly the columns of pricing_control.change_log (the Product Management
 * history), so everything is in one shape:
 *
 *   change_id, batch_id          one row per value changed; rows saved together share a batch_id
 *   entity_type, entity_id       what was changed: ppgm, vehicle ... (products), hub, advisor, package, shift_settings,
 *                                incentive_rates, user ...
 *   field, old_value, new_value  which value, from what, to what ('row' with op ADD / DELETE for a whole row)
 *   start_at, end_at             when it takes effect (a move or a price schedule); start_at is the save time otherwise
 *   status, reverted_by/at       ACTIVE, or REVERTED once undone (Product Management only)
 *   label, reason                what the change was, in words; why (optional)
 *   changed_by, changed_at       who and when
 *   op                           SET, ADD or DELETE
 *
 * Product Management changes are copied from pricing_control.change_log right after they are saved there (same rows,
 * same ids), and an undo is copied the same way. Hubs, advisors, Advisor Utilization and Admin changes are written here
 * directly. The log is written after the change itself has been saved: a log that cannot be written never undoes or blocks a
 * change, but it is reported loudly in the server log. Every entry is also printed as a CHANGE LOG line, so changes can be
 * followed during development. Create the table with docs/change-logs-setup.sql.
 */

import { randomUUID } from 'node:crypto';
import { createBigQuery } from './products/engine/bq.js';

export const DEFAULT_CHANGE_LOG_TABLE = 'dashboard_data.change_logs';
export const COLUMNS = ['change_id', 'batch_id', 'entity_type', 'entity_id', 'field', 'old_value', 'new_value', 'start_at', 'end_at',
  'status', 'label', 'reason', 'changed_by', 'changed_at', 'reverted_by', 'reverted_at', 'op'];
const NAME_RE = /^[A-Za-z0-9_-]+$/;
const TABLE_RE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const OPS = new Set(['SET', 'ADD', 'DELETE']);
const CHUNK = 100; // rows per INSERT

/** The fully quoted table name, or throws when the project or the setting is not a plain name. */
export function changeLogTable(project, ref = DEFAULT_CHANGE_LOG_TABLE) {
  const m = TABLE_RE.exec(String(ref || DEFAULT_CHANGE_LOG_TABLE));
  if (!NAME_RE.test(String(project)) || !m) throw new Error('The change log is not set up correctly on the server.');
  return `\`${project}.${m[1]}.${m[2]}\``;
}

/** The Product Management history table, `pricing_control.change_log` (PRICING_CTL_DATASET when set). */
export function productHistoryTable(project, env = process.env) {
  const dataset = env.PRICING_CTL_DATASET || 'pricing_control';
  if (!NAME_RE.test(String(project)) || !NAME_RE.test(dataset)) throw new Error('The change log is not set up correctly on the server.');
  return `\`${project}.${dataset}.change_log\``;
}

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const value = (v) => {
  if (v === undefined || v === null) return '';
  return (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 2000);
};

/** A date (yyyy-mm-dd, India time) or a time as the ISO text BigQuery reads, or '' (then the save time is used). */
function startText(v) {
  if (!v) return '';
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00+05:30` : s;
}

/**
 * One entry as the values that go in the table. An entry is
 * { by, label, entityType, entityId, field?, op?, oldValue?, newValue?, startAt?, reason? }.
 */
export function cleanEntry(entry) {
  const op = String(entry.op || 'SET').toUpperCase();
  return {
    by: text(entry.by || 'unknown', 120),
    entity_type: text(entry.entityType, 60),
    entity_id: text(entry.entityId, 120),
    field: text(entry.field || 'row', 60),
    old_value: value(entry.oldValue),
    new_value: value(entry.newValue),
    start_at: startText(entry.startAt),
    label: text(entry.label, 500),
    reason: text(entry.reason, 500),
    op: OPS.has(op) ? op : 'SET',
  };
}

/** The INSERT for up to CHUNK cleaned entries saved together as one batch: { sql, params }. */
export function insertStatement(table, rows, batchId) {
  const params = { batch_id: batchId };
  const values = rows.map((r, i) => {
    for (const [k, v] of Object.entries(r)) params[`${k}${i}`] = v;
    return `(GENERATE_UUID(), @batch_id, @entity_type${i}, @entity_id${i}, @field${i}, NULLIF(@old_value${i}, ''), NULLIF(@new_value${i}, ''), `
      + `COALESCE(SAFE_CAST(NULLIF(@start_at${i}, '') AS TIMESTAMP), CURRENT_TIMESTAMP()), CAST(NULL AS TIMESTAMP), 'ACTIVE', @label${i}, NULLIF(@reason${i}, ''), `
      + `@by${i}, CURRENT_TIMESTAMP(), CAST(NULL AS STRING), CAST(NULL AS TIMESTAMP), @op${i})`;
  });
  return { sql: `INSERT INTO ${table} (${COLUMNS.join(', ')})\nVALUES ${values.join(',\n')}`, params };
}

const show = (e) => {
  if (process.env.NODE_ENV === 'test') return;
  const entity = [e.entityType, e.entityId].filter(Boolean).join(':');
  console.log(`CHANGE LOG ${JSON.stringify({ by: e.by, entity: entity || undefined, field: e.field, op: e.op, label: e.label })}`);
};

/**
 * Writes the entries of one save to the change log as one batch. Never throws.
 * Answers true when everything was written (also true for nothing to write), false otherwise.
 */
export async function logChanges(entries, { env = process.env, bigQuery = createBigQuery, newId = randomUUID } = {}) {
  const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  if (!list.length) return true;
  list.forEach(show);
  try {
    if (!env.BQ_PROJECT_ID) return false; // not configured (local runs and tests)
    const table = changeLogTable(env.BQ_PROJECT_ID, env.BQ_CHANGE_LOG_TABLE);
    const { dml } = bigQuery({ project: env.BQ_PROJECT_ID });
    const rows = list.map(cleanEntry);
    const batchId = newId();
    for (let i = 0; i < rows.length; i += CHUNK) {
      const { sql, params } = insertStatement(table, rows.slice(i, i + CHUNK), batchId);
      await dml(sql, params);
    }
    return true;
  } catch (err) {
    console.error(`CHANGE LOG WRITE FAILED (${list[0].label || list[0].field} by ${list[0].by}, ${list.length} entr${list.length === 1 ? 'y' : 'ies'}):`, err?.message || err);
    return false;
  }
}

export const logChange = (entry, deps) => logChanges([entry], deps);

/** Copies the rows of one saved Product Management batch from pricing_control.change_log (ones already copied are skipped). */
export function copyBatchStatement(project, env, batchId) {
  const log = changeLogTable(project, env.BQ_CHANGE_LOG_TABLE);
  const cols = COLUMNS.join(', ');
  return {
    sql: `INSERT INTO ${log} (${cols})
SELECT ${cols} FROM ${productHistoryTable(project, env)} s
WHERE s.batch_id = @batch_id AND s.change_id NOT IN (SELECT change_id FROM ${log} WHERE batch_id = @batch_id)`,
    params: { batch_id: batchId },
  };
}

/** Copies an undo (status, who and when) of one Product Management batch from pricing_control.change_log. */
export function copyUndoStatement(project, env, batchId) {
  const log = changeLogTable(project, env.BQ_CHANGE_LOG_TABLE);
  return {
    sql: `UPDATE ${log} t SET status = s.status, reverted_by = s.reverted_by, reverted_at = s.reverted_at
FROM ${productHistoryTable(project, env)} s
WHERE t.batch_id = @batch_id AND t.change_id = s.change_id`,
    params: { batch_id: batchId },
  };
}

/**
 * Mirrors a Product Management batch into the change log: `what` is 'saved' (copy the new rows) or 'undone' (copy the new
 * status). Never throws; answers true when it worked.
 */
export async function mirrorProductBatch(batchId, what, { env = process.env, bigQuery = createBigQuery } = {}) {
  try {
    if (!env.BQ_PROJECT_ID) return false;
    const { dml } = bigQuery({ project: env.BQ_PROJECT_ID });
    const { sql, params } = (what === 'undone' ? copyUndoStatement : copyBatchStatement)(env.BQ_PROJECT_ID, env, batchId);
    const rows = await dml(sql, params);
    if (process.env.NODE_ENV !== 'test') console.log(`CHANGE LOG ${JSON.stringify({ products: what, batchId, rows })}`);
    return true;
  } catch (err) {
    console.error(`CHANGE LOG WRITE FAILED (products batch ${batchId} ${what}):`, err?.message || err);
    return false;
  }
}
