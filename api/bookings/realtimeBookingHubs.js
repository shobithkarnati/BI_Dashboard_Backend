/**
 * GET /api/bookings/realtimeBookingHubs   every hub (service centre), for the Real-time bookings hub filter
 *
 * Needs the `bookings` dashboard permission. The hub list comes from the booking-log gateway (REALTIME_BOOKING_LOGS_HUBS_PATH) through
 * _lib/realtimeBookingLogsGateway.js, which logs in with the server's own account, and is passed on as the gateway sent it:
 * [{ hubServiceCenterId, hubName, activeStatus, ... }]. Hubs rarely change, so one answer is shared for 10 minutes.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { createReadCache } from '../_lib/readCache.js';
import { realtimeBookingLogsGateway, RealtimeBookingLogsError } from '../_lib/realtimeBookingLogsGateway.js';

const cache = createReadCache({ ttlMs: 10 * 60_000 });

/** `deps` are for tests: { gateway, cache }. */
export async function handle(req, res, { gateway = realtimeBookingLogsGateway, cache: shared = cache } = {}) {
  if (!(await guard(req, res, 'bookings'))) return;

  try {
    return send(res, 200, await shared.get('hubs', () => gateway.hubs()));
  } catch (err) {
    if (!(err instanceof RealtimeBookingLogsError)) console.error('Real-time booking hubs failed:', err?.message || err);
    const status = err instanceof RealtimeBookingLogsError ? err.status : 502;
    return send(res, status, { error: err instanceof RealtimeBookingLogsError ? err.message : 'Could not read the hubs. Please try again.' });
  }
}

export default (req, res) => handle(req, res);
