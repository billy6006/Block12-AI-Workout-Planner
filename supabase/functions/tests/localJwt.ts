// Block12 Section 180 — local disposable-run helper (runbook §3.6).
//
// Signs the two synthetic HS256 Supabase JWTs (anon + service_role) from the
// disposable run's GOTRUE_JWT_SECRET so the runbook never stores or prints a
// long-lived secret by hand. PostgREST (PGRST_JWT_SECRET) and GoTrue share the
// same secret, so both trust these tokens.
//
// Usage (inside the runner container):
//   GOTRUE_JWT_SECRET=<secret> deno run --allow-env functions/tests/localJwt.ts
// Output (stdout, one KEY=VALUE per line):
//   SUPABASE_ANON_KEY=<jwt>
//   SUPABASE_SERVICE_ROLE_KEY=<jwt>

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signHs256(
  role: 'anon' | 'service_role',
  secret: string,
  issuedAt: number,
  expiresAt: number
): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = base64UrlEncode(
    encoder.encode(
      JSON.stringify({ role, iss: 'supabase', iat: issuedAt, exp: expiresAt })
    )
  );
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function main(): Promise<void> {
  const secret = (Deno.env.get('GOTRUE_JWT_SECRET') ?? '').trim();
  if (secret.length < 32) {
    console.error('localJwt: GOTRUE_JWT_SECRET must be set and at least 32 characters');
    Deno.exit(1);
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + 7 * 86_400;
  const anonKey = await signHs256('anon', secret, issuedAt, expiresAt);
  const serviceKey = await signHs256('service_role', secret, issuedAt, expiresAt);
  console.log(`SUPABASE_ANON_KEY=${anonKey}`);
  console.log(`SUPABASE_SERVICE_ROLE_KEY=${serviceKey}`);
}

if (import.meta.main) {
  await main();
}