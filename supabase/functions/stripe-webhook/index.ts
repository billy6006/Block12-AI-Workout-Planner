import { jsonResponse } from '../_shared/runtime.ts';
import { createLiveStripeWebhookDeps, handleStripeWebhookRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  try {
    const deps = createLiveStripeWebhookDeps();
    return await handleStripeWebhookRequest(req, deps);
  } catch (err) {
    console.error('stripe-webhook processing failed', err);
    return jsonResponse(
      req,
      500,
      { error_code: 'internal_error', message: 'Internal server error.' },
      Deno.env.get('ALLOWED_WEB_ORIGINS')
    );
  }
});