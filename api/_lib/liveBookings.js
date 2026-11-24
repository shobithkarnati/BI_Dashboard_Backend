/**
 * Live bookings (GET /api/bookings?type=live): one entry per booking for the Bookings dashboard's control-room
 * page, read from the zmater copy of the operational database (BQ_LIVE_DATASET), with the slot, the step trail,
 * and the advisors worked out here, at the moment of the request.
 *
 * Read only. Every query lists its columns: nothing is ever selected with `*`, so OTPs, payment signatures,
 * bank, licence and ID numbers and phone numbers never leave BigQuery. Times go out as ISO strings; the page
 * shows them in IST.
 *
 * Step times: bookings.technician_status is a JSON text such as {"PICKUP_ASSIGNED":"10:00:45", ...}. Those are
 * UTC times of day (they match technician_history.created_at to the second), with no date. Each is placed on the
 * booking's slot date; when the time of day jumps back by more than 12 hours the trail has crossed midnight and
 * the next day is used. technician_history holds only the assignment events (1-4 rows per booking), so the full
 * trail comes from this JSON.
 */

import { istToday } from './utilization.js';

const HOUR = 3600_000;
export const LIVE_WINDOW_DAYS = 45; // bookings from this many days ago up to any future date
export const MAX_BOOKINGS = 3000;
const TABLE_MAX_BOOKINGS = 20000; // the prepared table is read whole; this only guards against a runaway table

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// ---- slots -----------------------------------------------------------------------------------------------

const SLOT_RE = /^\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s*-\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s*$/i;
const to24 = (h, ap) => (Number(h) % 12) + (ap.toUpperCase() === 'PM' ? 12 : 0);
const clock = (h, m, ap) => `${String(Number(h)).padStart(2, '0')}:${m} ${ap.toUpperCase()}`;

/** "09:00 AM - 11:00 AM" -> { label: '09:00 AM – 11:00 AM', startHour, startMinute }, or null when it is not a slot. */
export function parseSlot(text) {
  const m = SLOT_RE.exec(String(text ?? ''));
  if (!m) return null;
  return { label: `${clock(m[1], m[2], m[3])} – ${clock(m[4], m[5], m[6])}`, startHour: to24(m[1], m[3]), startMinute: Number(m[2]) };
}

/** When the slot starts, in ms: its start time on the booking date, in India. Null when either is unusable. */
export function slotStartMs(date, slotText) {
  const slot = parseSlot(slotText);
  if (!slot || !DAY_RE.test(String(date ?? ''))) return null;
  const hh = String(slot.startHour).padStart(2, '0');
  const mm = String(slot.startMinute).padStart(2, '0');
  const ms = Date.parse(`${date}T${hh}:${mm}:00+05:30`);
  return Number.isFinite(ms) ? ms : null;
}

// ---- steps -----------------------------------------------------------------------------------------------

/** [{ key, at }] in the order stored, `at` in ms. Bad JSON, blank keys and bad times are skipped, never thrown. */
export function parseSteps(raw, date) {
  if (!raw || !DAY_RE.test(String(date ?? ''))) return [];
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const day = Date.parse(`${date}T00:00:00Z`);
  const steps = [];
  let previous = null;
  let rolled = 0;
  for (const [key, value] of Object.entries(obj)) {
    const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(value ?? '').trim());
    if (!key || !m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3]) > 59) continue;
    let at = day + rolled * 864e5 + ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
    if (previous !== null && at < previous - 12 * HOUR) {
      rolled += 1; // past midnight UTC
      at += 864e5;
    }
    steps.push({ key, at });
    previous = at;
  }
  return steps;
}

// ---- one booking -----------------------------------------------------------------------------------------

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const advisor = (id, name, kind) => (id === null || id === undefined ? null : { id: Number(id), name: String(name || '').trim() || `#${id}`, kind: kind === 'BWA' || kind === 'SCA' ? kind : null });

