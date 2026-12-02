/**
 * POST /api/hiring/save   (Hiring dashboard: candidates, interview rounds, screening calls)
 *
 * Writes the hiring Google Sheet (HIRING_SPREADSHEET_ID), then records the stage change in the candidate_stage_history tab and every
 * change in the change log (BigQuery, shared by all dashboards). Body: see api/_lib/hiring.js. Needs the `hiring_edit` permission.
 * Answers { saved: true, ...summary } (a new candidate's id is in the summary) once it is written, or { error } with a message the page
 * shows as it is. Saves run one at a time (see api/_lib/hiringSheet.js).
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { createBigQuery } from '../_lib/products/engine/bq.js';
import { logChanges } from '../_lib/changeLog.js';
import { checkHiringRequest, HiringError } from '../_lib/hiring.js';
import { getHiringSheets, saveHiring, serialised } from '../_lib/hiringSheet.js';

export function createSaveHandler({ guardFn = guard, sheetsFor = getHiringSheets, bigQuery = createBigQuery, env = process.env } = {}) {
  return async function handler(req, res) {
    const claims = await guardFn(req, res, 'hiring_edit', { methods: ['POST'] });
    if (!claims) return;

    const spreadsheetId = env.HIRING_SPREADSHEET_ID;
    if (!spreadsheetId) return send(res, 500, { error: 'The Hiring dashboard is not configured on the server.' });

    try {
      const request = checkHiringRequest(req.body);
      const by = String(claims.email || claims.uid || 'unknown').slice(0, 120);
      const sheets = sheetsFor(spreadsheetId);
      const result = await serialised(() => saveHiring(sheets, request, { by }));
      if (result.changed) await logChanges(result.log, { env, bigQuery });
      return send(res, 200, { saved: true, ...result.summary });
    } catch (err) {
      if (err instanceof HiringError) return send(res, err.status, { error: err.message });
      console.error('Hiring save failed:', err?.message || err);
      return send(res, 502, { error: 'Could not save to the hiring sheet. Reload the page to see what it holds, then try again.' });
    }
  };
}

export default createSaveHandler();
