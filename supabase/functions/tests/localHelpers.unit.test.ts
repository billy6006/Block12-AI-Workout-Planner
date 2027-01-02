// Block12 Section 181 — offline unit tests for the local disposable-run helpers
// (runbook §3.6): the in-process function gateway routes, the bidirectional TCP
// relay pump, the probe body-code matcher, and the synthetic HS256 JWT signer.
// No Docker, no containers, no live services: `route()` is called in-process with
// synthetic Requests (every asserted branch short-circuits before any network I/O:
// missing idempotency key / missing Authorization / missing Stripe signature, or
// the gateway's own 404s), and `pipeBothWays()` runs over real loopback sockets
// on an ephemeral port.
import { assertEquals } from '@std/assert';
import { pipeBothWays, route } from './localGateway.ts';
import { bodyHasCode } from './localProbe.ts';
import { signHs256 } from './localJwt.ts';

function decodeJwtPart(part: string): Record<string, unknown> {
  const padded = part.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

Deno.test('Sec181: localGateway route dispatches /functions/v1/* to the real handlers and 404s unknown, empty, over-matched, and sub-path names', async () => {
  const envNames = [
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'STRIPE_SECRET_KEY',
    'BILLING_HASH_HMAC_SECRET',
  ];
  const savedEnv = envNames.map((k) => Deno.env.get(k) ?? null);
  // createLive*Deps() constructs the service client eagerly, which requires both
  // env vars to be non-empty (no network call is made with them).
  Deno.env.set('SUPABASE_URL', 'http://127.0.0.1:54321');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-dummy-s181');
  Deno.env.set('STRIPE_SECRET_KEY', 'sk_test_stub_local');
  Deno.env.set('BILLING_HASH_HMAC_SECRET', 'billing-hash-dummy-s181');
  const post = async (pathname: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await route(
      new Request(`http://127.0.0.1:54321${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const expectDispatch = async (pathname: string, status: number, errorCode: string): Promise<void> => {
    const observed = await post(pathname);
    assertEquals(observed.status, status, `Sec181: expected status ${status} for ${pathname}`);
    assertEquals(observed.body.error_code, errorCode, `Sec181: expected ${errorCode} for ${pathname}`);
  };
  try {
    // Each real handler fails closed on its FIRST guard, offline, with no network.
    await expectDispatch('/functions/v1/generate-plan', 401, 'unauthorized');
    await expectDispatch('/functions/v1/stripe-billing', 401, 'unauthorized');
    await expectDispatch('/functions/v1/stripe-webhook', 400, 'invalid_signature');
    await expectDispatch('/functions/v1/delete-account', 401, 'unauthorized');

    // Unknown name, trailing slash (empty name), prefix over-match without a slash,
    // the bare prefix, and a trailing sub-path all 404 gateway_not_found.
    for (const badPath of [
      '/functions/v1/nope',
      '/functions/v1/',
      '/functions/v1foo',
      '/functions/v1',
      '/functions/v1/generate-plan/extra',
    ]) {
      const observed = await post(badPath);
      assertEquals(observed.status, 404, `Sec181: expected 404 for ${badPath}`);
      assertEquals(observed.body.error_code, 'gateway_not_found', `Sec181: expected gateway_not_found for ${badPath}`);
    }
  } finally {
    envNames.forEach((k, i) => {
      const v = savedEnv[i];
      if (v === null) Deno.env.delete(k);
      else Deno.env.set(k, v);
    });
  }
});

Deno.test('Sec181: bodyHasCode matches both code and error_code and keeps the non-JSON fallback', () => {
  // PostgREST/GoTrue-style `code` bodies.
  assertEquals(bodyHasCode('{"code":"PGRST106"}', 'PGRST106'), true);
  // Edge/gateway-style `error_code` bodies (the Sec180 probes never matched these).
  assertEquals(bodyHasCode('{"error_code":"unauthorized"}', 'unauthorized'), true);
  assertEquals(bodyHasCode('{"error_code":"gateway_not_found","message":"x"}', 'gateway_not_found'), true);
  // Non-matching codes reject even when the JSON parses cleanly.
  assertEquals(bodyHasCode('{"code":"PGRST106"}', 'unauthorized'), false);
  assertEquals(bodyHasCode('{"message":"no code here"}', 'PGRST106'), false);
  // Non-JSON fallback still works.
  assertEquals(bodyHasCode('gateway_not_found', 'gateway_not_found'), true);
  assertEquals(bodyHasCode('plain text', 'unauthorized'), false);
});

Deno.test('Sec181: pipeBothWays transfers distinct payloads simultaneously in both directions without corruption, including chunked/partial writes', async () => {
  const pattern = (offset: number, modulus: number): Uint8Array => {
    const data = new Uint8Array(200_000);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * offset + modulus) % 251;
    return data;
  };
  const clientToServerPayload = pattern(3, 7);
  const serverToClientPayload = pattern(11, 5);

  // Topology mirrors the relay: pipeBothWays(relayClient, relayServer) consumes
  // EVERY byte on both conns, so the test endpoints must sit at both ends:
  //   testA -> relayClient ==[pipe]== relayServer -> testB
  // Each conn then has exactly one test-side reader/writer and no pump races.
  const listenerA = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const listenerB = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const acceptA = listenerA.accept();
  const acceptB = listenerB.accept();
  const testA = await Deno.connect({ hostname: '127.0.0.1', port: (listenerA.addr as Deno.NetAddr).port });
  const relayClient = await acceptA;
  const testB = await Deno.connect({ hostname: '127.0.0.1', port: (listenerB.addr as Deno.NetAddr).port });
  const relayServer = await acceptB;
  listenerA.close();
  listenerB.close();

  const readExact = async (conn: Deno.Conn, length: number): Promise<Uint8Array> => {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const read = await conn.read(out.subarray(offset));
      if (read === null) throw new Error('Sec181: connection closed before full payload arrived');
      offset += read;
    }
    return out;
  };
  // Deliberately small chunks (7 and 11 bytes) to force many partial reads/writes.
  const writeChunks = async (conn: Deno.Conn, data: Uint8Array, chunk: number): Promise<void> => {
    for (let i = 0; i < data.length; i += chunk) {
      await conn.write(data.subarray(i, Math.min(i + chunk, data.length)));
    }
  };

  const pipe = pipeBothWays(relayClient, relayServer);
  const writes = Promise.all([
    writeChunks(testA, clientToServerPayload, 7),
    writeChunks(testB, serverToClientPayload, 11),
  ]);
  const [receivedAB, receivedBA] = await Promise.all([
    readExact(testB, clientToServerPayload.length),
    readExact(testA, serverToClientPayload.length),
  ]);
  await writes;
  assertEquals(receivedAB.length, clientToServerPayload.length);
  assertEquals(receivedBA.length, serverToClientPayload.length);
  for (let i = 0; i < receivedAB.length; i += 1) {
    if (receivedAB[i] !== clientToServerPayload[i]) {
      throw new Error(`Sec181: client->server corruption at byte ${i}`);
    }
  }
  for (let i = 0; i < receivedBA.length; i += 1) {
    if (receivedBA[i] !== serverToClientPayload[i]) {
      throw new Error(`Sec181: server->client corruption at byte ${i}`);
    }
  }
  testA.close();
  testB.close();
  await pipe;
});

Deno.test('Sec181: signHs256 produces a valid three-part HS256 JWT whose signature verifies under crypto.subtle.verify', async () => {
  const secret = 'sec181-local-jwt-secret-0123456789abcdef';
  const issuedAt = 1_767_225_600;
  const expiresAt = issuedAt + 86_400;
  const jwt = await signHs256('service_role', secret, issuedAt, expiresAt);
  const parts = jwt.split('.');
  assertEquals(parts.length, 3);
  const header = decodeJwtPart(parts[0]!);
  const payload = decodeJwtPart(parts[1]!);
  assertEquals(header, { alg: 'HS256', typ: 'JWT' });
  assertEquals(payload.role, 'service_role');
  assertEquals(payload.iss, 'supabase');
  assertEquals(payload.iat, issuedAt);
  assertEquals(payload.exp, expiresAt);

  const encoder = new TextEncoder();
  const binaryToBytes = (part: string) => {
    const binary = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const signingInput = encoder.encode(`${parts[0]}.${parts[1]}`);
  const signature = binaryToBytes(parts[2]!);
  const importVerifyKey = (value: string) =>
    crypto.subtle.importKey('raw', encoder.encode(value), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const goodKey = await importVerifyKey(secret);
  const badKey = await importVerifyKey(`${secret}-wrong`);
  assertEquals(await crypto.subtle.verify('HMAC', goodKey, signature, signingInput), true);
  assertEquals(await crypto.subtle.verify('HMAC', badKey, signature, signingInput), false);
});