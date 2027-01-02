// Block12 Section 180 — local disposable-run readiness poller (runbook §3.6).
//
// Runs INSIDE the Edge runner container after the gateway and stub are
// launched. Polls every required endpoint with bounded retries and exits 0
// only when all are healthy, 1 on timeout. Every step in the runbook checks
// $LASTEXITCODE against this script.
//
// Checks:
//   1. GoTrue        GET  http://127.0.0.1:9999/health           -> 200
//   2. PostgREST     GET  http://127.0.0.1:3000/                 -> 200
//   3. Gateway HTTP  TCP  127.0.0.1:54321 accepts                (listener up)
//   4. PG relay TCP  TCP  127.0.0.1:54322 accepts                (listener up)
//
// Usage:
//   deno run --cached-only --config functions/deno.json \
//     --allow-net=127.0.0.1:9999,127.0.0.1:3000,127.0.0.1:54321,127.0.0.1:54322 \
//     --allow-env \
//     functions/tests/localReadiness.ts

const GOTRUE_HEALTH_URL = 'http://127.0.0.1:9999/health';
const POSTGREST_ROOT_URL = 'http://127.0.0.1:3000/';
const GATEWAY_ADDR = { hostname: '127.0.0.1', port: 54321 } as const;
const RELAY_ADDR = { hostname: '127.0.0.1', port: 54322 } as const;
const POLL_INTERVAL_MS = 700;
const REQUEST_TIMEOUT_MS = 2_500;

async function httpCheck(url: string, expectedStatus: number): Promise<string | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await response.body?.cancel();
    if (response.status !== expectedStatus) {
      return `${url} returned HTTP ${response.status}, expected ${expectedStatus}`;
    }
    return null;
  } catch (err) {
    return `${url} unreachable (${err instanceof Error ? err.message : String(err)})`;
  }
}

async function tcpCheck(label: string, addr: { hostname: string; port: number }): Promise<string | null> {
  try {
    const conn = await Deno.connect(addr);
    await conn.close();
    return null;
  } catch (err) {
    return `${label} 127.0.0.1:${addr.port} unreachable (${err instanceof Error ? err.message : String(err)})`;
  }
}

interface ReadinessCheck {
  label: string;
  run: () => Promise<string | null>;
}

const CHECKS: ReadinessCheck[] = [
  { label: 'gotrue-health', run: () => httpCheck(GOTRUE_HEALTH_URL, 200) },
  { label: 'postgrest-root', run: () => httpCheck(POSTGREST_ROOT_URL, 200) },
  { label: 'gateway-listener', run: () => tcpCheck('gateway', GATEWAY_ADDR) },
  { label: 'pg-relay-listener', run: () => tcpCheck('relay', RELAY_ADDR) },
];

async function main(): Promise<void> {
  const timeoutMs = Number(Deno.env.get('READINESS_TIMEOUT_MS') ?? '90000');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    console.error('localReadiness: invalid READINESS_TIMEOUT_MS');
    Deno.exit(1);
  }
  const deadline = Date.now() + timeoutMs;
  const failures = new Map<string, string>();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    failures.clear();
    const results = await Promise.all(CHECKS.map(async (check) => ({ check, reason: await check.run() })));
    for (const { check, reason } of results) {
      if (reason !== null) {
        failures.set(check.label, reason);
      }
    }
    if (failures.size === 0) {
      console.log(`localReadiness: READINESS OK after ${attempt} attempt(s)`);
      return;
    }
    if (Date.now() >= deadline) {
      console.error(`localReadiness: timed out after ${timeoutMs} ms (${attempt} attempts):`);
      for (const reason of failures.values()) {
        console.error(`  - ${reason}`);
      }
      Deno.exit(1);
    }
    console.log(
      `localReadiness: attempt ${attempt}, waiting on: ${[...failures.keys()].join(', ')}`
    );
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

if (import.meta.main) {
  await main();
}