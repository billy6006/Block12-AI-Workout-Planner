// Block12 Section 180 — local disposable-run gateway (runbook §3.6).
//
// Runs INSIDE the Edge runner container, which shares the PostgreSQL
// container's isolated loopback network namespace (--network "container:$PgName").
//
// Listens on:
//   127.0.0.1:54321  HTTP gateway
//     /auth/v1/*            -> GoTrue      (default http://127.0.0.1:9999, prefix stripped)
//     /rest/v1/*            -> PostgREST   (default http://127.0.0.1:3000,  prefix stripped)
//     /functions/v1/*       -> in-process Edge handlers:
//                              generate-plan, stripe-billing, stripe-webhook, delete-account
//   127.0.0.1:54322  Raw TCP relay -> 127.0.0.1:5432 (PostgreSQL inside the netns),
//                    so the Issue #6 gated test can reach psql over loopback TCP.
//
// No published ports, no bridge network: everything is loopback inside the
// shared network namespace only.
//
// Handler env contract (same as supabase/functions/tests/localSafety.ts):
//   BLOCK12_LOCAL_EDGE=1
//   SUPABASE_URL=http://127.0.0.1:54321
//   SUPABASE_SERVICE_ROLE_KEY=<service JWT>
//   GEMINI_API_BASE_URL=http://127.0.0.1:8787  GEMINI_API_KEY=stub-local-gemini-key
//   STRIPE_API_BASE_URL=http://127.0.0.1:8787  STRIPE_SECRET_KEY=sk_test_stub_local
//   BILLING_HASH_HMAC_SECRET=<non-empty>
//
// Usage:
//   deno run --cached-only --config functions/deno.json \
//     --allow-net=127.0.0.1:54321,127.0.0.1:54322,127.0.0.1:5432,127.0.0.1:9999,127.0.0.1:3000,127.0.0.1:8787 \
//     --allow-env --allow-write=/tmp \
//     functions/tests/localGateway.ts

import { createLiveGeneratePlanDeps, handleGeneratePlanRequest } from '../generate-plan/handler.ts';
import { createLiveStripeBillingDeps, handleStripeBillingRequest } from '../stripe-billing/handler.ts';
import { createLiveStripeWebhookDeps, handleStripeWebhookRequest } from '../stripe-webhook/handler.ts';
import { createLiveDeleteAccountDeps, handleDeleteAccountRequest } from '../delete-account/handler.ts';

const GATEWAY_PORT = 54321;
const RELAY_PORT = 54322;
const AUTH_PREFIX = '/auth/v1';
const REST_PREFIX = '/rest/v1';
const FUNCTIONS_PREFIX = '/functions/v1';
const PID_FILE = '/tmp/localGateway.pid';

const REQUEST_STRIP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
]);
const RESPONSE_STRIP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
]);

