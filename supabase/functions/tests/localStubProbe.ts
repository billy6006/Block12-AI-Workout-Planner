// Block12 Section 180 — local standalone stub smoke probe (runbook §3.6).
//
// Runs INSIDE the Edge runner container while the standalone stub
// (localStub.ts) is still holding 127.0.0.1:8787, BEFORE the standalone stub
// is killed and the gated suite (which binds 8787 in-process) starts.
//
// Assertions (zero side effects — the stub is synthetic):
//   1. POST http://127.0.0.1:8787/v1/customers  -> 200 + id === 'cus_stub_123'
//   2. GET  http://127.0.0.1:8787/v1/customers  -> 200 + list containing cus_stub_123
//
// Exits 0 only when both pass; exits 1 otherwise.
//
// Usage:
//   deno run --cached-only --config functions/deno.json \
//     --allow-net=127.0.0.1:8787 \
//     functions/tests/localStubProbe.ts

const STUB_BASE = 'http://127.0.0.1:8787';
const EXPECTED_CUSTOMER_ID = 'cus_stub_123';

interface ProbeResult {
  name: string;
  ok: boolean;
  detail: string;
}

const results: ProbeResult[] = [];

function record(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
  console.log(`localStubProbe: ${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
}

async function probeCreate(): Promise<void> {
  try {
    const response = await fetch(`${STUB_BASE}/v1/customers`, {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
    const body = (await response.json()) as { id?: unknown };
    const ok = response.status === 200 && body.id === EXPECTED_CUSTOMER_ID;
    record(
      'stub-post-customer',
      ok,
      `HTTP ${response.status}, id=${String(body.id)} (expected 200 + ${EXPECTED_CUSTOMER_ID})`
    );
  } catch (err) {
    record('stub-post-customer', false, `fetch error: ${String(err)}`);
  }
}

async function probeList(): Promise<void> {
  try {
    const response = await fetch(`${STUB_BASE}/v1/customers`, {
      signal: AbortSignal.timeout(5_000),
    });
    const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
    const ids = Array.isArray(body.data) ? body.data.map((entry) => entry.id) : [];
    const ok =
      response.status === 200 && ids.length === 1 && ids[0] === EXPECTED_CUSTOMER_ID;
    record(
      'stub-list-customers',
      ok,
      `HTTP ${response.status}, ids=${JSON.stringify(ids)} (expected [${EXPECTED_CUSTOMER_ID}])`
    );
  } catch (err) {
    record('stub-list-customers', false, `fetch error: ${String(err)}`);
  }
}

async function main(): Promise<void> {
  await probeCreate();
  await probeList();
  const failed = results.filter((result) => !result.ok);
  console.log(`localStubProbe: SUMMARY ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}