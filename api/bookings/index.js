/**
 * GET /api/bookings[?type=<type>]   (ported from the Bookings Netlify function bookings.js)
 *
 * bookings (default) is read from the BigQuery table BQ_TABLE; test_users | test_service_centers are
 * two tabs of the TEST_DATA_SPREADSHEET_ID Google Sheet. Responds { rows: [{ column: value }] } with
 * every value a string, and only the columns the dashboard uses.
 * past is the Past Bookings page: { bookings: [...], generatedAt } from BQ_LIVE_TABLE (one prepared table, preferred) or else the BQ_LIVE_DATASET dataset (zmater).
 * past-booking&id=<n> is one booking in full for its booking page. live and booking are the old names of these two,
 * kept so a browser still on the previous release keeps working; remove them in a later release.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { toHttpError } from '../_lib/google.js';
import { tableUrl, getSchema, readRawRows, readSheetTab } from '../_lib/bigquery.js';
import { createReadCache } from '../_lib/readCache.js';
import { createBigQuery } from '../_lib/products/engine/bq.js';
import { readPastFromDataset, readPastFromTable, readPastBooking } from '../_lib/pastBookings.js';

const SHEET_SOURCES = {
  test_users: () => ({ spreadsheetId: process.env.TEST_DATA_SPREADSHEET_ID, tab: process.env.TEST_USERS_SHEET_NAME || 'test_users' }),
  test_service_centers: () => ({ spreadsheetId: process.env.TEST_DATA_SPREADSHEET_ID, tab: process.env.TEST_SERVICE_CENTERS_SHEET_NAME || 'test_service_centers' }),
};
const PAST_TYPES = { past: 'past', live: 'past', 'past-booking': 'past-booking', booking: 'past-booking' }; // old name -> new name
const ALL_TYPES = ['bookings', ...Object.keys(PAST_TYPES), ...Object.keys(SHEET_SOURCES)];

// `past` is the Past Bookings page's data (see _lib/pastBookings.js). Shared by everyone for a short time, so
// a page open in several browsers asks BigQuery about once per 30 seconds, not once per browser.
const pastCache = createReadCache({ ttlMs: 30_000 });

/** Answers type=past (old name live). `deps` is injectable for tests. */
export async function sendPast(res, { env = process.env, bigQuery = createBigQuery, cache = pastCache, now = () => Date.now() } = {}) {
  const { BQ_PROJECT_ID, BQ_LIVE_DATASET, BQ_LIVE_TABLE } = env;
  if (!BQ_PROJECT_ID || !(BQ_LIVE_TABLE || BQ_LIVE_DATASET)) return send(res, 404, { error: 'The "past" data source is not configured on the server.' });
  try {
    const { q } = bigQuery({ project: BQ_PROJECT_ID });
    const data = await cache.get('past', () => (BQ_LIVE_TABLE
      ? readPastFromTable({ q, project: BQ_PROJECT_ID, table: BQ_LIVE_TABLE, now: now() })
      : readPastFromDataset({ q, project: BQ_PROJECT_ID, dataset: BQ_LIVE_DATASET, now: now() })));
    return send(res, 200, data);
  } catch (err) {
    console.error('Past bookings failed:', err?.message || err);
    const status = Number(err?.status) || 502;
    return send(res, status >= 400 && status < 600 ? status : 502, { error: status === 502 && /not allowed/i.test(err?.message || '') ? err.message : 'Could not read the past bookings. Please try again.' });
  }
}

