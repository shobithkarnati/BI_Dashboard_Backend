/**
 * POST /api/utilization/attendance   (Advisor Utilization: mark advisors Present, Absent or Week-Off)
 *
 * Body: { changes: [{ date, technicianId, status }] } (see api/_lib/attendance.js). Needs both `utilization_attendance`
 * (attendance is only for people given it) and `utilization_edit`.
 * Answers { saved: n } where n is the number of marks written.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { tableUrl, rowCache } from '../_lib/bigquery.js';
import { createBigQuery } from '../_lib/products/engine/bq.js';
import { logChanges } from '../_lib/changeLog.js';
import { SaveError } from '../_lib/utilization.js';
import { checkAttendance, attendanceScript, unknownAdvisors, currentMarks, attendanceEntries } from '../_lib/attendance.js';

export function createAttendanceHandler({ guardFn = guard, bigQuery = createBigQuery, env = process.env } = {}) {
  return async function handler(req, res) {
    if (!(await guardFn(req, res, 'utilization_attendance', { methods: ['POST'] }))) return;
    const claims = await guardFn(req, res, 'utilization_edit', { methods: ['POST'] });
    if (!claims) return;

    const { BQ_PROJECT_ID, BQ_UTILIZATION_DATASET } = env;
    if (!BQ_PROJECT_ID || !BQ_UTILIZATION_DATASET) return send(res, 500, { error: 'The Advisor Utilization data is not configured on the server.' });
    const ds = `${BQ_PROJECT_ID}.${BQ_UTILIZATION_DATASET}`;

    try {
      const changes = checkAttendance(req.body);
      const { q, dml } = bigQuery({ project: BQ_PROJECT_ID });
      const unknown = await unknownAdvisors(q, ds, [...new Set(changes.map((c) => c.tech))]);
      if (unknown.length) throw new SaveError(`These advisors are not in the advisors table: ${unknown.slice(0, 10).join(', ')}.`);

      const old = await currentMarks(q, ds, changes).catch(() => new Map()); // best effort: only the change log needs it
      const by = String(claims.email || claims.uid || 'unknown').slice(0, 120);
      const { sql, params, types } = attendanceScript(ds, changes, { by });
      await dml(sql, params, types);
      await logChanges(attendanceEntries(changes, { by, old }), { env, bigQuery });

      rowCache.clear(tableUrl(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET, 'advisor_attendance'));
      return send(res, 200, { saved: changes.length });
    } catch (err) {
      if (err instanceof SaveError) return send(res, err.status, { error: err.message });
      console.error('Advisor attendance save failed:', err?.message || err);
      if (err?.status === 502 && /not allowed/i.test(err.message)) {
        return send(res, 502, { error: 'The server is not allowed to write to the advisor_attendance table yet (it needs BigQuery Data Editor on the dataset).' });
      }
      if (/not found/i.test(String(err?.message))) {
        return send(res, 502, { error: 'The advisor_attendance table does not exist yet. Create it with docs/advisor-attendance-setup.sql.' });
      }
      return send(res, 502, { error: 'Could not save to BigQuery. Reload the page to see what the table holds, then try again.' });
    }
  };
}

export default createAttendanceHandler();
