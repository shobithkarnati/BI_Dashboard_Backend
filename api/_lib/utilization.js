/**
 * Saving the Advisor Utilization rules to the Advisor_Utilization dataset (POST /api/utilization/save).
 *
 * The request names only what changed:
 *   shift         { bandMinutes, shiftHours, lunchBands, bufferBands, targetBands, incentiveAfterBands }
 *                 -> shift_settings row effective today (IST): updated if today's row exists, else a new row.
 *                    Earlier rows stay, so past days keep the rules they had.
 *   slabs         [{ fromBand, rate }] (the first starts right after incentiveAfterBands; each runs to the next)
 *                 -> incentive_rates set effective today: today's rows are replaced, earlier sets stay.
 *   packageBands  { package_details_id: bands | null } -> package_bands upserted; null removes the row
 *                 (the package is then not counted: 0 bands). The Package bands page sends one package at a time.
 * Every value is checked here and goes in as a query parameter, never into the SQL text. All parts are
 * written in one BigQuery transaction: either everything is saved or nothing is.
 */

export class SaveError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** Today's date in India (yyyy-mm-dd). */
export const istToday = (now = Date.now()) => new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);

const SHIFT_LIMITS = {
  bandMinutes: [5, 240, 'Band length (minutes)'],
  shiftHours: [1, 24, 'Shift length (hours)'],
  lunchBands: [0, 48, 'Lunch bands'],
  bufferBands: [0, 48, 'Buffer bands'],
  targetBands: [1, 96, 'Target bands per day'],
  incentiveAfterBands: [0, 96, 'Incentive starts after band'],
};

/** The checked request: { shift?, slabs?, bands?, clear? }. Throws SaveError with a message for the page. */
export function checkSave(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SaveError('Nothing to save.');
  const out = {};

  if (body.shift !== undefined) {
    const s = body.shift;
    if (!s || typeof s !== 'object') throw new SaveError('The shift rules are not valid.');
    out.shift = {};
    for (const [key, [min, max, label]] of Object.entries(SHIFT_LIMITS)) {
      if (!isInt(s[key], min, max)) throw new SaveError(`${label} must be a whole number from ${min} to ${max}.`);
      out.shift[key] = s[key];
    }
    const shiftBands = Math.floor((out.shift.shiftHours * 60) / out.shift.bandMinutes);
    if (shiftBands - out.shift.lunchBands - out.shift.bufferBands <= 0) throw new SaveError('Lunch and buffer leave no working bands in the shift.');
  }

  if (body.slabs !== undefined) {
    const after = body.shift?.incentiveAfterBands ?? body.incentiveAfterBands;
    if (!isInt(after, 0, 96)) throw new SaveError('Incentive starts after band must be a whole number from 0 to 96.');
    if (!Array.isArray(body.slabs) || body.slabs.length < 1 || body.slabs.length > 20) throw new SaveError('Give from 1 to 20 incentive slabs.');
    const slabs = body.slabs.map((s, i) => {
      const fromBand = i === 0 ? after + 1 : s?.fromBand;
      const rate = s?.rate;
      if (!isInt(fromBand, 1, 200)) throw new SaveError(`Slab ${i + 1}: "from band" must be a whole number from 1 to 200.`);
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100000 || Math.round(rate * 100) !== rate * 100) {
        throw new SaveError(`Slab ${i + 1}: the rate must be from ₹0 to ₹1,00,000 with at most 2 decimals.`);
      }
      return { fromBand, rate };
    });
    slabs.forEach((s, i) => {
      if (i > 0 && s.fromBand <= slabs[i - 1].fromBand) throw new SaveError(`Slab ${i + 1} must start after slab ${i} (band ${slabs[i - 1].fromBand}).`);
    });
    out.slabs = slabs.map((s, i) => ({ ...s, toBand: i + 1 < slabs.length ? slabs[i + 1].fromBand - 1 : null }));
  }

  if (body.packageBands !== undefined) {
    const pb = body.packageBands;
    if (!pb || typeof pb !== 'object' || Array.isArray(pb)) throw new SaveError('The package bands are not valid.');
    const entries = Object.entries(pb);
    if (entries.length > 1000) throw new SaveError('Too many packages in one save.');
    out.bands = [];
    out.clear = [];
    for (const [id, value] of entries) {
      if (!/^\d{1,9}$/.test(id)) throw new SaveError(`"${String(id).slice(0, 20)}" is not a package id.`);
      if (value === null) out.clear.push(id);
      else if (isInt(value, 0, 48)) out.bands.push([id, value]);
      else throw new SaveError(`Package ${id}: bands must be a whole number from 0 to 48.`);
    }
  }

  if (!out.shift && !out.slabs && !out.bands?.length && !out.clear?.length) throw new SaveError('Nothing to save.');
  return out;
}

