import { createLiveStripeWebhookDeps, handleStripeWebhookRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  const deps = createLiveStripeWebhookDeps();
  return handleStripeWebhookRequest(req, deps);
});
