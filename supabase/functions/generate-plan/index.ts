import { jsonResponse } from '../_shared/runtime.ts';
import { createLiveGeneratePlanDeps, handleGeneratePlanRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  try {
    const deps = createLiveGeneratePlanDeps();
    return await handleGeneratePlanRequest(req, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    return jsonResponse(
      req,
      500,
      { error_code: 'internal_error', message, request_id: crypto.randomUUID() },
      Deno.env.get('ALLOWED_WEB_ORIGINS')
    );
  }
});
