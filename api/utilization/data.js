/**
 * GET /api/utilization/data   (Advisor Utilization dashboard)
 *
 * Reads the tables of the Advisor Utilization dataset straight from BigQuery (tabledata.list, no SQL,
 * needs only BigQuery Data Viewer) and answers { advisors, hubs, bookings, packages, packageBands,
 * shiftSettings, incentiveRates, attendance }, each a list of { column: value } rows (every value a string).
 * The project comes from BQ_PROJECT_ID, the dataset from BQ_UTILIZATION_DATASET; table names are fixed
 * here, never client input. Needs the `utilization` dashboard permission.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { toHttpError } from '../_lib/google.js';
import { tableUrl, getSchema, readRawRows } from '../_lib/bigquery.js';
import { convertCell } from '../advisor/data.js';

/** Answer key -> table name in the dataset. */
export const UTILIZATION_TABLES = {
  advisors: 'advisors',
  hubs: 'hubs',
  bookings: 'advisor_Utilization_bookings',
  packages: 'all_packages',
  packageBands: 'package_bands',
  shiftSettings: 'shift_settings',
  incentiveRates: 'incentive_rates',
  attendance: 'advisor_attendance',
};

/** Tables the page can do without: until they are created the answer holds an empty list. */
const OPTIONAL = new Set(['attendance']);

export default async function handler(req, res) {
  if (!(await guard(req, res, 'utilization'))) return;

  const { BQ_PROJECT_ID, BQ_UTILIZATION_DATASET } = process.env;
  if (!BQ_PROJECT_ID || !BQ_UTILIZATION_DATASET) {
    return send(res, 500, { error: 'The Advisor Utilization data is not configured on the server.' });
  }

  try {
    const entries = await Promise.all(Object.entries(UTILIZATION_TABLES).map(async ([key, table]) => {
      try {
      const url = tableUrl(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET, table);
      const fields = await getSchema(url, `${key} table`);
      const raw = await readRawRows(url, `${key} table`);
      const rows = raw.map((cells) => Object.fromEntries(fields.map((field, i) => [field.name, convertCell(field, cells[i])])));
      return [key, rows];
      } catch (err) {
        if (!OPTIONAL.has(key)) throw err;
        console.error(`Optional table ${table} could not be read:`, err?.message || err);
        return [key, []];
      }
    }));
    return send(res, 200, Object.fromEntries(entries));
  } catch (err) {
    const [status, error] = toHttpError(err);
    return send(res, status, { error });
  }
}
