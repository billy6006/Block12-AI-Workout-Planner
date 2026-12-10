import { createLiveGeneratePlanDeps, handleGeneratePlanRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  const deps = createLiveGeneratePlanDeps();
  return handleGeneratePlanRequest(req, deps);
});
