/**
 * GET /api/hubs/data   (Hub Management dashboard)
 *
 * Reads the hubs and the advisor-to-hub rows from the Advisor Utilization dataset (BQ_UTILIZATION_DATASET) straight
 * from BigQuery (tabledata.list, no SQL, needs only BigQuery Data Viewer) and answers { hubs, advisors }, each a list
 * of { column: value } rows (every value a string), with only the columns the page uses (no phone numbers).
 * Table names are fixed here, never client input. Needs the
 * `hubs` dashboard permission; changing anything needs `hubs_edit` (see save.js). The finished stays (valid_to set: the
 * history of hub moves) are sent only to accounts with `hubs_edit`; everyone else gets just the current stays.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { toHttpError } from '../_lib/google.js';
import { tableUrl, getSchema, readRawRows } from '../_lib/bigquery.js';
import { convertCell } from '../advisor/data.js';
import { getEffectiveDashboards } from '../_lib/access.js';

/** The advisor rows this account may see: all stays with the edit permission, else only the open (current) ones. */
export const visibleStays = (rows, canSeeHistory) => (canSeeHistory ? rows : rows.filter((r) => r.valid_to === '' || r.valid_to == null));

/** Answer key -> { table in the dataset, the columns sent }. */
export const HUB_TABLES = {
  hubs: { table: 'hubs', columns: ['hub_id', 'hub_name', 'city', 'is_active'] },
  advisors: { table: 'advisors', columns: ['technician_id', 'advisor_name', 'hub_id', 'valid_from', 'valid_to'] },
};

export default async function handler(req, res) {
  const claims = await guard(req, res, 'hubs');
  if (!claims) return;

  const { BQ_PROJECT_ID, BQ_UTILIZATION_DATASET } = process.env;
  if (!BQ_PROJECT_ID || !BQ_UTILIZATION_DATASET) return send(res, 500, { error: 'Hub Management is not configured on the server.' });

  try {
    const entries = await Promise.all(Object.entries(HUB_TABLES).map(async ([key, { table, columns }]) => {
      const url = tableUrl(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET, table);
      const fields = await getSchema(url, `${key} table`);
      const raw = await readRawRows(url, `${key} table`);
      return [key, raw.map((cells) => Object.fromEntries(fields.flatMap((field, i) => (columns.includes(field.name) ? [[field.name, convertCell(field, cells[i])]] : []))))];
    }));
    const out = Object.fromEntries(entries);
    const canSeeHistory = (await getEffectiveDashboards(claims.email, process.env)).includes('hubs_edit');
    out.advisors = visibleStays(out.advisors, canSeeHistory);
    return send(res, 200, out);
  } catch (err) {
    const [status, error] = toHttpError(err);
    return send(res, status, { error });
  }
}
