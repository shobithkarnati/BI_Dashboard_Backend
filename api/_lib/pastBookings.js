/**
 * Past bookings (GET /api/bookings?type=past, old name type=live): one entry per booking for the Bookings dashboard's Past Bookings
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
export const PAST_WINDOW_DAYS = 45; // bookings from this many days ago up to any future date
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

const text = (v) => String(v ?? '').trim();

/** Readable names of the booking log actions, the same words the booking-log gateway uses (Real-time page). */
const ACTION_LABELS = {
  BOOKING_CREATED: 'Booking created', BOOKING_ACCEPTED: 'Booking accepted', HUB_BOOKING_ACCEPTED: 'Accepted by hub',
  ADVISOR_ASSIGNED: 'Advisor assigned', ADVISOR_UPDATED: 'Advisor changed', ADVISOR_STATUS_UPDATED: 'Advisor status updated',
  BOOKING_STATUS_UPDATED: 'Booking status updated', BOOKING_CANCELLED: 'Booking cancelled', BOOKING_AUTO_CANCELLED: 'Booking auto-cancelled',
  BOOKING_RESCHEDULED: 'Booking rescheduled', ADDON_SERVICE_ADDED: 'Add-on service added',
  ADDON_SERVICE_CUSTOMER_ACCEPTED: 'Add-on accepted by customer', ADDON_SERVICE_CUSTOMER_REJECTED: 'Add-on rejected by customer',
  ADDON_PAYMENT_INITIATED: 'Add-on payment started', PAYMENT_COLLECTED: 'Payment collected',
  BOOKING_REVIEWED: 'Review submitted', BOOKING_REVIEW_REPLIED: 'Review replied', BOOKING_REVIEW_UPDATED: 'Review updated',
};
const legText = (leg) => ({ PICKUP: 'Pickup', DROP: 'Drop', BOTH: 'Pickup and drop' }[text(leg).toUpperCase()] || '');
const rupees = (n) => (Number.isFinite(Number(n)) ? `₹${Number(n).toLocaleString('en-IN')}` : '');

/**
 * The label and detail lines of one raw action from BigQuery, worded like the gateway's: the table keeps only the action code and a
 * raw `value` ({ leg, technicianId }, a status code, { amount }, { packages: [{ packageDetailsId }] }, a reason). `names` turns ids
 * into names: { technicians: Map<id, name>, packages: Map<id, name> }; an unknown id shows as "#id". An OTP's value is never sent.
 */
export function describeAction(action, value, names = {}) {
  const code = text(action).toUpperCase();
  const v = value && typeof value === 'object' ? value : text(value);
  const details = [];
  let label = ACTION_LABELS[code] || '';
  const techName = (id) => names.technicians?.get(String(id)) || (id === undefined || id === null || id === '' ? '' : `#${id}`);
  const pkgName = (id) => names.packages?.get(String(id)) || `#${id}`;

  if (code === 'ADVISOR_ASSIGNED' || code === 'ADVISOR_UPDATED') {
    if (legText(v.leg)) details.push({ label: 'Leg', value: legText(v.leg) });
    if (techName(v.technicianId)) details.push({ label: 'Advisor', value: techName(v.technicianId) });
  } else if (code === 'ADVISOR_STATUS_UPDATED' || code === 'BOOKING_STATUS_UPDATED') {
    if (typeof v === 'string' && v) details.push({ label: 'Status', value: v });
    if (code === 'BOOKING_STATUS_UPDATED' && v === 'BOOKINGCOMPLETE') label = 'Booking completed';
  } else if (code === 'BOOKING_OTP_GENERATED' || code === 'BOOKING_OTP_VERIFIED') {
    // The value is the leg (PICKUP / DROP), never the OTP itself; it only names the action.
    const leg = typeof v === 'string' ? legText(v) : '';
    label = `${leg ? `${leg} ` : 'Booking '}OTP ${code.endsWith('VERIFIED') ? 'verified' : 'generated'}`;
  } else if (code === 'BOOKING_CANCELLED' || code === 'BOOKING_AUTO_CANCELLED') {
    if (typeof v === 'string' && v) details.push({ label: 'Reason', value: v });
  } else if (code === 'PAYMENT_COLLECTED' || code === 'ADDON_PAYMENT_INITIATED') {
    if (rupees(v.amount)) details.push({ label: 'Amount', value: rupees(v.amount) });
  } else if (code.startsWith('ADDON_SERVICE_')) {
    const list = (Array.isArray(v.packages) ? v.packages : []).map((p) => (p && typeof p === 'object' ? p.packageDetailsId : p)).filter((x) => x !== undefined && x !== null);
    if (list.length) details.push({ label: 'Packages', value: list.map(pkgName).join(', ') });
  }
  return { label, details };
}

