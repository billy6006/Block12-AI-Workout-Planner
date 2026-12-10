import { createLiveDeleteAccountDeps, handleDeleteAccountRequest } from './handler.ts';

Deno.serve(async (req: Request) => {
  const deps = createLiveDeleteAccountDeps();
  return handleDeleteAccountRequest(req, deps);
});