function gatewayJson(status: number, body: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function proxy(upstream: string, req: Request, prefixLength: number): Promise<Response> {
  const url = new URL(req.url);
  const rest = url.pathname.slice(prefixLength);
  const target = new URL(upstream);
  target.pathname = rest.length > 0 ? rest : '/';
  target.search = url.search;
  const headers = new Headers();
  for (const [key, value] of req.headers) {
    if (!REQUEST_STRIP_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
  const upstreamResponse = await fetch(target.toString(), {
    method: req.method,
    headers,
    body,
    redirect: 'manual',
  });
  const responseHeaders = new Headers();
  for (const [key, value] of upstreamResponse.headers) {
    if (!RESPONSE_STRIP_HEADERS.has(key.toLowerCase())) {
      responseHeaders.set(key, value);
    }
  }
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

const FUNCTION_ROUTES: Record<string, (req: Request) => Promise<Response>> = {
  'generate-plan': (req) => handleGeneratePlanRequest(req, createLiveGeneratePlanDeps()),
  'stripe-billing': (req) => handleStripeBillingRequest(req, createLiveStripeBillingDeps()),
  'stripe-webhook': (req) => handleStripeWebhookRequest(req, createLiveStripeWebhookDeps()),
  'delete-account': (req) => handleDeleteAccountRequest(req, createLiveDeleteAccountDeps()),
};

export async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;
  if (pathname === AUTH_PREFIX || pathname.startsWith(`${AUTH_PREFIX}/`)) {
    const gotrueTarget = Deno.env.get('GOTRUE_TARGET') ?? 'http://127.0.0.1:9999';
    return await proxy(gotrueTarget, req, AUTH_PREFIX.length);
  }
  if (pathname === REST_PREFIX || pathname.startsWith(`${REST_PREFIX}/`)) {
    const restTarget = Deno.env.get('POSTGREST_TARGET') ?? 'http://127.0.0.1:3000';
    return await proxy(restTarget, req, REST_PREFIX.length);
  }
  // Sec181: require the trailing slash and slice past it, so `/functions/v1/foo`
  // resolves `foo` (was: `/functions/v1foo` over-matched and `/functions/v1/foo`
  // sliced to `` -> permanent 404). Empty names and trailing subpaths 404 cleanly.
  if (pathname.startsWith(`${FUNCTIONS_PREFIX}/`)) {
    const segments = pathname.slice(FUNCTIONS_PREFIX.length + 1).split('/');
    const functionName = segments.length === 1 ? segments[0] : '';
    const handlerRoute = Object.prototype.hasOwnProperty.call(FUNCTION_ROUTES, functionName)
      ? FUNCTION_ROUTES[functionName]
      : undefined;
    if (handlerRoute === undefined) {
      return gatewayJson(404, {
        error_code: 'gateway_not_found',
        message: 'Unknown local gateway function route.',
      });
    }
    try {
      return await handlerRoute(req);
    } catch {
      return gatewayJson(500, {
        error_code: 'gateway_handler_error',
        message: 'Local gateway handler failed.',
      });
    }
  }
  return gatewayJson(404, {
    error_code: 'gateway_not_found',
    message: 'Unknown local gateway route.',
  });
}

export async function pipeBothWays(client: Deno.Conn, server: Deno.Conn): Promise<void> {
  const pump = async (from: Deno.Conn, to: Deno.Conn): Promise<void> => {
    // Sec181: a separate buffer per direction (the two pumps run concurrently and
    // must not share one buffer), and an inner write loop because `Deno.Conn.write`
    // may write fewer bytes than requested without failing.
    const buffer = new Uint8Array(32_768);
    try {
      for (;;) {
        const read = await from.read(buffer);
        if (read === null) break;
        let offset = 0;
        const slice = buffer.subarray(0, read);
        while (offset < slice.length) {
          offset += await to.write(slice.subarray(offset));
        }
      }
    } catch {
      // Connection reset — fall through to close.
    }
  };
  await Promise.all([pump(client, server), pump(server, client)]);
}

async function startRelay(): Promise<void> {
  const target = Deno.env.get('PG_TARGET') ?? '127.0.0.1:5432';
  const separator = target.lastIndexOf(':');
  const host = separator > 0 ? target.slice(0, separator) : '127.0.0.1';
  const port = Number(separator > 0 ? target.slice(separator + 1) : target);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`localGateway: invalid PG_TARGET "${target}"`);
  }
  const listener = Deno.listen({ hostname: '127.0.0.1', port: RELAY_PORT });
  console.log(`localGateway: TCP relay 127.0.0.1:${RELAY_PORT} -> ${host}:${port}`);
  for (;;) {
    const client = await listener.accept();
    (async () => {
      let server: Deno.Conn | null = null;
      try {
        server = await Deno.connect({ hostname: host, port });
        await pipeBothWays(client, server);
      } catch {
        // Relay target unreachable for this connection.
      } finally {
        try {
          client.close();
        } catch {
          // Already closed.
        }
        try {
          server?.close();
        } catch {
          // Already closed.
        }
      }
    })();
  }
}

async function main(): Promise<void> {
  try {
    await Deno.writeTextFile(PID_FILE, String(Deno.pid));
  } catch {
    console.warn('localGateway: could not write PID file (continuing)');
  }
  const server = Deno.serve(
    {
      hostname: '127.0.0.1',
      port: GATEWAY_PORT,
      onError: () =>
        gatewayJson(500, { error_code: 'gateway_error', message: 'Local gateway error.' }),
    },
    route
  );
  console.log(`localGateway: HTTP gateway listening on 127.0.0.1:${GATEWAY_PORT}`);
  const relayDone = startRelay();
  await Promise.race([server.finished, relayDone]);
}

if (import.meta.main) {
  await main();
}