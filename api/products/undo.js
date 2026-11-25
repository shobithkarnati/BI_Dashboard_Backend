/**
 * POST /api/products/undo   { batchId }
 * Marks one change batch REVERTED (with who and when); the _live views drop it at once, and the same status is copied into
 * the dashboard change log (dashboard_data.change_logs). Needs Product Management edit.
 */
import { productsEndpoint, editorName } from '../_lib/products/handler.js';
import { mirrorProductBatch } from '../_lib/changeLog.js';

export default productsEndpoint(async (req, claims, service) => {
  const batchId = String(req.body?.batchId || '');
  const out = await service.undo(batchId, editorName(claims));
  await mirrorProductBatch(batchId, 'undone');
  return out;
}, { edit: true, methods: ['POST'] });
