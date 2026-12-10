/**
 * GET /api/bookings/realtimeGatewayToken            the booking-log gateway access for this browser
 * GET /api/bookings/realtimeGatewayToken?renew=1    the same, after the gateway refused the token (401)
 *
 * The Real-time bookings list, booking timeline and hub list are read by the browser straight from the booking-log gateway (the
 * gateway allows this site through CORS). This endpoint gives a signed-in person with the `bookings` dashboard permission what
 * that needs: { token, expiresAt, baseUrl, listPath, timelinePath, hubsPath }, all from the server settings
 * (REALTIME_BOOKING_LOGS_*; hubsPath is '' when REALTIME_BOOKING_LOGS_HUBS_PATH is not set).
 * The token is the server's shared gateway login; the employee id and password never leave the server. Never cached.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { realtimeBookingLogsGateway, RealtimeBookingLogsError } from '../_lib/realtimeBookingLogsGateway.js';

/** `deps` are for tests: { gateway }. */
export async function handle(req, res, { gateway = realtimeBookingLogsGateway } = {}) {
  if (!(await guard(req, res, 'bookings'))) return;

  try {
    return send(res, 200, await gateway.access({ renew: req.query?.renew === '1' }));
  } catch (err) {
    if (!(err instanceof RealtimeBookingLogsError)) console.error('Real-time gateway token failed:', err?.message || err);
    const status = err instanceof RealtimeBookingLogsError ? err.status : 502;
    return send(res, status, { error: err instanceof RealtimeBookingLogsError ? err.message : 'Could not reach the booking service. Please try again.' });
  }
}

export default (req, res) => handle(req, res);