/**
 * The booking log actions (column booking_log_actions) as a list, oldest first: [{ action, label, actionAt, actor, details, value,
 * sequence }]. The column may come as JSON text, a JSON value, or { actions: [...] }; anything unreadable gives [].
 * Actions without the gateway's label and details (the BigQuery table has only action, action_at, actor and value) get them from
 * describeAction, so the Past booking page reads like the Real-time one. `names` as in describeAction. `value` is not sent on.
 */
export function parseActions(raw, names = {}) {
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return []; }
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } } // JSON text stored inside a JSON string
  }
  if (v && !Array.isArray(v) && Array.isArray(v.actions)) v = v.actions;
  if (!Array.isArray(v)) return [];
  const at = (a) => Date.parse(a?.actionAt ?? a?.action_at ?? '') || 0;
  return v
    .filter((a) => a && typeof a === 'object')
    .map((a) => {
      const made = describeAction(a.action, a.value, names);
      const given = Array.isArray(a.details) ? a.details : [];
      return {
        action: text(a.action),
        label: text(a.label) || made.label,
        actionAt: a.actionAt ?? a.action_at ?? null,
        actor: a.actor ?? null,
        details: given.length ? given : made.details,
        sequence: Number.isFinite(Number(a.sequence)) ? Number(a.sequence) : null,
        // The cancel reason is read from here (Real-time page rule); other raw values stay on the server.
        ...(/CANCELLED$/.test(text(a.action)) && typeof a.value === 'string' ? { value: a.value } : {}),
      };
    })
    .sort((a, b) => ((a.sequence ?? 0) - (b.sequence ?? 0)) || (at(a) - at(b)));
}

/** The latest action as { action, label, at }, or null. */
export function lastActionOf(actions) {
  const last = actions.at(-1);
  return last ? { action: last.action, label: last.label, at: last.actionAt ?? null } : null;
}

/** A joined booking row (see pastQueries) plus its packages -> what the page gets. */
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
    hub: r.hub_id === null || r.hub_id === undefined ? null : { id: Number(r.hub_id), name: text(r.hub_name) || `Hub ${r.hub_id}` },
    cancel_reason: text(r.cancelled_reason),
    last_action: lastActionOf(parseActions(r.booking_log_actions)),
    amount_paid: r.amount_paid === null || r.amount_paid === undefined ? null : Number(r.amount_paid),
  };
}

// ---- reading ---------------------------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** The two queries. Columns are listed one by one on purpose (see the top of this file). */
export function pastQueries(project, dataset) {
  if (!NAME_RE.test(String(project)) || !NAME_RE.test(String(dataset))) throw new Error('The past bookings source is not set up correctly on the server.');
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
export async function readPastFromDataset({ q, project, dataset, now = Date.now() }) {
  const sql = pastQueries(project, dataset);
  const from = shiftDay(istToday(now), -PAST_WINDOW_DAYS);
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

/** Columns the prepared table may or may not have yet: read only when it has them, so the page keeps working meanwhile. */
const OPTIONAL = ['cancelled_reason', 'booking_log_actions', 'user_phone_number'];
const COLUMNS_TTL_MS = 10 * 60_000;
const columnCache = new Map(); // "project.dataset.table" -> { at, types: Map(column -> data type) }

/** The table's optional columns that exist, with their BigQuery type: Map(name -> type). Read at most every 10 minutes. */
export async function optionalColumns({ q, project, table, now = Date.now() }) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(table ?? ''));
  if (!NAME_RE.test(String(project)) || !m) throw new Error('The past bookings source is not set up correctly on the server.');
  const key = `${project}.${table}`;
  const hit = columnCache.get(key);
  if (hit && now - hit.at < COLUMNS_TTL_MS) return hit.types;
  const rows = await q(
    `SELECT column_name, data_type FROM \`${project}.${m[1]}.INFORMATION_SCHEMA.COLUMNS\` WHERE table_name = @t AND column_name IN UNNEST(@cols)`,
    { t: m[2], cols: OPTIONAL }, { t: 'STRING', cols: ['STRING'] },
  );
  const types = new Map(rows.map((r) => [r.column_name, String(r.data_type ?? '').toUpperCase()]));
  columnCache.set(key, { at: now, types });
  return types;
}