/** A joined booking row (see liveQueries) plus its packages -> what the page gets. */
export function shapeBooking(r, { packages = [] } = {}) {
  const date = String(r.booking_date ?? '');
  const slot = parseSlot(r.booking_slot);
  const steps = parseSteps(r.technician_status, date);
  const slotMs = slotStartMs(date, r.booking_slot);
  const done = r.status === 'BOOKINGCOMPLETE';
  const instant = Boolean(r.instant_booking_flag);
  return {
    booking_id: Number(r.booking_id),
    created_at: r.created_at ?? null,
    booking_date: date,
    slot: slot ? slot.label : '',
    slot_start: iso(slotMs),
    type: r.booking_type ?? '',
    status: r.status ?? '',
    instant,
    step_count: steps.length, // the full trail is for the booking page; the board only needs how many happened
    assigned_at: steps.length ? iso(steps[0].at) : null,
    completed_at: done && steps.length ? iso(steps[steps.length - 1].at) : null,
    user_id: r.user_id ?? null,
    customer: String(r.customer ?? '').trim(),
    vehicle: String(r.model || r.make || '').trim(),
    reg_no: String(r.registration_number ?? '').trim(),
    vehicle_type: String(r.vehicle_type ?? '').toUpperCase(),
    city: String(r.city ?? '').trim(),
    service_center_id: r.service_center_id ?? null,
    partner: String(r.partner ?? '').trim(),
    pickup: advisor(r.technician_pick_up_id, r.pickup_name, r.pickup_type),
    drop: advisor(r.technician_drop_id, r.drop_name, r.drop_type),
    packages,
  };
}

// ---- reading ---------------------------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** The two queries. Columns are listed one by one on purpose (see the top of this file). */
export function liveQueries(project, dataset) {
  if (!NAME_RE.test(String(project)) || !NAME_RE.test(String(dataset))) throw new Error('The live bookings source is not set up correctly on the server.');
  const t = (name) => `\`${project}.${dataset}.${name}\``;
  const window = `b.booking_date >= @from`;
  return {
    bookings: `SELECT b.booking_id, b.created_at, b.booking_date, b.booking_type, b.status, b.technician_status, b.instant_booking_flag,
  b.user_id, u.name AS customer, v.model, v.make, v.registration_number, v.vehicle_type, l.city,
  b.service_center_id, sc.name AS partner,
  b.technician_pick_up_id, pt.name AS pickup_name, pt.technician_type AS pickup_type,
  b.technician_drop_id, dt.name AS drop_name, dt.technician_type AS drop_type, sl.booking_slot
FROM ${t('bookings')} b
LEFT JOIN ${t('users')} u ON u.user_id = b.user_id
LEFT JOIN ${t('vehicles')} v ON v.vehicle_id = b.vehicle_id
LEFT JOIN ${t('user_locations')} l ON l.location_id = b.location_id
LEFT JOIN ${t('service_centers')} sc ON sc.service_center_id = b.service_center_id
LEFT JOIN ${t('technicians')} pt ON pt.technician_id = b.technician_pick_up_id
LEFT JOIN ${t('technicians')} dt ON dt.technician_id = b.technician_drop_id
LEFT JOIN ${t('service_center_slots')} sl ON sl.service_center_slot_id = b.service_center_slot_id
WHERE ${window}
ORDER BY b.booking_date DESC, b.booking_id DESC
LIMIT ${MAX_BOOKINGS}`,
    packages: `SELECT bp.booking_id, pd.package_name
FROM ${t('booking_package_details')} bp
JOIN ${t('package_details')} pd ON pd.package_details_id = bp.package_details_id
WHERE COALESCE(bp.is_consumer_approved, '') != 'DECLINED'
  AND bp.booking_id IN (SELECT b.booking_id FROM ${t('bookings')} b WHERE ${window})
ORDER BY bp.booking_package_details_id`,
  };
}

/** Every booking in the window, shaped for the page. `q(sql, params, types)` is the read-only BigQuery helper. */
export async function readLiveBookings({ q, project, dataset, now = Date.now() }) {
  const sql = liveQueries(project, dataset);
  const from = shiftDay(istToday(now), -LIVE_WINDOW_DAYS);
  const args = [{ from }, { from: 'DATE' }];
  const [rows, packageRows] = await Promise.all([q(sql.bookings, ...args), q(sql.packages, ...args)]);

  const packages = new Map();
  for (const { booking_id: id, package_name: name } of packageRows) {
    const list = packages.get(id) ?? [];
    const clean = String(name ?? '').trim();
    if (clean && !list.includes(clean)) list.push(clean);
    packages.set(id, list);
  }

  const seen = new Set();
  const bookings = [];
  for (const row of rows) {
    if (row.booking_id == null || seen.has(row.booking_id)) continue; // a join must never show a booking twice
    seen.add(row.booking_id);
    bookings.push(shapeBooking(row, { packages: packages.get(row.booking_id) ?? [] }));
  }
  return { bookings, generatedAt: new Date(now).toISOString(), from };
}

// ---- reading from one prepared table ---------------------------------------------------------------------