/** The SQL script and parameters for a checked save. `ds` is `project.dataset`, from server settings only. */
export function saveScript(ds, save, { today, by }) {
  const t = (name) => `\`${ds}.${name}\``;
  const parts = ['BEGIN TRANSACTION;'];
  const params = { today, by };
  const types = { today: 'DATE' };

  if (save.shift) {
    Object.assign(params, {
      band_minutes: save.shift.bandMinutes, shift_hours: save.shift.shiftHours, lunch_bands: save.shift.lunchBands,
      buffer_bands: save.shift.bufferBands, target_bands: save.shift.targetBands, incentive_after: save.shift.incentiveAfterBands,
    });
    parts.push(`MERGE ${t('shift_settings')} t USING (SELECT @today AS effective_from) s ON t.effective_from = s.effective_from
WHEN MATCHED THEN UPDATE SET band_minutes = @band_minutes, shift_hours = @shift_hours, lunch_bands = @lunch_bands,
  buffer_bands = @buffer_bands, target_bands_per_day = @target_bands, incentive_after_band = @incentive_after, updated_by = @by
WHEN NOT MATCHED THEN INSERT (effective_from, band_minutes, shift_hours, lunch_bands, buffer_bands, target_bands_per_day, incentive_after_band, updated_by)
  VALUES (@today, @band_minutes, @shift_hours, @lunch_bands, @buffer_bands, @target_bands, @incentive_after, @by);`);
  }

  if (save.slabs) {
    params.from_bands = save.slabs.map((s) => s.fromBand);
    params.to_bands = save.slabs.map((s) => s.toBand ?? 0); // 0 = "and above" (arrays cannot hold NULL)
    params.rates = save.slabs.map((s) => String(s.rate));
    Object.assign(types, { from_bands: ['INT64'], to_bands: ['INT64'], rates: ['STRING'] });
    parts.push(`DELETE FROM ${t('incentive_rates')} WHERE effective_from = @today;`);
    parts.push(`INSERT INTO ${t('incentive_rates')} (effective_from, from_band, to_band, rate_per_band)
SELECT @today, f, NULLIF(tb, 0), CAST(r AS NUMERIC)
FROM UNNEST(@from_bands) f WITH OFFSET i
JOIN UNNEST(@to_bands) tb WITH OFFSET j ON i = j
JOIN UNNEST(@rates) r WITH OFFSET k ON i = k;`);
  }

  if (save.bands?.length) {
    params.ids = save.bands.map(([id]) => id);
    params.bands = save.bands.map(([, b]) => b);
    Object.assign(types, { ids: ['STRING'], bands: ['INT64'] });
    parts.push(`MERGE ${t('package_bands')} t
USING (
  SELECT id, b, a.package_name
  FROM UNNEST(@ids) id WITH OFFSET i
  JOIN UNNEST(@bands) b WITH OFFSET j ON i = j
  LEFT JOIN ${t('all_packages')} a ON CAST(a.package_details_id AS STRING) = id
) s ON t.package_id = s.id
WHEN MATCHED THEN UPDATE SET bands_per_booking = s.b, updated_at = CURRENT_TIMESTAMP(), updated_by = @by
WHEN NOT MATCHED THEN INSERT (package_id, package_name, bands_per_booking, updated_at, updated_by)
  VALUES (s.id, s.package_name, s.b, CURRENT_TIMESTAMP(), @by);`);
  }

  if (save.clear?.length) {
    params.clear_ids = save.clear;
    types.clear_ids = ['STRING'];
    parts.push(`DELETE FROM ${t('package_bands')} WHERE package_id IN UNNEST(@clear_ids);`);
  }

  parts.push('COMMIT TRANSACTION;');
  return { sql: parts.join('\n'), params, types };
}

