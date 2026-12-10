import { jsonResponse } from '../_shared/runtime.ts';
import { createLiveDeleteAccountDeps, handleDeleteAccountRequest } from './handler.ts';

function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Unexpected account deletion error.';
  const secret = Deno.env.get('STRIPE_SECRET_KEY')?.trim();
  return secret ? raw.split(secret).join('[redacted]') : raw;
}

Deno.serve(async (req: Request) => {
  try {
    const deps = createLiveDeleteAccountDeps();
    return await handleDeleteAccountRequest(req, deps);
  } catch (err) {
    return jsonResponse(
      req,
      500,
      { error_code: 'internal_error', message: sanitizeError(err) },
      Deno.env.get('ALLOWED_WEB_ORIGINS')
    );
  }
});
