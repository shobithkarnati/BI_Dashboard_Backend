/**
 * The booking-log gateway (customer-support-service): the Real-time bookings page's data source.
 *
 * Every address comes from the environment (nothing about the gateway is written in the code):
 *   REALTIME_BOOKING_LOGS_BASE_URL        e.g. https://gateway-dev.thevehicle.app
 *   REALTIME_BOOKING_LOGS_LOGIN_PATH      e.g. /internal/user/login
 *   REALTIME_BOOKING_LOGS_LIST_PATH       e.g. /internal/bookings/logs
 *   REALTIME_BOOKING_LOGS_TIMELINE_PATH   e.g. /internal/bookings/{id}/logs   ({id} is replaced by the booking id)
 *   REALTIME_BOOKING_LOGS_HUBS_PATH       the hub list (optional: without it only the hub list fails, the bookings still work)
 *
 * The gateway has its own login: POST {base}{login path} with an employee id and password answers
 * { status: "SUCCESS", transactionId: "<token>", ... }, and every other call sends that transactionId as `Authorization: Bearer`.
 * This server logs in by itself with one shared account (REALTIME_BOOKING_LOGS_EMPLOYEE_ID / REALTIME_BOOKING_LOGS_PASSWORD, set on Cloud Run only), so the
 * password never reaches a browser. The Real-time list, booking timeline and hub list are called by the browser directly (the
 * gateway allows the site through CORS): a signed-in person with the `bookings` permission gets the shared token and the
 * addresses from /api/bookings/realtimeGatewayToken (see `access`).
 *
 *   - the token is kept in memory and reused until it is REALTIME_BOOKING_LOGS_TOKEN_TTL_MINUTES old (the gateway does not say how long it lives);
 *   - simultaneous callers share one login;
 *   - when the gateway answers 401 the token is dropped, one new login is made and the call is repeated once;
 *   - every call has a time limit; nothing here ever logs the password, the token or a response body.
 */

const TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MINUTES = 10;
/** A browser's "renew" request makes a new login only when the current token is at least this old. */
const RENEW_AFTER_MS = 60_000;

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
  if (!env.REALTIME_BOOKING_LOGS_EMPLOYEE_ID) missing.push('REALTIME_BOOKING_LOGS_EMPLOYEE_ID');
  if (!env.REALTIME_BOOKING_LOGS_PASSWORD) missing.push('REALTIME_BOOKING_LOGS_PASSWORD');
  return { base, login, list, timeline, hubs, missing };
}

/** Token lifetime in ms from REALTIME_BOOKING_LOGS_TOKEN_TTL_MINUTES: 1 to 60 minutes, 10 when missing or odd. */
export function tokenTtlMs(env = process.env) {
  const minutes = Number(env.REALTIME_BOOKING_LOGS_TOKEN_TTL_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 1 && minutes <= 60 ? minutes : DEFAULT_TTL_MINUTES) * 60_000;
}

