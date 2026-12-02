/**
 * GET /api/hiring/data   (Hiring dashboard)
 *
 * Reads the Hiring tabs of the hiring Google Sheet (HIRING_SPREADSHEET_ID) in one call and answers
 * { version, hiring, positions, candidate_info, interview_details, screening_calls }, each a list of { column: value } rows (every
 * value a string, empty when not set; dates YYYY-MM-DD, times HH:MM, however they were typed in the sheet). Tab and column names are
 * fixed in api/_lib/hiring.js, never client input. The candidates tab is required; another tab that does not exist comes back as null.
 *
 * `version` is a fingerprint of what the tabs hold. GET /api/hiring/data?version=1 answers just { version }, which the page asks every
 * minute and only loads everything again when it changed. Reads are shared and cached for 45 s (a save clears the cache), so a change
 * typed into the sheet by hand shows up within about a minute.
 * Needs the `hiring` dashboard permission; changing anything needs `hiring_edit` (see save.js).
 */

import { guard } from '../_lib/guard.js';
import { send } from '../_lib/respond.js';
import { toHttpError } from '../_lib/google.js';
import { HIRING_TABLES, HiringError } from '../_lib/hiring.js';
import { getHiringSheets } from '../_lib/hiringSheet.js';

const KEY = { hiring: 'candidate_id', positions: 'role', candidate_info: 'candidate_id', interview_details: 'candidate_id', screening_calls: 'candidate_id' };

export function createDataHandler({ guardFn = guard, sheetsFor = getHiringSheets, env = process.env } = {}) {
  return async function handler(req, res) {
    if (!(await guardFn(req, res, 'hiring'))) return;

    const spreadsheetId = env.HIRING_SPREADSHEET_ID;
    if (!spreadsheetId) return send(res, 500, { error: 'The Hiring dashboard is not configured on the server.' });

    try {
      const { tabs, version } = await sheetsFor(spreadsheetId).read();
      if (!tabs.hiring) throw new HiringError('The hiring sheet has no "candidates" tab.', 404);
      if (String(req.query?.version ?? '') === '1') return send(res, 200, { version });
      const answer = Object.fromEntries(Object.entries(HIRING_TABLES).map(([key, spec]) => {
        const tab = tabs[key];
        if (!tab) return [key, null];
        const rows = tab.rows.filter((r) => String(r.data[KEY[key]] ?? '').trim() !== '');
        return [key, rows.map((r) => Object.fromEntries(spec.columns.map((c) => [c, r.data[c] ?? ''])))];
      }));
      return send(res, 200, { version, ...answer });
    } catch (err) {
      if (err instanceof HiringError) return send(res, err.status, { error: err.message });
      const [status, error] = toHttpError(err);
      return send(res, status, { error });
    }
  };
}

export default createDataHandler();