/** Package ids in the request that are not in all_packages. */
export async function unknownPackages(q, ds, ids) {
  if (!ids.length) return [];
  const rows = await q(`SELECT CAST(package_details_id AS STRING) AS id FROM \`${ds}.all_packages\` WHERE CAST(package_details_id AS STRING) IN UNNEST(@ids)`, { ids }, { ids: ['STRING'] });
  const known = new Set(rows.map((r) => r.id));
  return ids.filter((id) => !known.has(id));
}

/** Name and current bands of these packages, as { id, name, bands } rows (bands is null when the package has none yet). */
export async function packageInfo(q, ds, ids) {
  if (!ids.length) return new Map();
  const rows = await q(
    `SELECT CAST(a.package_details_id AS STRING) AS id, a.package_name AS name, b.bands_per_booking AS bands
     FROM \`${ds}.all_packages\` a LEFT JOIN \`${ds}.package_bands\` b ON b.package_id = CAST(a.package_details_id AS STRING)
     WHERE CAST(a.package_details_id AS STRING) IN UNNEST(@ids)`,
    { ids }, { ids: ['STRING'] },
  );
  return new Map(rows.map((r) => [String(r.id), { name: r.name, bands: r.bands ?? null }]));
}

/**
 * What a checked save changed, as change-log entries (api/_lib/changeLog.js). `info` is packageInfo() read before the save,
 * so each package shows its old and new bands.
 */
export function changeEntries(save, { by, today, info = new Map() }) {
  const out = [];
  if (save.shift) {
    const x = save.shift;
    out.push({
      by, entityType: 'shift_settings', entityId: today, field: 'row', op: 'SET', newValue: x,
      label: `Shift rules from ${today}: ${x.bandMinutes}-minute bands, ${x.shiftHours}-hour shift, ${x.lunchBands} lunch and ${x.bufferBands} buffer bands, target ${x.targetBands} bands, incentive after band ${x.incentiveAfterBands}`,
    });
  }
  if (save.slabs) {
    const list = save.slabs.map((x) => `band ${x.fromBand}${x.toBand ? `-${x.toBand}` : '+'}: ${x.rate}`).join(', ');
    out.push({ by, entityType: 'incentive_rates', entityId: today, field: 'row', op: 'SET', newValue: save.slabs, label: `Incentive slabs from ${today}: ${list}` });
  }
  const label = (id) => `${info.get(id)?.name ?? 'Package'} (${id})`;
  for (const [id, bands] of save.bands ?? []) {
    const old = info.get(id)?.bands ?? null;
    out.push({ by, entityType: 'package', entityId: id, field: 'bands_per_booking', op: old === null ? 'ADD' : 'SET', oldValue: old, newValue: bands, label: `${label(id)}: ${old ?? 'no bands'} -> ${bands} bands per booking` });
  }
  for (const id of save.clear ?? []) {
    const old = info.get(id)?.bands ?? null;
    out.push({ by, entityType: 'package', entityId: id, field: 'bands_per_booking', op: 'DELETE', oldValue: old, label: `${label(id)}: ${old ?? 'no bands'} -> removed (not counted)` });
  }
  return out;
}