/** `deps` are for tests: { env, fetchFn, now }. */
export function createRealtimeBookingLogsGateway({ env = process.env, fetchFn = (...args) => fetch(...args), now = () => Date.now() } = {}) {
  let token = null; // { value, expiresAt }
  let loggingIn = null;

  const configured = () => gatewaySettings(env).missing.length === 0;

  async function send(url, init) {
    try {
      return await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      console.error('Booking gateway unreachable:', err?.name || 'error');
      throw new RealtimeBookingLogsError('Could not reach the booking service.');
    }
  }

  async function login() {
    const { base, login: loginPath } = gatewaySettings(env);
    const res = await send(`${base}${loginPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ employeeId: env.REALTIME_BOOKING_LOGS_EMPLOYEE_ID, password: env.REALTIME_BOOKING_LOGS_PASSWORD, termsAndConditions: true }),
    });
    const body = await res.json().catch(() => null);
    const value = body?.transactionId;
    if (!res.ok || body?.status !== 'SUCCESS' || typeof value !== 'string' || !value) {
      console.error(`Booking gateway login failed (HTTP ${res.status}).`);
      throw new RealtimeBookingLogsError('The booking service did not accept this server\'s login.');
    }
    token = { value, issuedAt: now(), expiresAt: now() + tokenTtlMs(env) };
    return token;
  }

  async function currentToken() {
    if (token && token.expiresAt > now()) return token;
    loggingIn ||= login().finally(() => { loggingIn = null; });
    return loggingIn;
  }

  /** GET `path` (with an already-checked query string) as JSON. */
  async function get(pick, query = {}) {
    const settings = gatewaySettings(env);
    if (settings.missing.length) {
      console.error('Real-time booking logs settings missing or invalid:', settings.missing.join(', '));
      throw new RealtimeBookingLogsError('The booking service is not configured on the server.', 500);
    }
    const path = pick(settings);
    if (!path) {
      console.error('Real-time booking logs setting missing or invalid: REALTIME_BOOKING_LOGS_HUBS_PATH');
      throw new RealtimeBookingLogsError('The hub list is not configured on the server.', 500);
    }
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') qs.set(k, String(v));
    const url = `${settings.base}${path}${qs.size ? `?${qs}` : ''}`;

    const call = async (t) => send(url, { method: 'GET', headers: { Authorization: `Bearer ${t.value}`, Accept: 'application/json' } });
    let used = await currentToken();
    let res = await call(used);
    if (res.status === 401) {
      if (token === used) token = null; // another request may already have logged in again
      used = await currentToken();
      res = await call(used);
    }
    if (res.status === 404) throw new RealtimeBookingLogsError('Booking not found.', 404);
    if (res.status === 400) throw new RealtimeBookingLogsError('The booking service did not accept the request.', 400);
    if (!res.ok) {
      console.error(`Booking gateway call failed (HTTP ${res.status}).`);
      throw new RealtimeBookingLogsError('The booking service had a problem. Please try again.');
    }
    const body = await res.json().catch(() => null);
    if (body === null) throw new RealtimeBookingLogsError('The booking service sent an answer that could not be read.');
    return body;
  }

  /**
   * What a signed-in browser needs to call the gateway itself (Real-time list, booking timeline and hub list):
   * { token, expiresAt, baseUrl, listPath, timelinePath, hubsPath }. It is the same shared token this server uses; the password is never
   * included. `renew` (the browser got a 401) logs in again, but only when the token is at least RENEW_AFTER_MS old, so
   * browsers cannot make the server log in again and again.
   */
  async function access({ renew = false } = {}) {
    const settings = gatewaySettings(env);
    if (settings.missing.length) {
      console.error('Real-time booking logs settings missing or invalid:', settings.missing.join(', '));
      throw new RealtimeBookingLogsError('The booking service is not configured on the server.', 500);
    }
    if (renew && token && now() - token.issuedAt >= RENEW_AFTER_MS) token = null;
    const t = await currentToken();
    return {
      token: t.value, expiresAt: t.expiresAt, baseUrl: settings.base,
      listPath: settings.list, timelinePath: settings.timeline, hubsPath: settings.hubs, // hubsPath is '' when not set
    };
  }

  return {
    configured,
    access,
    /** One page of the live booking logs: { content, totalElements, totalPages, ... }. */
    listLogs: (query) => get((s) => s.list, query),
    /** The full action timeline of one booking (`id` is already checked to be digits). */
    bookingLogs: (id, query) => get((s) => s.timeline.replaceAll('{id}', encodeURIComponent(id)), query),
    /** Every hub (service centre): [{ hubServiceCenterId, hubName, activeStatus, ... }]. */
    hubs: () => get((s) => s.hubs),
    /** Forgets the token (tests). */
    forget: () => { token = null; },
  };
}

export const realtimeBookingLogsGateway = createRealtimeBookingLogsGateway();
