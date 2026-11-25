/**
 * POST /api/products/change   (change engine shared by every sub-module)
 * Body as in v4: { type, entity, ..., dryRun?, force?, reason?, startAt?, endAt? }.
 * dryRun: true returns the plan to review; without it the plan is saved to pricing_control.change_log (shared with v4,
 * unchanged) and the saved rows are copied into the dashboard change log (dashboard_data.change_logs, same columns).
 * Only the changes the sub-modules allow are accepted (api/_lib/products/modules). Needs Product Management edit.
 */
import { productsEndpoint, editorName } from '../_lib/products/handler.js';
import { mirrorProductBatch } from '../_lib/changeLog.js';

export default productsEndpoint(async (req, claims, service) => {
  const out = await service.change(req.body, editorName(claims));
  if (out?.status === 200 && out.body?.batchId) await mirrorProductBatch(out.body.batchId, 'saved');
  return out;
}, { edit: true, methods: ['POST'] });