/** SQL for an optional column: as text (JSON and other non-text types are turned into JSON text), or NULL when it is missing. */
function optionalSql(types, name, { group = false } = {}) {
  if (!types?.has(name)) return `NULL AS ${name}`;
  const col = group ? `ANY_VALUE(${name})` : name;
  return types.get(name) === 'STRING' ? `${col} AS ${name}` : `TO_JSON_STRING(${col}) AS ${name}`;
}

/**
 * One row per booking from a prepared table (BQ_LIVE_TABLE, "dataset.table"), for example dashboard_data.Live_Bookings_Data.
 * That table has one row per booking package; it is grouped here so a booking with several packages or add-ons
 * counts once. Rows without a booking_id are ignored. Every booking is read, not just a recent window. The table has no city.
 */
export function tableQuery(project, tableRef, types = new Map()) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(tableRef ?? ''));
  if (!NAME_RE.test(String(project)) || !m) throw new Error('The past bookings source is not set up correctly on the server.');
  return `SELECT booking_id,
  ANY_VALUE(created_at) AS created_at, ANY_VALUE(booking_date) AS booking_date, ANY_VALUE(booking_type) AS booking_type,
  ANY_VALUE(status) AS status, ANY_VALUE(booking_slot) AS booking_slot, ANY_VALUE(technician_status) AS technician_status,
  ANY_VALUE(instant_booking_flag) AS instant_booking_flag, ANY_VALUE(user_id) AS user_id, ANY_VALUE(name) AS customer,
  ANY_VALUE(model) AS model, ANY_VALUE(make) AS make, ANY_VALUE(registration_number) AS registration_number,
  ANY_VALUE(vehicle_type) AS vehicle_type, ANY_VALUE(service_center_id) AS service_center_id,
  ANY_VALUE(\`Service Center Name\`) AS partner,
  ANY_VALUE(technician_pickup_id) AS technician_pick_up_id, ANY_VALUE(technician_pickup_name) AS pickup_name, ANY_VALUE(technician_pickup_type) AS pickup_type,
  ANY_VALUE(technician_drop_id) AS technician_drop_id, ANY_VALUE(technician_drop_name) AS drop_name, ANY_VALUE(technician_drop_type) AS drop_type,
  ANY_VALUE(hub_id) AS hub_id, ANY_VALUE(hub_name) AS hub_name,
  SUM(IF(payment_status = 'PAYMENT_SUCCESS', amount_paid, 0))
    - IF(COUNTIF(is_base_or_Add_on = 'Base') > 0, SUM(IF(payment_status = 'PAYMENT_SUCCESS' AND package_name = 'MBF', amount_paid, 0)), 0) AS amount_paid,
  ${optionalSql(types, 'cancelled_reason', { group: true })}, ${optionalSql(types, 'booking_log_actions', { group: true })},
  ARRAY_AGG(DISTINCT IF(IFNULL(is_base_or_Add_on, 'Base') IN ('Fee', 'GST'), NULL, package_name) IGNORE NULLS) AS packages
FROM \`${project}.${m[1]}.${m[2]}\`
WHERE booking_id IS NOT NULL
GROUP BY booking_id
ORDER BY booking_date DESC, booking_id DESC
LIMIT ${TABLE_MAX_BOOKINGS}`;
}

export async function readPastFromTable({ q, project, table, now = Date.now() }) {
  const sql = tableQuery(project, table, await optionalColumns({ q, project, table, now }));
  const rows = await q(sql);
  const bookings = rows.map((row) => shapeBooking(row, {
    packages: (row.packages ?? []).map((n) => String(n).trim()).filter(Boolean)
  }));
  return { bookings, generatedAt: new Date(now).toISOString(), from: null };
}

// ---- one booking in full (the booking page) --------------------------------------------------------------

