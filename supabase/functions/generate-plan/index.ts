import { jsonResponse } from '../_shared/runtime.ts';
import {
  createLiveGeneratePlanDeps,
  handleGeneratePlanRequest,
  isValidRequestId,
} from './handler.ts';

Deno.serve(async (req: Request) => {
  try {
    const deps = createLiveGeneratePlanDeps();
    return await handleGeneratePlanRequest(req, deps);
  } catch (err) {
    const rawReqId = req.headers.get('x-request-id');
    const requestId = isValidRequestId(rawReqId) ? rawReqId.trim() : crypto.randomUUID();
    console.error('generate-plan processing failed', { request_id: requestId, error: err });
    return jsonResponse(
      req,
      500,
      { error_code: 'internal_error', message: 'Internal server error.', request_id: requestId },
      Deno.env.get('ALLOWED_WEB_ORIGINS')
    );
  }
});