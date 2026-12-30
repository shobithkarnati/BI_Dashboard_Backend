/**
 * The booking-log gateway (customer-support-service): the Real-time bookings pages' data source.
 *
 * Every address comes from the environment (nothing about the gateway is written in the code):
 *   REALTIME_BOOKING_LOGS_BASE_URL        e.g. https://gateway-dev.thevehicle.app
 *   REALTIME_BOOKING_LOGS_LOGIN_PATH      e.g. /internal/user/login
 *   REALTIME_BOOKING_LOGS_LIST_PATH       e.g. /internal/bookings/logs
 *   REALTIME_BOOKING_LOGS_TIMELINE_PATH   e.g. /internal/bookings/{id}/logs   ({id} is replaced by the booking id)
 *   REALTIME_BOOKING_LOGS_HUBS_PATH       the hub list (optional: without it only the hub list fails, the bookings still work)
 *   REALTIME_BOOKING_LOGS_BOOKING_DETAIL_PATH    e.g. /internal/bwtechnicians/booking/{id}: one booking's details, for the customer location
 *                                         on the details page (optional, needs {id}: without it only the location fails)
 *   REALTIME_BOOKING_LOGS_CSO_LIST_PATH           e.g. /internal/bookings/{assigned} (optional, needs {assigned})
 *   REALTIME_BOOKING_LOGS_ASSIGN_PATH             e.g. /technicians/in-house/booking/{id} (optional, needs {id})
 *   REALTIME_BOOKING_LOGS_NEARBY_PATH             e.g. /internal/nearby/bookings/{id} (optional, needs {id})
 *   REALTIME_BOOKING_LOGS_ASSIGNED_ADVISORS_PATH  e.g. /internal/bwAdvisors (optional)
 *   REALTIME_BOOKING_LOGS_ADVISOR_BOOKINGS_PATH   e.g. /bookings (optional)
 *   REALTIME_BOOKING_LOGS_MODIFY_PATH             e.g. /bookings/{id}/modify (optional, needs {id})
 *   REALTIME_BOOKING_LOGS_SC_HISTORY_PATH         e.g. /bookings/service-centers/{id}/booking-history (optional, needs {id})
 *   REALTIME_BOOKING_LOGS_PACKAGES_PATH           e.g. /service-centers/packages (optional)
 *   REALTIME_BOOKING_LOGS_TRANSFER_PATH           e.g. /bookings/transfer/{id}/create: service centre transfer, POST (optional, needs {id})
 *   REALTIME_BOOKING_LOGS_SC_SEARCH_PATH          service centres near a point, POST { latitude, longitude, serviceCenterCategory } (optional)
 *   REALTIME_BOOKING_LOGS_WS_TECH_LOCATION_PATH   e.g. /soc/ws-technician (optional)
 *   REALTIME_BOOKING_LOGS_WS_TECH_LOCATION_TOPIC  e.g. /topic/cso/technician-location (optional)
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
 * The address settings, checked. `missing` lists the required setting names that are absent or malformed; `hubs` and `booking`
 * are optional ('' when absent or malformed; `booking` must hold {id}).
 */
export function gatewaySettings(env = process.env) {
  const base = baseOf(env);
  const login = pathOf(env.REALTIME_BOOKING_LOGS_LOGIN_PATH);
  const list = pathOf(env.REALTIME_BOOKING_LOGS_LIST_PATH);
  const timeline = pathOf(env.REALTIME_BOOKING_LOGS_TIMELINE_PATH);
  const hubs = pathOf(env.REALTIME_BOOKING_LOGS_HUBS_PATH);
  const bookingPath = pathOf(env.REALTIME_BOOKING_LOGS_BOOKING_DETAIL_PATH);
  const booking = bookingPath.includes('{id}') ? bookingPath : '';
  const csoListRaw = pathOf(env.REALTIME_BOOKING_LOGS_CSO_LIST_PATH);
  const csoList = csoListRaw.includes('{assigned}') ? csoListRaw : '';
  const assignRaw = pathOf(env.REALTIME_BOOKING_LOGS_ASSIGN_PATH);
  const assign = assignRaw.includes('{id}') ? assignRaw : '';
  const nearbyRaw = pathOf(env.REALTIME_BOOKING_LOGS_NEARBY_PATH);
  const nearby = nearbyRaw.includes('{id}') ? nearbyRaw : '';
  const assignedAdvisors = pathOf(env.REALTIME_BOOKING_LOGS_ASSIGNED_ADVISORS_PATH);
  const advisorBookings = pathOf(env.REALTIME_BOOKING_LOGS_ADVISOR_BOOKINGS_PATH);
  const modifyRaw = pathOf(env.REALTIME_BOOKING_LOGS_MODIFY_PATH);
  const modify = modifyRaw.includes('{id}') ? modifyRaw : '';
  const scHistoryRaw = pathOf(env.REALTIME_BOOKING_LOGS_SC_HISTORY_PATH);
  const scHistory = scHistoryRaw.includes('{id}') ? scHistoryRaw : '';
  const packages = pathOf(env.REALTIME_BOOKING_LOGS_PACKAGES_PATH);
  const transferRaw = pathOf(env.REALTIME_BOOKING_LOGS_TRANSFER_PATH);
  const transfer = transferRaw.includes('{id}') ? transferRaw : '';
  const scSearch = pathOf(env.REALTIME_BOOKING_LOGS_SC_SEARCH_PATH);
  const wsTechLocationPath = pathOf(env.REALTIME_BOOKING_LOGS_WS_TECH_LOCATION_PATH);
  const wsTechLocationTopic = pathOf(env.REALTIME_BOOKING_LOGS_WS_TECH_LOCATION_TOPIC);
  const missing = [];
  if (!/^https?:\/\/[^\s/]+$/i.test(base)) missing.push('REALTIME_BOOKING_LOGS_BASE_URL');
  if (!login) missing.push('REALTIME_BOOKING_LOGS_LOGIN_PATH');
  if (!list) missing.push('REALTIME_BOOKING_LOGS_LIST_PATH');
  if (!timeline || !timeline.includes('{id}')) missing.push('REALTIME_BOOKING_LOGS_TIMELINE_PATH');
  return {
    base, login, list, timeline, hubs, booking,
    csoList, assign, nearby, assignedAdvisors, advisorBookings, modify, scHistory, packages, transfer, scSearch,
    wsTechLocationPath, wsTechLocationTopic,
    missing,
  };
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
   * { token, expiresAt, employeeId, baseUrl, listPath, timelinePath, hubsPath, bookingPath } (hubsPath and bookingPath are ''
   * when not set).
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
        bookingPath: settings.booking,
        csoListPath: settings.csoList,
        assignPath: settings.assign,
        nearbyPath: settings.nearby,
        assignedAdvisorsPath: settings.assignedAdvisors,
        advisorBookingsPath: settings.advisorBookings,
        modifyPath: settings.modify,
        scHistoryPath: settings.scHistory,
        packagesPath: settings.packages,
        transferPath: settings.transfer,
        scSearchPath: settings.scSearch,
        wsTechLocationPath: settings.wsTechLocationPath,
        wsTechLocationTopic: settings.wsTechLocationTopic,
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