/** Answers type=past-booking&id=<n> (old name booking): one booking in full for the booking page (needs BQ_LIVE_TABLE). */
export async function sendPastBooking(res, id, { env = process.env, bigQuery = createBigQuery, now = () => Date.now() } = {}) {
  const { BQ_PROJECT_ID, BQ_LIVE_TABLE } = env;
  if (!BQ_PROJECT_ID || !BQ_LIVE_TABLE) return send(res, 404, { error: 'The "past-booking" data source is not configured on the server.' });
  if (!/^\d{1,12}$/.test(String(id ?? ''))) return send(res, 400, { error: 'Invalid booking id.' });
  try {
    const { q } = bigQuery({ project: BQ_PROJECT_ID });
    const data = await readPastBooking({ q, project: BQ_PROJECT_ID, table: BQ_LIVE_TABLE, id, now: now() });
    return data ? send(res, 200, data) : send(res, 404, { error: 'No booking with that id.' });
  } catch (err) {
    console.error('Booking detail failed:', err?.message || err);
    const status = Number(err?.status) || 502;
    return send(res, status >= 400 && status < 600 ? status : 502, { error: 'Could not read the booking. Please try again.' });
  }
}

// Only the columns the dashboard uses are sent to the browser.
export const COLUMNS = [
  'booking_id', 'booking_date', 'user_id', 'user_name', 'phone_number',
  'vehicle_type', 'vehicle_name', 'body_type', 'package_details_id', 'package_name',
  'fuel_type', 'service_center_id', 'service_center_name', 'booking_type',
  'is_membership_booking', 'is_base_or_Add_on',
  'technician_pickup_type', 'technician_pickup_id', 'technician_pickup_name',
  'technician_drop_type', 'technician_drop_id', 'technician_drop_name',
  'amount_paid', 'cart_amount_paid', 'booking_status', 'reject_reason', 'refund_status', 'refund_amount',
];

/** One BigQuery REST cell (a string or null) to a JSON-friendly string. TIMESTAMP -> ISO-8601. */
export function toPlain(value, type) {
  if (value === null || value === undefined) return '';
  if (type === 'TIMESTAMP') {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
  }
  return String(value);
}

async function readBookings() {
  const { BQ_PROJECT_ID, BQ_DATASET, BQ_TABLE } = process.env;
  const url = tableUrl(BQ_PROJECT_ID, BQ_DATASET, BQ_TABLE);
  const fields = await getSchema(url, 'bookings table');
  const wanted = fields
    .map((field, index) => ({ name: field.name, type: field.type, index }))
    .filter((field) => COLUMNS.includes(field.name));
  const raw = await readRawRows(url, 'bookings table');
  return raw.map((cells) => {
    const row = {};
    COLUMNS.forEach((col) => { row[col] = ''; });
    wanted.forEach(({ name, type, index }) => { row[name] = toPlain(cells[index]?.v, type); });
    return row;
  });
}

// Which Bookings pages may read each type (see the page grants in shared/dashboards.js). The bookings data set feeds
// Overview, Past Bookings (its test-data switch) and Cancelled; the test-data lists need only the dashboard.
const PAGES_OF_TYPE = { bookings: ['root', 'past', 'cancelled'], past: ['past'], 'past-booking': ['past'] };

export default async function handler(req, res) {
  const type = req.query?.type ?? 'bookings';
  const page = typeof type === 'string' ? PAGES_OF_TYPE[PAST_TYPES[type] || type] : undefined;
  if (!(await guard(req, res, 'bookings', page ? { page } : undefined))) return;

  if (typeof type !== 'string' || !ALL_TYPES.includes(type)) {
    return send(res, 400, { error: `Invalid type. Must be one of: ${ALL_TYPES.join(', ')}` });
  }

  if (PAST_TYPES[type] === 'past') return sendPast(res);
  if (PAST_TYPES[type] === 'past-booking') return sendPastBooking(res, req.query?.id);

  const isBookings = type === 'bookings';
  const { BQ_PROJECT_ID, BQ_DATASET, BQ_TABLE } = process.env;
  const sheet = isBookings ? null : SHEET_SOURCES[type]();
  const configured = isBookings ? BQ_PROJECT_ID && BQ_DATASET && BQ_TABLE : sheet.spreadsheetId;
  if (!configured) {
    return send(res, 404, { error: `The "${type}" data source is not configured on the server.` });
  }

  try {
    const rows = isBookings ? await readBookings() : await readSheetTab(sheet.spreadsheetId, sheet.tab);
    return send(res, 200, { rows });
  } catch (err) {
    const [status, error] = toHttpError(err);
    return send(res, status, { error });
  }
}
