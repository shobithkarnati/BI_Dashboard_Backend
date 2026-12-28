/**
 * POST /api/bookings/realtimeGatewayLogin   body { employeeId, password }
 *
 * The Real-time bookings pages ask each person for their OWN booking-gateway employee id and password. This endpoint signs that
 * person in to the gateway (see loginAs in api/_lib/realtimeBookingLogsGateway.js) and answers what their browser needs to read the
 * list, timeline and hubs from the gateway itself: { token, expiresAt, employeeId, baseUrl, listPath, timelinePath, hubsPath, bookingPath }.
 *
 *   - needs a signed-in dashboard user with the `bookings` permission (the same guard as every data endpoint);
 *   - the password is passed on to the gateway only: never stored, cached or logged (nor is the token);
 *   - wrong details are limited per signed-in user: after MAX_FAILURES within FAILURE_WINDOW_MS the next tries get 429 until the
 *     window has passed (kept in this server's memory, so it is per Cloud Run instance; the gateway may limit too).
 * Never cached.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { realtimeBookingLogsGateway, RealtimeBookingLogsError } from '../_lib/realtimeBookingLogsGateway.js';

export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 5 * 60_000;
const MAX_EMPLOYEE_ID = 50;
const MAX_PASSWORD = 128;

/** Checked sign-in details, or null when they are missing or not plain text of a sensible length. */
export function loginDetails(body) {
  const employeeId = typeof body?.employeeId === 'string' ? body.employeeId.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!employeeId || employeeId.length > MAX_EMPLOYEE_ID || /\s/.test(employeeId)) return null;
  if (!password || password.length > MAX_PASSWORD) return null;
  return { employeeId, password };
}

/** `deps` are for tests: { guardFn, gateway, now }. Each handler has its own failure counts. */
export function createLoginHandler({ guardFn = guard, gateway = realtimeBookingLogsGateway, now = () => Date.now() } = {}) {
  const failures = new Map(); // signed-in uid -> times of recent wrong sign-ins

  const recent = (uid) => (failures.get(uid) || []).filter((t) => now() - t < FAILURE_WINDOW_MS);

  return async function handler(req, res) {
    const claims = await guardFn(req, res, 'bookings', { methods: ['POST'], page: 'realtime' });
    if (!claims) return;
    const uid = String(claims.uid || claims.email || 'unknown');

    const past = recent(uid);
    if (past.length >= MAX_FAILURES) {
      return send(res, 429, { error: 'Too many sign-in attempts. Please wait a few minutes and try again.' });
    }

    const details = loginDetails(req.body);
    if (!details) return send(res, 400, { error: 'Enter your employee ID and password.' });

    try {
      const access = await gateway.loginAs(details);
      failures.delete(uid);
      console.log(`Real-time sign-in: uid=${uid} employee=${details.employeeId} ok`);
      return send(res, 200, access);
    } catch (err) {
      if (err instanceof RealtimeBookingLogsError) {
        if (err.status === 422) {
          failures.set(uid, [...past, now()]);
          console.log(`Real-time sign-in: uid=${uid} employee=${details.employeeId} refused`);
        }
        return send(res, err.status, { error: err.message });
      }
      console.error('Real-time sign-in failed:', err?.message || err);
      return send(res, 502, { error: 'The booking service is not available right now. Please try again.' });
    }
  };
}

export default createLoginHandler();
