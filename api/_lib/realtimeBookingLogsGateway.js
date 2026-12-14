/**
 * The booking-log gateway (customer-support-service): the Real-time bookings pages' data source.
 *
 * Every address comes from the environment (nothing about the gateway is written in the code):
 *   REALTIME_BOOKING_LOGS_BASE_URL        e.g. https://gateway-dev.thevehicle.app
 *   REALTIME_BOOKING_LOGS_LOGIN_PATH      e.g. /internal/user/login
 *   REALTIME_BOOKING_LOGS_LIST_PATH       e.g. /internal/bookings/logs
 *   REALTIME_BOOKING_LOGS_TIMELINE_PATH   e.g. /internal/bookings/{id}/logs   ({id} is replaced by the booking id)
 *   REALTIME_BOOKING_LOGS_HUBS_PATH       the hub list (optional: without it only the hub list fails, the bookings still work)
 *   REALTIME_BOOKING_LOGS_TOKEN_TTL_MINUTES  how long a login is used before the person is asked to sign in again (1-60, default 10)
 *
 * Each person signs in with their OWN gateway employee id and password (there is no shared account on the server):
 * POST {base}{login path} { employeeId, password, termsAndConditions: true } answers { status: "SUCCESS", transactionId: "<token>" }.
 * `loginAs` makes that call for one person and hands their token, with the addresses, to their browser, which then reads the list,
 * timeline and hubs from the gateway directly (the gateway allows the site through CORS). The password is only passed on: it is
 * never kept, cached or logged, and neither is the token.
 */

const TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MINUTES = 10;

export class RealtimeBookingLogsError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'RealtimeBookingLogsError';
    this.status = status;
  }
}

const baseOf = (env) => String(env.REALTIME_BOOKING_LOGS_BASE_URL || '').trim().replace(/\/+$/, '');

/** A path setting: must start with "/" and hold no spaces, query or fragment; '' when missing or not like that. */
const pathOf = (value) => {
  const p = String(value || '').trim();
  return /^\/[^\s?#]*$/.test(p) ? p : '';
};

/**
 * The address settings, checked. `missing` lists the required setting names that are absent or malformed; `hubs` is optional
 * ('' when absent or malformed).
 */
export function gatewaySettings(env = process.env) {
  const base = baseOf(env);
  const login = pathOf(env.REALTIME_BOOKING_LOGS_LOGIN_PATH);
  const list = pathOf(env.REALTIME_BOOKING_LOGS_LIST_PATH);
  const timeline = pathOf(env.REALTIME_BOOKING_LOGS_TIMELINE_PATH);
  const hubs = pathOf(env.REALTIME_BOOKING_LOGS_HUBS_PATH);
  const missing = [];
  if (!/^https?:\/\/[^\s/]+$/i.test(base)) missing.push('REALTIME_BOOKING_LOGS_BASE_URL');
  if (!login) missing.push('REALTIME_BOOKING_LOGS_LOGIN_PATH');
  if (!list) missing.push('REALTIME_BOOKING_LOGS_LIST_PATH');
  if (!timeline || !timeline.includes('{id}')) missing.push('REALTIME_BOOKING_LOGS_TIMELINE_PATH');
  return { base, login, list, timeline, hubs, missing };
}

/** How long a login is used, in ms, from REALTIME_BOOKING_LOGS_TOKEN_TTL_MINUTES: 1 to 60 minutes, 10 when missing or odd. */
export function tokenTtlMs(env = process.env) {
  const minutes = Number(env.REALTIME_BOOKING_LOGS_TOKEN_TTL_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 1 && minutes <= 60 ? minutes : DEFAULT_TTL_MINUTES) * 60_000;
}

/** `deps` are for tests: { env, fetchFn, now }. */
export function createRealtimeBookingLogsGateway({ env = process.env, fetchFn = (...args) => fetch(...args), now = () => Date.now() } = {}) {
  /**
   * Signs one person in to the gateway with their own employee id and password. Answers what their browser needs:
   * { token, expiresAt, employeeId, baseUrl, listPath, timelinePath, hubsPath } (hubsPath is '' when not set).
   * Errors (RealtimeBookingLogsError): 500 not configured, 422 wrong employee id or password (not 401: to the site that means
   * "your dashboard sign-in ended" and signs the person out), 429 the gateway is limiting
   * sign-ins, 502 the gateway is down, broken or too slow.
   */
  async function loginAs({ employeeId, password }) {
    const settings = gatewaySettings(env);
    if (settings.missing.length) {
      console.error('Real-time booking logs settings missing or invalid:', settings.missing.join(', '));
      throw new RealtimeBookingLogsError('The booking service is not configured on the server.', 500);
    }

    let res;
    try {
      res = await fetchFn(`${settings.base}${settings.login}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ employeeId, password, termsAndConditions: true }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      console.error('Booking gateway unreachable:', err?.name || 'error');
      throw new RealtimeBookingLogsError('The booking service is not available right now. Please try again.');
    }

    const body = await res.json().catch(() => null);
    const token = body?.transactionId;
    if (res.ok && body?.status === 'SUCCESS' && typeof token === 'string' && token) {
      return {
        token, expiresAt: now() + tokenTtlMs(env), employeeId,
        baseUrl: settings.base, listPath: settings.list, timelinePath: settings.timeline, hubsPath: settings.hubs,
      };
    }

    console.error(`Booking gateway login refused (HTTP ${res.status}).`);
    if (res.status === 429) throw new RealtimeBookingLogsError('Too many sign-in attempts. Please wait a few minutes and try again.', 429);
    if (res.status >= 500) throw new RealtimeBookingLogsError('The booking service is not available right now. Please try again.');
    // 4xx, or a 200 that is not SUCCESS: the gateway did not accept these details.
    throw new RealtimeBookingLogsError('Employee ID or password is incorrect.', 422);
  }

  return { configured: () => gatewaySettings(env).missing.length === 0, loginAs };
}

export const realtimeBookingLogsGateway = createRealtimeBookingLogsGateway();
