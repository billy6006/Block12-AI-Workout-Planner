import { jsonResponse } from '../_shared/runtime.ts';
import { createLiveStripeBillingDeps, handleStripeBillingRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  try {
    const deps = createLiveStripeBillingDeps();
    return await handleStripeBillingRequest(req, deps);
  } catch (err) {
    console.error('stripe-billing processing failed', err);
    return jsonResponse(
      req,
      500,
      { error_code: 'internal_error', message: 'Internal server error.' },
      Deno.env.get('ALLOWED_WEB_ORIGINS')
    );
  }
});
