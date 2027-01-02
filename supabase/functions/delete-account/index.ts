import { jsonResponse } from '../_shared/runtime.ts';
import { createLiveDeleteAccountDeps, handleDeleteAccountRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  try {
    const deps = createLiveDeleteAccountDeps();
    return await handleDeleteAccountRequest(req, deps);
  } catch (err) {
    console.error('delete-account processing failed', err);
    return jsonResponse(
      req,
      500,
      { error_code: 'internal_error', message: 'Internal server error.' },
      Deno.env.get('ALLOWED_WEB_ORIGINS')
    );
  }
});