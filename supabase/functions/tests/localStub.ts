// Block12 Section 180 — local disposable-run stub starter (runbook §3.6).
//
// Starts the shared Stripe/Gemini stub (supabase/functions/tests/stubServer.ts)
// on 127.0.0.1:8787 as a STANDALONE process for smoke probes before the gated
// suite runs.
//
// IMPORTANT — port ownership: the gated edge_functions.test.ts suite starts the
// SAME stub IN-PROCESS on 127.0.0.1:8787 (Stage 2 test calls
// startStubServer({ port: 8787, ... })). This standalone starter MUST be
// stopped before the full-suite deno test invocation, or the Stage 2 test
// fails with EADDRINUSE. The runbook starts it, probes it, kills it via the
// PID file, and only then runs the suite.
//
// Usage:
//   deno run --cached-only --config functions/deno.json \
//     --allow-net=127.0.0.1:8787 --allow-write=/tmp --allow-run \
//     functions/tests/localStub.ts

import { startStubServer } from './stubServer.ts';

const PID_FILE = '/tmp/localStub.pid';

const stub = startStubServer({ port: 8787 });
try {
  await Deno.writeTextFile(PID_FILE, String(Deno.pid));
} catch {
  console.warn('localStub: could not write PID file (continuing)');
}
console.log(`localStub: stub server listening on 127.0.0.1:${stub.port}`);

// Deno.serve keeps the event loop alive; wait forever until killed.
await new Promise(() => {});