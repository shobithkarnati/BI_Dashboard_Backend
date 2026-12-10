/**
 * GET /api/bookings/realtimeBookingLogs           one page of the live booking logs (Real-time bookings page)
 *   ?pageNo=1&pageSize=100&sortOrder=desc&status=ACCEPTED&bookingType=PICKUP&hubId=139     (all optional)
 * GET /api/bookings/realtimeBookingLogs?id=1549   the full timeline of one booking (&sortOrder=asc|desc)
 *
 * Needs the `bookings` dashboard permission. The data comes from the booking-log gateway through _lib/realtimeBookingLogsGateway.js, which logs in
 * with the server's own account. Every value that goes on to the gateway is checked here first. Answers are shared for a few seconds,
 * so many browsers polling the page cost the gateway about one call per ten seconds.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { createReadCache } from '../_lib/readCache.js';
import { realtimeBookingLogsGateway, RealtimeBookingLogsError } from '../_lib/realtimeBookingLogsGateway.js';

const CODE = /^[A-Z][A-Z0-9_]{0,39}$/;
const DIGITS = (max) => (v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= max;
const ORDERS = ['asc', 'desc'];

/** The query string values this endpoint passes on; anything else is ignored. A value of the wrong shape is an error (400). */
const LIST_PARAMS = {
  pageNo: DIGITS(10_000),
  pageSize: DIGITS(100),
  sortOrder: (v) => ORDERS.includes(v),
  status: (v) => CODE.test(v),
  bookingType: (v) => CODE.test(v),
  hubId: DIGITS(1_000_000_000),
};

/** { ok: true, value } with the allowed, checked parameters, or { ok: false, name }. */
export function checkQuery(query, allowed) {
  const value = {};
  for (const [name, valid] of Object.entries(allowed)) {
    const raw = query?.[name];
    if (raw === undefined || raw === '') continue;
    if (typeof raw !== 'string' || !valid(raw)) return { ok: false, name };
    value[name] = raw;
  }
  return { ok: true, value };
}

const cache = createReadCache({ ttlMs: 10_000 });

/** `deps` are for tests: { gateway, cache }. */
export async function handle(req, res, { gateway = realtimeBookingLogsGateway, cache: shared = cache } = {}) {
  if (!(await guard(req, res, 'bookings'))) return;

  const id = req.query?.id;
  let key;
  let load;
  if (id !== undefined && id !== '') {
    if (typeof id !== 'string' || !/^\d{1,12}$/.test(id)) return send(res, 400, { error: 'Invalid booking id.' });
    const q = checkQuery(req.query, { sortOrder: LIST_PARAMS.sortOrder });
    if (!q.ok) return send(res, 400, { error: `Invalid ${q.name}.` });
    key = `logs|${id}|${q.value.sortOrder ?? ''}`;
    load = () => gateway.bookingLogs(id, q.value);
  } else {
    const q = checkQuery(req.query, LIST_PARAMS);
    if (!q.ok) return send(res, 400, { error: `Invalid ${q.name}.` });
    key = `list|${JSON.stringify(q.value)}`;
    load = () => gateway.listLogs(q.value);
  }

  try {
    return send(res, 200, await shared.get(key, load));
  } catch (err) {
    if (!(err instanceof RealtimeBookingLogsError)) console.error('Real-time bookings failed:', err?.message || err);
    const status = err instanceof RealtimeBookingLogsError ? err.status : 502;
    return send(res, status, { error: err instanceof RealtimeBookingLogsError ? err.message : 'Could not read the real-time bookings. Please try again.' });
  }
}

export default (req, res) => handle(req, res);
