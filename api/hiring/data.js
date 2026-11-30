/**
 * GET /api/hiring/data   (Hiring dashboard)
 *
 * Reads the five Hiring tables from the Hiring dataset (BQ_HIRING_DATASET) straight from BigQuery (tabledata.list, no SQL,
 * needs only BigQuery Data Viewer) and answers { version, hiring, positions, candidate_info, interview_details, screening_calls },
 * each table a list of { column: value } rows (every value a string, empty when not set). Table and column names are fixed in
 * api/_lib/hiring.js, never client input. The candidates table is required; another table that cannot be read comes back as null.
 *
 * `version` says what the tables looked like (the last-modified time of each). GET /api/hiring/data?version=1 answers just
 * { version }: a metadata call that costs nothing, which the page asks every minute and only reads the tables again when it changed.
 * The same time is part of the cache key of each table's rows, so a changed table is read again at once on every server instance.
 * Needs the `hiring` dashboard permission; changing anything needs `hiring_edit` (see save.js).
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { toHttpError } from '../_lib/google.js';
import { tableUrl, getSchema, getTableMeta, readRawRows, rowCache } from '../_lib/bigquery.js';
import { convertCell } from '../advisor/data.js';
import { HIRING_TABLES } from '../_lib/hiring.js';

const lastKeys = new Map(); // table url -> the cache key of its latest read, so an outdated read is dropped and the cache does not grow

export default async function handler(req, res) {
  if (!(await guard(req, res, 'hiring'))) return;

  const { BQ_PROJECT_ID, BQ_HIRING_DATASET } = process.env;
  if (!BQ_PROJECT_ID || !BQ_HIRING_DATASET) return send(res, 500, { error: 'The Hiring dashboard is not configured on the server.' });

  try {
    const urlOf = ({ table }) => tableUrl(BQ_PROJECT_ID, BQ_HIRING_DATASET, table);
    // When each table last changed (null for one that does not exist or cannot be read).
    const metas = Object.fromEntries(await Promise.all(Object.entries(HIRING_TABLES).map(async ([key, spec]) => {
      try {
        return [key, await getTableMeta(urlOf(spec), `${key} table`)];
      } catch (err) {
        if (key === 'hiring') throw err;
        return [key, null];
      }
    })));
    const version = Object.keys(HIRING_TABLES).map((key) => `${metas[key]?.lastModifiedTime ?? '0'}:${metas[key]?.numRows ?? '0'}`).join('|');
    if (String(req.query?.version ?? '') === '1') return send(res, 200, { version });

    const read = async (key, spec) => {
      const url = urlOf(spec);
      const cacheKey = `${url}@${metas[key]?.lastModifiedTime ?? ''}`;
      const previous = lastKeys.get(url);
      if (previous && previous !== cacheKey) rowCache.clear(previous);
      lastKeys.set(url, cacheKey);
      const fields = await getSchema(url, `${key} table`);
      const raw = await readRawRows(url, `${key} table`, cacheKey);
      return raw.map((cells) => Object.fromEntries(fields.flatMap((field, i) => (spec.columns.includes(field.name) ? [[field.name, convertCell(field, cells[i])]] : []))));
    };
    // The candidates table is required. The others are optional, as in the original dashboard: one that cannot be read comes back
    // as null and the page works without it (openings show "-", no candidate details, stages as stored, no screening calls).
    const entries = await Promise.all(Object.entries(HIRING_TABLES).map(async ([key, spec]) => {
      if (key === 'hiring') return [key, await read(key, spec)];
      try {
        return [key, await read(key, spec)];
      } catch (err) {
        console.warn(`Hiring: could not read the ${key} table:`, err?.message || err);
        return [key, null];
      }
    }));
    return send(res, 200, { version, ...Object.fromEntries(entries) });
  } catch (err) {
    const [status, error] = toHttpError(err);
    return send(res, status, { error });
  }
}
