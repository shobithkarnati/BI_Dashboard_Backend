/**
 * Saving advisor attendance to Advisor_Utilization.advisor_attendance (POST /api/utilization/attendance).
 *
 * Body: { changes: [{ date: 'yyyy-mm-dd', technicianId, status: 'Present' | 'Absent' | 'Week-Off' | null }] }
 * null removes the mark (the day is then unmarked, which counts as Present). Every value is checked here and goes in as a
 * query parameter; the SQL text holds only the dataset name from server settings.
 */

import { SaveError } from './utilization.js';

export const STATUSES = ['Present', 'Absent', 'Week-Off'];
const MAX_CHANGES = 1000;

const validDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** The checked changes as [{ date, tech, status|null }], the last one winning for the same advisor and day. */
export function checkAttendance(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.changes) || !body.changes.length) throw new SaveError('Nothing to save.');
  if (body.changes.length > MAX_CHANGES) throw new SaveError(`Too many changes in one save (the limit is ${MAX_CHANGES}).`);
  const out = new Map();
  for (const c of body.changes) {
    if (!c || typeof c !== 'object') throw new SaveError('A change is not valid.');
    if (!validDate(c.date)) throw new SaveError(`"${String(c.date).slice(0, 20)}" is not a date (use yyyy-mm-dd).`);
    const tech = String(c.technicianId ?? '');
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(tech)) throw new SaveError(`"${tech.slice(0, 20)}" is not an advisor id.`);
    if (c.status !== null && !STATUSES.includes(c.status)) throw new SaveError(`Status must be ${STATUSES.join(', ')} or empty.`);
    out.set(`${tech}|${c.date}`, { date: c.date, tech, status: c.status });
  }
  return [...out.values()];
}

/** One script that upserts the marks and deletes the cleared ones, in one transaction. */
export function attendanceScript(ds, changes, { by }) {
  const t = `\`${ds}.advisor_attendance\``;
  const set = changes.filter((c) => c.status !== null);
  const clear = changes.filter((c) => c.status === null);
  const params = { by };
  const types = {};
  const parts = ['BEGIN TRANSACTION;'];
  if (set.length) {
    params.set_dates = set.map((c) => c.date);
    params.set_ids = set.map((c) => c.tech);
    params.set_status = set.map((c) => c.status);
    Object.assign(types, { set_dates: ['STRING'], set_ids: ['STRING'], set_status: ['STRING'] });
    parts.push(`MERGE ${t} t
USING (
  SELECT PARSE_DATE('%Y-%m-%d', d) AS work_date, id AS technician_id, s AS status
  FROM UNNEST(@set_dates) d WITH OFFSET i
  JOIN UNNEST(@set_ids) id WITH OFFSET j ON i = j
  JOIN UNNEST(@set_status) s WITH OFFSET k ON i = k
) s ON t.work_date = s.work_date AND t.technician_id = s.technician_id
WHEN MATCHED THEN UPDATE SET status = s.status, updated_at = CURRENT_TIMESTAMP(), updated_by = @by
WHEN NOT MATCHED THEN INSERT (work_date, technician_id, status, updated_at, updated_by)
  VALUES (s.work_date, s.technician_id, s.status, CURRENT_TIMESTAMP(), @by);`);
  }
  if (clear.length) {
    params.clear_dates = clear.map((c) => c.date);
    params.clear_ids = clear.map((c) => c.tech);
    Object.assign(types, { clear_dates: ['STRING'], clear_ids: ['STRING'] });
    parts.push(`DELETE FROM ${t} WHERE EXISTS (
  SELECT 1 FROM UNNEST(@clear_dates) d WITH OFFSET i JOIN UNNEST(@clear_ids) id WITH OFFSET j ON i = j
  WHERE PARSE_DATE('%Y-%m-%d', d) = work_date AND id = technician_id);`);
  }
  parts.push('COMMIT TRANSACTION;');
  return { sql: parts.join('\n'), params, types };
}

/** The advisor ids in the request that are not in the advisors table. */
export async function unknownAdvisors(q, ds, ids) {
  const rows = await q(`SELECT DISTINCT CAST(technician_id AS STRING) AS id FROM \`${ds}.advisors\` WHERE CAST(technician_id AS STRING) IN UNNEST(@ids)`, { ids }, { ids: ['STRING'] });
  const known = new Set(rows.map((r) => String(r.id)));
  return ids.filter((id) => !known.has(id));
}

/** Current marks for these changes as a Map 'tech|date' -> status (best effort: for the change log only). */
export async function currentMarks(q, ds, changes) {
  const rows = await q(
    `SELECT technician_id AS id, CAST(work_date AS STRING) AS d, status FROM \`${ds}.advisor_attendance\`
     WHERE technician_id IN UNNEST(@ids) AND CAST(work_date AS STRING) IN UNNEST(@dates)`,
    { ids: [...new Set(changes.map((c) => c.tech))], dates: [...new Set(changes.map((c) => c.date))] }, { ids: ['STRING'], dates: ['STRING'] },
  );
  return new Map(rows.map((r) => [`${r.id}|${r.d}`, r.status]));
}

/** Change-log entries for the marks that really changed. */
export function attendanceEntries(changes, { by, old = new Map() }) {
  const out = [];
  for (const c of changes) {
    const before = old.get(`${c.tech}|${c.date}`) ?? null;
    if (before === c.status) continue;
    out.push({
      by, entityType: 'attendance', entityId: `${c.tech}|${c.date}`, field: 'status', op: before === null ? 'ADD' : c.status === null ? 'DELETE' : 'SET',
      oldValue: before, newValue: c.status, label: `Advisor ${c.tech} on ${c.date}: ${before ?? 'unmarked'} -> ${c.status ?? 'unmarked'}`,
    });
  }
  return out;
}