/**
 * One row per booking from a prepared table (BQ_LIVE_TABLE, "dataset.table"), for example dashboard_data.Live_Bookings_Data.
 * That table has one row per booking package; it is grouped here so a booking with several packages or add-ons
 * counts once. Rows without a booking_id are ignored. Every booking is read, not just a recent window. The table has no city.
 */
export function tableQuery(project, tableRef) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(tableRef ?? ''));
  if (!NAME_RE.test(String(project)) || !m) throw new Error('The live bookings source is not set up correctly on the server.');
  return `SELECT booking_id,
  ANY_VALUE(created_at) AS created_at, ANY_VALUE(booking_date) AS booking_date, ANY_VALUE(booking_type) AS booking_type,
  ANY_VALUE(status) AS status, ANY_VALUE(booking_slot) AS booking_slot, ANY_VALUE(technician_status) AS technician_status,
  ANY_VALUE(instant_booking_flag) AS instant_booking_flag, ANY_VALUE(user_id) AS user_id, ANY_VALUE(name) AS customer,
  ANY_VALUE(model) AS model, ANY_VALUE(make) AS make, ANY_VALUE(registration_number) AS registration_number,
  ANY_VALUE(vehicle_type) AS vehicle_type, ANY_VALUE(service_center_id) AS service_center_id,
  ANY_VALUE(\`Service Center Name\`) AS partner,
  ANY_VALUE(technician_pickup_id) AS technician_pick_up_id, ANY_VALUE(technician_pickup_name) AS pickup_name, ANY_VALUE(technician_pickup_type) AS pickup_type,
  ANY_VALUE(technician_drop_id) AS technician_drop_id, ANY_VALUE(technician_drop_name) AS drop_name, ANY_VALUE(technician_drop_type) AS drop_type,
  ARRAY_AGG(DISTINCT package_name IGNORE NULLS) AS packages
FROM \`${project}.${m[1]}.${m[2]}\`
WHERE booking_id IS NOT NULL
GROUP BY booking_id
ORDER BY booking_date DESC, booking_id DESC
LIMIT ${TABLE_MAX_BOOKINGS}`;
}

export async function readLiveFromTable({ q, project, table, now = Date.now() }) {
  const sql = tableQuery(project, table);
  const rows = await q(sql);
  const bookings = rows.map((row) => shapeBooking(row, {
    packages: (row.packages ?? []).map((n) => String(n).trim()).filter(Boolean)
  }));
  return { bookings, generatedAt: new Date(now).toISOString(), from: null };
}

// ---- one booking in full (the booking page) --------------------------------------------------------------

/** All rows of one booking from the prepared table, columns listed one by one. `table` is "dataset.table". */
export function detailQuery(project, tableRef) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(tableRef ?? ''));
  if (!NAME_RE.test(String(project)) || !m) throw new Error('The live bookings source is not set up correctly on the server.');
  return `SELECT booking_id, created_at, booking_date, booking_type, status, booking_slot, technician_status, instant_booking_flag,
  user_id, name AS customer, model, make, registration_number, vehicle_type, service_center_id, \`Service Center Name\` AS partner,
  technician_pickup_id AS technician_pick_up_id, technician_pickup_name AS pickup_name, technician_pickup_type AS pickup_type,
  technician_drop_id, technician_drop_name AS drop_name, technician_drop_type AS drop_type,
  is_base_or_Add_on AS kind, package_name, payment_status, amount_paid
FROM \`${project}.${m[1]}.${m[2]}\`
WHERE booking_id = @id
ORDER BY is_base_or_Add_on = 'Base' DESC, package_name`;
}

/**
 * The booking page's data: the booking as on the board, its full step trail (ISO times, in the order stored) and one
 * line per package or add-on with its payment status and amount. Null when there is no such booking.
 */
export async function readBookingDetail({ q, project, table, id, now = Date.now() }) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const rows = await q(detailQuery(project, table), { id: n }, { id: 'INT64' });
  if (!rows.length) return null;
  const lines = rows.map((r) => ({
    package: String(r.package_name ?? '').trim(),
    kind: r.kind === 'Add_on' ? 'Add_on' : 'Base',
    payment_status: r.payment_status ?? '',
    amount: r.amount_paid === null || r.amount_paid === undefined ? null : Number(r.amount_paid),
  })).filter((l) => l.package);
  const booking = shapeBooking(rows[0], { packages: [...new Set(lines.map((l) => l.package))] });
  const steps = parseSteps(rows[0].technician_status, booking.booking_date).map((s) => ({ key: s.key, at: iso(s.at) }));
  return { booking, steps, lines, generatedAt: new Date(now).toISOString() };
}
