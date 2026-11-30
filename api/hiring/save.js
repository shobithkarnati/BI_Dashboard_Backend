/**
 * POST /api/hiring/save   (Hiring dashboard: candidates, interview rounds, screening calls)
 *
 * Writes the Hiring tables (BQ_HIRING_DATASET), then records the stage change in candidate_stage_history and every change in the
 * change log. Body: see api/_lib/hiring.js. Needs the `hiring_edit` permission. Answers { saved: true, ...summary } (a new candidate's
 * id is in the summary) once it is written, or { error } with a message the page shows as it is.
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { tableUrl, rowCache } from '../_lib/bigquery.js';
import { createBigQuery } from '../_lib/products/engine/bq.js';
import { logChanges } from '../_lib/changeLog.js';
import { checkHiringRequest, planHiringSave, hiringTables, HiringError, HIRING_TABLES } from '../_lib/hiring.js';

const ID_ATTEMPTS = 3; // a new candidate's id is the next free number: if someone took it a moment ago, take the next one

/** Runs the statements that follow a save (the stage history row). One retry; a failure is reported loudly but never undoes the save. */
async function runAfter(statements, dml) {
  for (const statement of statements) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await dml(statement.sql, statement.params, statement.types);
        break;
      } catch (err) {
        if (attempt === 1) console.error('HIRING HISTORY NOT WRITTEN:', err?.message || err, JSON.stringify(statement.params));
      }
    }
  }
}

export function createSaveHandler({ guardFn = guard, bigQuery = createBigQuery, env = process.env } = {}) {
  return async function handler(req, res) {
    const claims = await guardFn(req, res, 'hiring_edit', { methods: ['POST'] });
    if (!claims) return;

    const { BQ_PROJECT_ID, BQ_HIRING_DATASET } = env;
    if (!BQ_PROJECT_ID || !BQ_HIRING_DATASET) return send(res, 500, { error: 'The Hiring dashboard is not configured on the server.' });

    try {
      const request = checkHiringRequest(req.body);
      const tables = hiringTables(BQ_PROJECT_ID, BQ_HIRING_DATASET);
      const { q, dml } = bigQuery({ project: BQ_PROJECT_ID });
      const by = String(claims.email || claims.uid || 'unknown').slice(0, 120);

      let plan;
      for (let attempt = 1; ; attempt++) {
        plan = await planHiringSave(q, tables, request, { by });
        if (!plan.sql) break;
        const changed = await dml(plan.sql, plan.params, plan.types);
        if (plan.expect === undefined || changed === plan.expect) break;
        if (plan.regenerate && attempt < ID_ATTEMPTS) continue; // only the id was taken: plan again with the next one
        throw new HiringError(plan.conflict || 'Someone else changed this at the same moment. Reload the page and try again.', 409);
      }
      if (plan.sql) {
        await runAfter(plan.after ?? [], dml);
        await logChanges(plan.log, { env, bigQuery });
        // The next read must show what was just saved, not the cached rows.
        for (const { table } of Object.values(HIRING_TABLES)) rowCache.clear(tableUrl(BQ_PROJECT_ID, BQ_HIRING_DATASET, table));
      }
      return send(res, 200, { saved: true, ...plan.summary });
    } catch (err) {
      if (err instanceof HiringError) return send(res, err.status, { error: err.message });
      console.error('Hiring save failed:', err?.message || err);
      if (err?.status === 502 && /not allowed/i.test(err.message)) {
        return send(res, 502, { error: 'The server is not allowed to save to the Hiring tables yet (it needs BigQuery Data Editor on the Hiring dataset).' });
      }
      return send(res, 502, { error: 'Could not save to BigQuery. Reload the page to see what the tables hold, then try again.' });
    }
  };
}

export default createSaveHandler();
