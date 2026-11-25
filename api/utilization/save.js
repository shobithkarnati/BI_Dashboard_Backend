/**
 * POST /api/utilization/save   (Advisor Utilization: save the rules and package bands to BigQuery)
 *
 * Body: { shift?, slabs?, incentiveAfterBands?, packageBands? } (see api/_lib/utilization.js). Needs the
 * `utilization_edit` permission. Answers { saved: true, effectiveFrom } once every part is written.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { tableUrl, rowCache } from '../_lib/bigquery.js';
import { createBigQuery } from '../_lib/products/engine/bq.js';
import { logChanges } from '../_lib/changeLog.js';
import { checkSave, saveScript, unknownPackages, packageInfo, changeEntries, istToday, SaveError } from '../_lib/utilization.js';
import { UTILIZATION_TABLES } from './data.js';

export function createSaveHandler({ guardFn = guard, bigQuery = createBigQuery, now = () => Date.now(), env = process.env } = {}) {
  return async function handler(req, res) {
    const claims = await guardFn(req, res, 'utilization_edit', { methods: ['POST'] });
    if (!claims) return;

    const { BQ_PROJECT_ID, BQ_UTILIZATION_DATASET } = env;
    if (!BQ_PROJECT_ID || !BQ_UTILIZATION_DATASET) return send(res, 500, { error: 'The Advisor Utilization data is not configured on the server.' });
    const ds = `${BQ_PROJECT_ID}.${BQ_UTILIZATION_DATASET}`;

    try {
      const save = checkSave(req.body);
      const { q, dml } = bigQuery({ project: BQ_PROJECT_ID });
      // Adding or changing bands needs a real package; removing a row does not (it may be an old id).
      const unknown = await unknownPackages(q, ds, (save.bands ?? []).map(([id]) => id));
      if (unknown.length) throw new SaveError(`These packages are not in all_packages: ${unknown.slice(0, 10).join(', ')}.`);

      // The packages as they are now, so the change log can show old and new bands (best effort: the save does not depend on it).
      const touched = [...(save.bands ?? []).map(([id]) => id), ...(save.clear ?? [])];
      const info = await packageInfo(q, ds, touched).catch(() => new Map());
      const today = istToday(now());
      const by = String(claims.email || claims.uid || 'unknown').slice(0, 120);
      const { sql, params, types } = saveScript(ds, save, { today, by });
      await dml(sql, params, types);
      await logChanges(changeEntries(save, { by, today, info }), { env, bigQuery });

      // The next read must show what was just saved, not the cached rows.
      for (const table of Object.values(UTILIZATION_TABLES)) rowCache.clear(tableUrl(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET, table));
      return send(res, 200, { saved: true, effectiveFrom: today });
    } catch (err) {
      if (err instanceof SaveError) return send(res, err.status, { error: err.message });
      console.error('Advisor Utilization save failed:', err?.message || err);
      if (err?.status === 502 && /not allowed/i.test(err.message)) {
        return send(res, 502, { error: 'The server is not allowed to save to the Advisor Utilization tables yet (it needs BigQuery Data Editor on the dataset).' });
      }
      return send(res, 502, { error: 'Could not save to BigQuery. Reload the page to see what the tables hold, then try again.' });
    }
  };
}

export default createSaveHandler();
