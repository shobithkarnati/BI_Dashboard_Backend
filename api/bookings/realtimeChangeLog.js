/**
 * POST /api/bookings/realtimeChangeLog   body { action, bookingId, employeeId?, ... }
 *
 * Records a change made on the Real-time bookings pages in the change log (dashboard_data.change_logs). Those changes are sent by
 * the browser straight to the booking gateway with the person's own gateway sign-in, so this server never sees them: right after
 * the gateway accepts one, the page reports it here and it is written like every other dashboard change.
 *
 *   action 'ASSIGN_ADVISOR'  { bookingId, assignType: 'PICKUP' | 'DROP', advisorId, advisorName }
 *                            one row: entity booking:<id>, field advisor_pickup / advisor_drop, new value { id, name }
 *   action 'ADD_SERVICES'    { bookingId, services: [{ packageId, packageName, labourCost, partsCost }] }   (1-50 services)
 *                            one row per service: entity booking:<id>, field service, op ADD, new value the service
 *   action 'TRANSFER_BOOKING' { bookingId, fromServiceCenterId?, fromServiceCenterName?, toServiceCenterId, toServiceCenterName?,
 *                              reason, description?, bookingType?, creditType?, eligibleCredit?, vehicleMovable?,
 *                              userLocationId?, technicianId?, amountPaid? }
 *                            one row: entity booking:<id>, field service_center, old value { id, name }, new value { id, name, ... },
 *                            reason = the transfer reason (and description)
 *   employeeId               the person's gateway employee id (shown in the label next to who did it)
 *
 *   - needs a signed-in dashboard user with the `bookings` permission (the same guard as the gateway sign-in); `changed_by` is that
 *     user's email, taken from their sign-in, never from the body;
 *   - answers { recorded: true }, or 400 for a body that is not one of the shapes above, or 502 when the log could not be written.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { logChanges } from '../_lib/changeLog.js';

const MAX_SERVICES = 50;
const text = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');
const isBookingId = (v) => /^\d{1,12}$/.test(String(v ?? ''));
const cost = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 10_000_000 ? n : null;
};

/**
 * The change-log entries for one reported change, or null when the body is not a change this endpoint knows.
 * `by` is the dashboard user's email.
 */
export function changeEntries(body, by) {
  const bookingId = String(body?.bookingId ?? '');
  if (!isBookingId(bookingId)) return null;
  const employee = text(body?.employeeId, 50);
  const via = employee ? ` (gateway employee ${employee})` : '';

  if (body?.action === 'ASSIGN_ADVISOR') {
    const assignType = String(body.assignType ?? '').toUpperCase();
    const advisorId = text(body.advisorId, 60);
    const advisorName = text(body.advisorName, 120);
    if (!['PICKUP', 'DROP'].includes(assignType) || !advisorId) return null;
    return [{
      by,
      entityType: 'booking',
      entityId: bookingId,
      field: assignType === 'DROP' ? 'advisor_drop' : 'advisor_pickup',
      op: 'SET',
      newValue: { id: advisorId, name: advisorName || null },
      label: `Assigned ${advisorName || `advisor ${advisorId}`} as ${assignType.toLowerCase()} advisor to booking ${bookingId}${via}`,
    }];
  }

  if (body?.action === 'ADD_SERVICES') {
    const services = Array.isArray(body.services) ? body.services : [];
    if (!services.length || services.length > MAX_SERVICES) return null;
    const entries = [];
    for (const s of services) {
      const packageId = text(s?.packageId, 60);
      const labourCost = cost(s?.labourCost);
      const partsCost = cost(s?.partsCost);
      if (!packageId || labourCost === null || partsCost === null) return null;
      const packageName = text(s?.packageName, 200);
      entries.push({
        by,
        entityType: 'booking',
        entityId: bookingId,
        field: 'service',
        op: 'ADD',
        newValue: { packageId, packageName: packageName || null, labourCost, partsCost },
        label: `Added service ${packageName || `package ${packageId}`} (labour ${labourCost}, parts ${partsCost}) to booking ${bookingId}${via}`,
      });
    }
    return entries;
  }

  if (body?.action === 'TRANSFER_BOOKING') {
    const toId = text(body.toServiceCenterId, 30);
    const reason = text(body.reason, 60);
    if (!/^\d{1,12}$/.test(toId) || !reason) return null;
    const toName = text(body.toServiceCenterName, 200);
    const fromId = text(body.fromServiceCenterId, 30);
    const fromName = text(body.fromServiceCenterName, 200);
    const description = text(body.description, 500);
    const credit = Number(body.eligibleCredit);
    const paid = body.amountPaid == null || body.amountPaid === '' ? NaN : Number(body.amountPaid);
    return [{
      by,
      entityType: 'booking',
      entityId: bookingId,
      field: 'service_center',
      op: 'SET',
      oldValue: fromId || fromName ? { id: fromId || null, name: fromName || null } : null,
      newValue: {
        id: toId,
        name: toName || null,
        bookingType: text(body.bookingType, 30) || null,
        creditType: text(body.creditType, 30) || null,
        eligibleCredit: Number.isFinite(credit) ? credit : null,
        amountPaid: Number.isFinite(paid) ? paid : null,
        vehicleMovable: typeof body.vehicleMovable === 'boolean' ? body.vehicleMovable : null,
        userLocationId: text(body.userLocationId, 30) || null,
        technicianId: text(body.technicianId, 30) || null,
        description: description || null,
      },
      reason: description ? `${reason}: ${description}` : reason,
      label: `Requested transfer of booking ${bookingId} from ${fromName || (fromId ? `service center ${fromId}` : 'its service center')} `
        + `to ${toName || `service center ${toId}`} (${reason})${via}`,
    }];
  }

  return null;
}

/** `deps` are for tests: { guardFn, log, env }. */
export function createChangeLogHandler({ guardFn = guard, log = logChanges, env = process.env } = {}) {
  return async function handler(req, res) {
    const claims = await guardFn(req, res, 'bookings', { methods: ['POST'], page: 'realtime' });
    if (!claims) return;
    const by = String(claims.email || claims.uid || 'unknown').slice(0, 120);

    const entries = changeEntries(req.body, by);
    if (!entries) return send(res, 400, { error: 'This change could not be recorded: its details are missing or not valid.' });

    const ok = await log(entries, { env });
    if (!ok) return send(res, 502, { error: 'The change was made, but it could not be recorded in the change log.' });
    return send(res, 200, { recorded: true });
  };
}

export default createChangeLogHandler();