/** All rows of one booking from the prepared table, columns listed one by one. `table` is "dataset.table". */
export function detailQuery(project, tableRef, types = new Map()) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(tableRef ?? ''));
  if (!NAME_RE.test(String(project)) || !m) throw new Error('The past bookings source is not set up correctly on the server.');
  return `SELECT booking_id, created_at, booking_date, booking_type, status, booking_slot, technician_status, instant_booking_flag,
  user_id, name AS customer, model, make, registration_number, vehicle_type, service_center_id, \`Service Center Name\` AS partner,
  technician_pickup_id AS technician_pick_up_id, technician_pickup_name AS pickup_name, technician_pickup_type AS pickup_type,
  technician_drop_id, technician_drop_name AS drop_name, technician_drop_type AS drop_type,
  is_base_or_Add_on AS kind, package_details_id, package_name, payment_status, amount_paid,
  service_center_phone_number, hub_id, hub_name, hub_phone_number, technician_pickup_phone_number, technician_drop_phone_number,
  ${optionalSql(types, 'cancelled_reason')}, ${optionalSql(types, 'booking_log_actions')}, ${optionalSql(types, 'user_phone_number')}
FROM \`${project}.${m[1]}.${m[2]}\`
WHERE booking_id = @id
ORDER BY CASE is_base_or_Add_on WHEN 'Base' THEN 0 WHEN 'Add_on' THEN 1 WHEN 'Fee' THEN 2 WHEN 'GST' THEN 3 ELSE 4 END, package_name`;
}

/**
 * The booking page's data: the booking as on the board, its full step trail (ISO times, in the order stored) and one
 * line per package or add-on with its payment status and amount. Null when there is no such booking.
 */
/** Line kinds in is_base_or_Add_on: services (Base, Add_on) and charges (Fee, GST), which are not packages. */
const LINE_KINDS = ['Base', 'Add_on', 'Fee', 'GST'];
const CHARGE_KINDS = ['Fee', 'GST'];
// The MBF fee is not counted when the booking has a base package (on the booking page and in the list's amount paid).

export async function readPastBooking({ q, project, table, id, now = Date.now() }) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const rows = await q(detailQuery(project, table, await optionalColumns({ q, project, table, now })), { id: n }, { id: 'INT64' });
  if (!rows.length) return null;
  const lines = rows.map((r) => ({
    package: String(r.package_name ?? '').trim(),
    kind: LINE_KINDS.includes(r.kind) ? r.kind : 'Base',
    payment_status: r.payment_status ?? '',
    amount: r.amount_paid === null || r.amount_paid === undefined ? null : Number(r.amount_paid),
  })).filter((l, _, all) => l.package && !(l.package === 'MBF' && all.some((x) => x.kind === 'Base')));
  const r = rows[0];
  const booking = shapeBooking(r, { packages: [...new Set(lines.filter((l) => !CHARGE_KINDS.includes(l.kind)).map((l) => l.package))] });
  booking.amount_paid = lines.filter((l) => l.payment_status === 'PAYMENT_SUCCESS').reduce((sum, l) => sum + (l.amount ?? 0), 0);
  // Phone numbers only on the booking page, never on the board or the list.
  booking.phones = {
    customer: text(r.user_phone_number), partner: text(r.service_center_phone_number), hub: text(r.hub_phone_number),
    pickup: text(r.technician_pickup_phone_number), drop: text(r.technician_drop_phone_number),
  };
  const steps = parseSteps(r.technician_status, booking.booking_date).map((s) => ({ key: s.key, at: iso(s.at) }));
  // Ids in the actions turned into names: the booking's own pickup and drop advisors, and its packages.
  const technicians = new Map();
  [[r.technician_pick_up_id, r.pickup_name], [r.technician_drop_id, r.drop_name]].forEach(([tid, nm]) => {
    if (tid !== null && tid !== undefined && text(nm)) technicians.set(String(tid), text(nm));
  });
  const packages = new Map(rows.filter((x) => x.package_details_id !== null && x.package_details_id !== undefined && text(x.package_name))
    .map((x) => [String(x.package_details_id), text(x.package_name)]));
  const actions = parseActions(r.booking_log_actions, { technicians, packages });
  return { booking, steps, lines, actions, generatedAt: new Date(now).toISOString() };
}
