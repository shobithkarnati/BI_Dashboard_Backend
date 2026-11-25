/**
 * POST /api/hubs/save   (Hub Management: create or edit a hub, move advisors between hubs)
 *
 * Writes the existing hubs and advisors tables of the Advisor Utilization dataset and records the change in the change log.
 * Body: see api/_lib/hubs.js. Needs the `hubs_edit` permission. Answers { saved: true, ...summary } once it is
 * written, or { error } with a message the page shows as it is.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { tableUrl, rowCache } from '../_lib/bigquery.js';
import { createBigQuery } from '../_lib/products/engine/bq.js';
import { logChanges } from '../_lib/changeLog.js';
import { checkHubRequest, planHubSave, hubTables, istToday, HubError } from '../_lib/hubs.js';
import { HUB_TABLES } from './data.js';

export function createSaveHandler({ guardFn = guard, bigQuery = createBigQuery, now = () => Date.now(), env = process.env } = {}) {
  return async function handler(req, res) {
    const claims = await guardFn(req, res, 'hubs_edit', { methods: ['POST'] });
    if (!claims) return;

    const { BQ_PROJECT_ID, BQ_UTILIZATION_DATASET } = env;
    if (!BQ_PROJECT_ID || !BQ_UTILIZATION_DATASET) return send(res, 500, { error: 'Hub Management is not configured on the server.' });

    try {
      const today = istToday(now());
      const request = checkHubRequest(req.body, today);
      const tables = hubTables(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET);
      const { q, dml } = bigQuery({ project: BQ_PROJECT_ID });
      const by = String(claims.email || claims.uid || 'unknown').slice(0, 120);
      const { sql, params, types, summary, log } = await planHubSave(q, tables, request, { by, today });
      await dml(sql, params, types);
      await logChanges(log, { env, bigQuery });

      // The next read must show what was just saved, not the cached rows.
      for (const { table } of Object.values(HUB_TABLES)) rowCache.clear(tableUrl(BQ_PROJECT_ID, BQ_UTILIZATION_DATASET, table));
      return send(res, 200, { saved: true, ...summary });
    } catch (err) {
      if (err instanceof HubError) return send(res, err.status, { error: err.message });
      console.error('Hub Management save failed:', err?.message || err);
      if (err?.status === 502 && /not allowed/i.test(err.message)) {
        return send(res, 502, { error: 'The server is not allowed to save to the Hub Management tables yet (it needs BigQuery Data Editor on the Advisor Utilization dataset).' });
      }
      return send(res, 502, { error: 'Could not save to BigQuery. Reload the page to see what the tables hold, then try again.' });
    }
  };
}

export default createSaveHandler();
