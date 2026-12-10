import { createLiveStripeBillingDeps, handleStripeBillingRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  const deps = createLiveStripeBillingDeps();
  return handleStripeBillingRequest(req, deps);
});
