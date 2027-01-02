// Block12 Section 180 — local disposable-run gateway probe (runbook §3.6).
//
// Runs INSIDE the Edge runner container after localReadiness.ts exits 0 and
// after the disposable DB marker table has been created. Probes the local
// gateway on 127.0.0.1:54321 with 8 zero-side-effect assertions:
//
//   1. /auth/v1/health          (apikey anon)              -> 200          GoTrue route
//   2. /rest/v1/subscriptions   (apikey anon,
//                                Accept-Profile: private)  -> 406 PGRST106 private NOT exposed
//   3. /rest/v1/_block12_disposable_db_marker (service)    -> 200 + marker matches env
//   4. /functions/v1/generate-plan   POST, no headers      -> 400 missing_idempotency_key
//   5. /functions/v1/stripe-billing  POST, no auth         -> 401 unauthorized
//   6. /functions/v1/stripe-webhook  POST, no signature    -> 400 invalid_signature
//   7. /functions/v1/delete-account  POST, no auth         -> 401 unauthorized
//   8. /functions/v1/nope       GET, unknown route         -> 404 gateway_not_found
//
// Collects ALL failures before summarizing; exits 1 if any assertion fails.
//
// Usage:
//   deno run --cached-only --config functions/deno.json \
//     --allow-net=127.0.0.1:54321 --allow-env \
//     functions/tests/localProbe.ts
//
// Required env: SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, DISPOSABLE_DB_MARKER.

const GATEWAY_URL = 'http://127.0.0.1:54321';

interface ProbeResult {
  name: string;
  ok: boolean;
  detail: string;
}

const results: ProbeResult[] = [];

function record(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
  console.log(`localProbe: ${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
}

interface Observed {
  status: number;
  body: string;
}

async function observe(
  path: string,
  init: RequestInit = {},
): Promise<Observed> {
  const response = await fetch(`${GATEWAY_URL}${path}`, {
    ...init,
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.text();
  return { status: response.status, body };
}

export function bodyHasCode(body: string, code: string): boolean {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      // Sec181: Edge/gateway error bodies use `error_code`, PostgREST/GoTrue use
      // `code`; match either. Non-JSON bodies keep the substring fallback.
      return record.code === code || record.error_code === code;
    }
  } catch {
    // non-JSON body; fall through to substring check
  }
  return body.includes(code);
}

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (value === undefined || value === '') {
    console.error(`localProbe: missing required env var ${name}`);
    Deno.exit(1);
  }
  return value;
}

async function main(): Promise<void> {
  const anonKey = requireEnv('SUPABASE_ANON_KEY');
  const serviceKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
  const expectedMarker = requireEnv('DISPOSABLE_DB_MARKER');

  // 1. GoTrue route through the gateway.
  try {
    const obs = await observe('/auth/v1/health', { headers: { apikey: anonKey } });
    record(
      'auth-route-gotrue-health',
      obs.status === 200,
      `HTTP ${obs.status} (expected 200)`,
    );
  } catch (err) {
    record('auth-route-gotrue-health', false, `fetch error: ${String(err)}`);
  }

  // 2. Private schema NOT exposed by PostgREST.
  try {
    const obs = await observe('/rest/v1/subscriptions?select=*', {
      headers: { apikey: anonKey, 'Accept-Profile': 'private' },
    });
    record(
      'rest-private-schema-not-exposed',
      obs.status === 406 && bodyHasCode(obs.body, 'PGRST106'),
      `HTTP ${obs.status} (expected 406 + PGRST106); body: ${obs.body.slice(0, 200)}`,
    );
  } catch (err) {
    record('rest-private-schema-not-exposed', false, `fetch error: ${String(err)}`);
  }

  // 3. Disposable DB marker readable over REST with the service role key.
  try {
    const obs = await observe('/rest/v1/_block12_disposable_db_marker?select=marker&id=eq.1', {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    let markerOk = obs.status === 200;
    let markerDetail = `HTTP ${obs.status} (expected 200)`;
    if (markerOk) {
      try {
        const rows = JSON.parse(obs.body) as Array<{ marker: string }>;
        if (Array.isArray(rows) && rows.length === 1 && rows[0].marker === expectedMarker) {
          markerDetail = `HTTP 200, marker matches DISPOSABLE_DB_MARKER`;
        } else {
          markerOk = false;
          markerDetail = `HTTP 200 but marker mismatch; body: ${obs.body.slice(0, 200)}`;
        }
      } catch {
        markerOk = false;
        markerDetail = `HTTP 200 but non-JSON body: ${obs.body.slice(0, 200)}`;
      }
    }
    record('rest-disposable-db-marker', markerOk, markerDetail);
  } catch (err) {
    record('rest-disposable-db-marker', false, `fetch error: ${String(err)}`);
  }

  // 4–7. Edge function routes reach the live handlers (unauthenticated, no side effects).
  const functionProbes: Array<{ name: string; fn: string; status: number; code: string }> = [
    { name: 'fn-generate-plan-401', fn: 'generate-plan', status: 401, code: 'unauthorized' },
    { name: 'fn-stripe-billing-401', fn: 'stripe-billing', status: 401, code: 'unauthorized' },
    { name: 'fn-stripe-webhook-400', fn: 'stripe-webhook', status: 400, code: 'invalid_signature' },
    { name: 'fn-delete-account-401', fn: 'delete-account', status: 401, code: 'unauthorized' },
  ];
  for (const probe of functionProbes) {
    try {
      const obs = await observe(`/functions/v1/${probe.fn}`, { method: 'POST' });
      record(
        probe.name,
        obs.status === probe.status && bodyHasCode(obs.body, probe.code),
        `HTTP ${obs.status} (expected ${probe.status} + ${probe.code}); body: ${obs.body.slice(0, 200)}`,
      );
    } catch (err) {
      record(probe.name, false, `fetch error: ${String(err)}`);
    }
  }

  // 8. Unknown function route -> gateway-authored 404.
  try {
    const obs = await observe('/functions/v1/nope');
    record(
      'fn-unknown-route-404',
      obs.status === 404 && bodyHasCode(obs.body, 'gateway_not_found'),
      `HTTP ${obs.status} (expected 404 + gateway_not_found); body: ${obs.body.slice(0, 200)}`,
    );
  } catch (err) {
    record('fn-unknown-route-404', false, `fetch error: ${String(err)}`);
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    `localProbe: SUMMARY ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length > 0) {
    for (const result of failed) {
      console.error(`  - ${result.name}: ${result.detail}`);
    }
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}