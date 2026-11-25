/**
 * GET /api/hubs/data   (Advisors dashboard, Hubs page)
 *
 * Reads the hubs and the advisor-to-hub rows from the Advisor Utilization dataset (BQ_UTILIZATION_DATASET) straight
 * from BigQuery (tabledata.list, no SQL, needs only BigQuery Data Viewer) and answers { hubs, advisors }, each a list
 * of { column: value } rows (every value a string), with only the columns the page uses (no phone numbers).
 * Table names are fixed here, never client input. Needs the
 * `advisor` dashboard permission; changing anything needs `hubs_edit` (see save.js).
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { toHttpError } from '../_lib/google.js';
import { tableUrl, getSchema, readRawRows } from '../_lib/bigquery.js';
import { convertCell } from '../advisor/data.js';

/** Answer key -> { table in the dataset, the columns sent }. */
export const HUB_TABLES = {
  hubs: { table: 'hubs', columns: ['hub_id', 'hub_name', 'city', 'is_active'] },
  advisors: { table: 'advisors', columns: ['technician_id', 'advisor_name', 'hub_id', 'valid_from', 'valid_to'] },
};

export default async function handler(req, res) {
  if (!(await guard(req, res, 'advisor'))) return;

  const { BQ_PROJECT_ID, BQ_UTILIZATION_DATASET } = process.env;
  if (!BQ_PROJECT_ID || !BQ_UTILIZATION_DATASET) return send(res, 500, { error: 'Hub Management is not configured on the server.' });

  try {
    const entries = await Promise.all(Object.entries(HUB_TABLES).map(async ([key, { table, columns }]) => {
      const url = tableUrl(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET, table);
      const fields = await getSchema(url, `${key} table`);
      const raw = await readRawRows(url, `${key} table`);
      return [key, raw.map((cells) => Object.fromEntries(fields.flatMap((field, i) => (columns.includes(field.name) ? [[field.name, convertCell(field, cells[i])]] : []))))];
    }));
    return send(res, 200, Object.fromEntries(entries));
  } catch (err) {
    const [status, error] = toHttpError(err);
    return send(res, status, { error });
  }
}
