const APPROVED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const APPROVED_STUB_HOSTS = new Set(['127.0.0.1', 'localhost', 'host.docker.internal']);
const APPROVED_SUPABASE_PORT = '54321';
const APPROVED_POSTGRES_PORT = '54322';
const APPROVED_POSTGRES_DB = '/postgres';
const APPROVED_STUB_PORT = '8787';

export const TEST_TURNSTILE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

export const APPROVED_DUMMY_GEMINI_KEY = 'stub-local-gemini-key';
export const APPROVED_DUMMY_STRIPE_KEY = 'sk_test_stub_local';

const DEFAULT_LOCAL_SUPABASE_URL = 'http://127.0.0.1:54321';
const DEFAULT_LOCAL_DB_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

export const DISPOSABLE_DB_MARKER_TABLE = '_block12_disposable_db_marker';
const DISPOSABLE_DB_MARKER_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SQL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const RUN_SUFFIX_PATTERN = /^[a-f0-9]{12,32}$/;

export const INJECTED_ROLLBACK_FAILURE_MARKER =
  'injected mid-transaction failure (issue #6 rollback test)';

export const DISPOSABLE_DB_IDENTITY_SQL =
  "SELECT current_database(), COALESCE(host(inet_server_addr()), ''), COALESCE(inet_server_port()::text, ''), COALESCE((SELECT marker FROM public._block12_disposable_db_marker WHERE id = 1), '');";

export function buildPsqlCommandArgs(dbUrl: string): string[] {
  const validatedDbUrl = assertLocalPostgresUrl(dbUrl);
  return ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', validatedDbUrl];
}

const SAFE_PSQL_ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
];

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) {
      return true;
    }
  }
  return false;
}

export function assertLocalSupabaseUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl.trim().length === 0 || hasWhitespaceOrControl(rawUrl)) {
    throw new Error('Refusing SUPABASE_URL: invalid URL format');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Refusing SUPABASE_URL: invalid URL format');
  }
  if (url.protocol !== 'http:') {
    throw new Error('Refusing SUPABASE_URL: protocol must be http:');
  }
  if (!APPROVED_LOCAL_HOSTS.has(url.hostname)) {
    throw new Error('Refusing SUPABASE_URL: host must be 127.0.0.1 or localhost');
  }
  if (url.port !== APPROVED_SUPABASE_PORT) {
    throw new Error('Refusing SUPABASE_URL: port must be 54321');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('Refusing SUPABASE_URL: embedded credentials are forbidden');
  }
  if ((url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') {
    throw new Error('Refusing SUPABASE_URL: unexpected path, query, or fragment');
  }
  return `${url.protocol}//${url.hostname}:${url.port}`;
}

export function assertLocalPostgresUrl(rawUrl: string): string {
  if (
    !rawUrl ||
    rawUrl.trim().length === 0 ||
    hasWhitespaceOrControl(rawUrl) ||
    rawUrl.includes(',')
  ) {
    throw new Error('Refusing ISSUE6_DB_URL: invalid PostgreSQL URL format');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Refusing ISSUE6_DB_URL: invalid PostgreSQL URL format');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new Error('Refusing ISSUE6_DB_URL: protocol must be postgresql: or postgres:');
  }
  if (!APPROVED_LOCAL_HOSTS.has(url.hostname)) {
    throw new Error('Refusing ISSUE6_DB_URL: host must be 127.0.0.1 or localhost');
  }
  if (url.port !== APPROVED_POSTGRES_PORT) {
    throw new Error('Refusing ISSUE6_DB_URL: port must be 54322');
  }
  if (url.pathname !== APPROVED_POSTGRES_DB) {
    throw new Error('Refusing ISSUE6_DB_URL: database must be /postgres');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('Refusing ISSUE6_DB_URL: connection query parameters and fragments are forbidden');
  }
  return rawUrl;
}

function assertLocalStubBaseUrl(rawUrl: string, varName: string): string {
  if (!rawUrl || rawUrl.trim().length === 0 || hasWhitespaceOrControl(rawUrl)) {
    throw new Error(`Refusing ${varName}: invalid URL format`);
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Refusing ${varName}: invalid URL format`);
  }
  if (url.protocol !== 'http:') {
    throw new Error(`Refusing ${varName}: protocol must be http:`);
  }
  if (!APPROVED_STUB_HOSTS.has(url.hostname)) {
    throw new Error(
      `Refusing ${varName}: host must be 127.0.0.1, localhost, or host.docker.internal`
    );
  }
  if (url.port !== APPROVED_STUB_PORT) {
    throw new Error(`Refusing ${varName}: port must be 8787`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`Refusing ${varName}: embedded credentials are forbidden`);
  }
  if ((url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') {
    throw new Error(`Refusing ${varName}: unexpected path, query, or fragment`);
  }
  return `${url.protocol}//${url.hostname}:${url.port}`;
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      throw new Error('Refusing Edge runtime env: malformed line');
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key in result && result[key] !== value) {
      throw new Error(`Refusing Edge runtime env: conflicting duplicate key ${key}`);
    }
    result[key] = value;
  }
  return result;
}

function assertApprovedDummyCredentials(
  env: Record<string, string | undefined>,
  scope: string,
  required: boolean
): void {
  if (required || env.GEMINI_API_KEY !== undefined) {
    if (env.GEMINI_API_KEY !== APPROVED_DUMMY_GEMINI_KEY) {
      throw new Error(`Refusing ${scope}: GEMINI_API_KEY must be the approved dummy test key`);
    }
  }
  if (required || env.STRIPE_SECRET_KEY !== undefined) {
    if (env.STRIPE_SECRET_KEY !== APPROVED_DUMMY_STRIPE_KEY) {
      throw new Error(`Refusing ${scope}: STRIPE_SECRET_KEY must be the approved dummy test key`);
    }
  }
}

function assertApprovedEdgeRuntimeEnv(
  runtimeEnv: Record<string, string | undefined>
): void {
  for (const varName of ['GEMINI_API_BASE_URL', 'STRIPE_API_BASE_URL'] as const) {
    const rawVal = runtimeEnv[varName];
    if (rawVal === undefined || rawVal.trim().length === 0) {
      throw new Error(`Refusing Edge runtime: ${varName} must point to local stub server`);
    }
    assertLocalStubBaseUrl(rawVal, varName);
  }
  assertApprovedDummyCredentials(runtimeEnv, 'Edge runtime', true);
  if (runtimeEnv.SUPABASE_URL !== undefined) {
    assertLocalSupabaseUrl(runtimeEnv.SUPABASE_URL);
  }
}

export function assertLocalHandlerEnv(env: Record<string, string | undefined>) {
  const stub = `http://127.0.0.1:${APPROVED_STUB_PORT}`;
  if (
    env.BLOCK12_LOCAL_EDGE !== '1' ||
    env.SUPABASE_URL !== DEFAULT_LOCAL_SUPABASE_URL ||
    env.STRIPE_API_BASE_URL !== stub ||
    env.GEMINI_API_BASE_URL !== stub
  ) {
    throw new Error('Refusing local handlers without explicit loopback configuration');
  }
  return assertSafeIntegrationEnv(env, {
    ...INTEGRATION_SUITE_SAFETY_OPTIONS.stage2EdgeFunctions,
    edgeRuntimeEnv: env,
  });
}

interface SafeIntegrationEnvOptions {
  requireEdgeRuntime?: boolean;
  edgeRuntimeEnv?: Record<string, string | undefined> | null;
}

export const INTEGRATION_SUITE_SAFETY_OPTIONS: Record<
  | 'stage2EdgeFunctions'
  | 'issue6CommitRpc'
  | 'issue6RollbackPsql'
  | 'hc04PlanActivation'
  | 'rlsCrossAccountIsolation',
  SafeIntegrationEnvOptions
> = {
  stage2EdgeFunctions: { requireEdgeRuntime: true, edgeRuntimeEnv: null },
  issue6CommitRpc: {},
  issue6RollbackPsql: {},
  hc04PlanActivation: {},
  rlsCrossAccountIsolation: {},
};

export function assertDisposableDbMarker(raw: string | undefined): string {
  if (!raw || !DISPOSABLE_DB_MARKER_PATTERN.test(raw)) {
    throw new Error(
      'Refusing live integration test: DISPOSABLE_DB_MARKER must be a 16-128 char [A-Za-z0-9_-] run marker'
    );
  }
  return raw;
}

export function assertSafeIntegrationEnv(
  env: Record<string, string | undefined>,
  options?: SafeIntegrationEnvOptions
): { supabaseUrl: string; dbUrl: string; disposableDbMarker: string } {
  const supabaseUrl = assertLocalSupabaseUrl(env.SUPABASE_URL ?? DEFAULT_LOCAL_SUPABASE_URL);
  const dbUrl = assertLocalPostgresUrl(env.ISSUE6_DB_URL ?? DEFAULT_LOCAL_DB_URL);
  const disposableDbMarker = assertDisposableDbMarker(env.DISPOSABLE_DB_MARKER);
  const requireEdgeRuntime = Boolean(options?.requireEdgeRuntime);

  for (const varName of ['GEMINI_API_BASE_URL', 'STRIPE_API_BASE_URL'] as const) {
    const rawVal = env[varName];
    if (requireEdgeRuntime) {
      if (rawVal === undefined || rawVal.trim().length === 0) {
        throw new Error(`Refusing live integration test: ${varName} must point to local stub server`);
      }
      assertLocalStubBaseUrl(rawVal, varName);
    } else if (rawVal !== undefined) {
      assertLocalStubBaseUrl(rawVal, varName);
    }
  }

  assertApprovedDummyCredentials(env, 'live integration test', requireEdgeRuntime);

  if (requireEdgeRuntime) {
    if (!options?.edgeRuntimeEnv) {
      throw new Error(
        'Refusing Edge Function integration test: cannot verify actual Edge runtime simulator configuration; execution is blocked until runtime isolation is established'
      );
    }
    assertApprovedEdgeRuntimeEnv(options.edgeRuntimeEnv);
  }

  return { supabaseUrl, dbUrl, disposableDbMarker };
}

export function buildSafePsqlEnv(
  sourceEnv: Record<string, string | undefined>
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_PSQL_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (val !== undefined) {
      safe[key] = val;
    }
  }
  return safe;
}

function isApprovedDbServerAddr(addr: string): boolean {
  if (addr === '127.0.0.1' || addr === '::1') {
    return true;
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!match) {
    return false;
  }
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return false;
  }
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function assertDisposableDbIdentity(identityRow: string, expectedMarker: string): void {
  assertDisposableDbMarker(expectedMarker);
  const parts = identityRow.trim().split('|');
  if (parts.length !== 4) {
    throw new Error('Refusing destructive DB test: invalid database identity response');
  }
  const [dbName, serverAddr, serverPort, dbMarker] = parts;
  if (dbName !== 'postgres') {
    throw new Error('Refusing destructive DB test: database name is not postgres');
  }
  if (serverPort !== '5432' && serverPort !== '54322') {
    throw new Error('Refusing destructive DB test: unexpected database server port');
  }
  if (!isApprovedDbServerAddr(serverAddr)) {
    throw new Error('Refusing destructive DB test: database server address is not local or private');
  }
  if (dbMarker !== expectedMarker) {
    throw new Error('Refusing destructive DB test: disposable database marker is missing or mismatched');
  }
}

export async function verifyDisposableDatabase(params: {
  expectedMarker: string;
  readApiMarker: () => Promise<string | null>;
  readPsqlIdentity?: () => Promise<string>;
}): Promise<void> {
  const expectedMarker = assertDisposableDbMarker(params.expectedMarker);
  const apiMarker = await params.readApiMarker();
  if (apiMarker !== expectedMarker) {
    throw new Error(
      'Refusing live integration test: Supabase API disposable database marker is missing or mismatched'
    );
  }
  if (params.readPsqlIdentity) {
    const identityRow = await params.readPsqlIdentity();
    assertDisposableDbIdentity(identityRow, expectedMarker);
  }
}

export function buildScopedRollbackProbeSql(params: {
  runSuffix: string;
  userId: string;
  idempotencyKey: string;
  intakeFingerprint: string;
  expectedMarker: string;
}): string {
  if (!RUN_SUFFIX_PATTERN.test(params.runSuffix)) {
    throw new Error('Refusing rollback probe: invalid runSuffix');
  }
  if (!UUID_PATTERN.test(params.userId)) {
    throw new Error('Refusing rollback probe: invalid userId');
  }
  if (
    !SAFE_SQL_TOKEN_PATTERN.test(params.idempotencyKey) ||
    !SAFE_SQL_TOKEN_PATTERN.test(params.intakeFingerprint)
  ) {
    throw new Error('Refusing rollback probe: invalid idempotencyKey or intakeFingerprint');
  }
  const expectedMarker = assertDisposableDbMarker(params.expectedMarker);
  const fnName = `private.issue6_rb_fail_${params.runSuffix}`;
  const trigName = `issue6_rb_fail_${params.runSuffix}`;
  return [
    'BEGIN;',
    'DO $$',
    'DECLARE',
    '  v_addr text := COALESCE(pg_catalog.host(pg_catalog.inet_server_addr()), \'\');',
    '  v_port text := COALESCE(pg_catalog.inet_server_port()::text, \'\');',
    '  v_marker text := COALESCE((SELECT marker FROM public._block12_disposable_db_marker WHERE id = 1), \'\');',
    'BEGIN',
    '  IF pg_catalog.current_database() <> \'postgres\'',
    '     OR v_port NOT IN (\'5432\', \'54322\')',
    '     OR NOT (v_addr IN (\'127.0.0.1\', \'::1\') OR v_addr ~ \'^(10\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.|192\\.168\\.)\')',
    `     OR v_marker IS DISTINCT FROM '${expectedMarker}' THEN`,
    '    RAISE EXCEPTION \'Refusing rollback probe: disposable database identity or marker mismatch\';',
    '  END IF;',
    'END;',
    '$$;',
    `CREATE FUNCTION ${fnName}() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$`,
    'BEGIN',
    `  IF NEW.user_id = '${params.userId}'::uuid AND NEW.idempotency_key = '${params.idempotencyKey}' THEN`,
    `    RAISE EXCEPTION '${INJECTED_ROLLBACK_FAILURE_MARKER}';`,
    '  END IF;',
    '  RETURN NEW;',
    'END;',
    '$$;',
    `CREATE TRIGGER ${trigName}`,
    '  BEFORE INSERT OR UPDATE ON private.pro_generation_idempotency',
    '  FOR EACH ROW',
    `  WHEN (NEW.user_id = '${params.userId}'::uuid AND NEW.idempotency_key = '${params.idempotencyKey}')`,
    `  EXECUTE FUNCTION ${fnName}();`,
    'CREATE TEMP TABLE _rb_probe (caught_error text, reservation_status text, idem_count integer) ON COMMIT DROP;',
    'DO $$',
    'DECLARE',
    '  v_err text := \'\';',
    '  v_status text;',
    '  v_count integer;',
    'BEGIN',
    '  BEGIN',
    `    PERFORM public.service_commit_lease_and_save_result('${params.idempotencyKey}', '${params.userId}'::uuid, '${params.intakeFingerprint}', '{"blueprint":{"tag":"rollback-probe"}}'::jsonb, 900);`,
    '  EXCEPTION WHEN OTHERS THEN',
    '    v_err := SQLERRM;',
    '  END;',
    `  SELECT status INTO v_status FROM private.pro_quota_reservations WHERE user_id = '${params.userId}'::uuid AND idempotency_key = '${params.idempotencyKey}';`,
    `  SELECT count(*) INTO v_count FROM private.pro_generation_idempotency WHERE user_id = '${params.userId}'::uuid AND idempotency_key = '${params.idempotencyKey}';`,
    '  INSERT INTO _rb_probe (caught_error, reservation_status, idem_count) VALUES (v_err, COALESCE(v_status, \'\'), v_count);',
    'END;',
    '$$;',
    'SELECT caught_error, reservation_status, idem_count FROM _rb_probe;',
    'ROLLBACK;',
  ].join('\n');
}

export function assertRollbackProbeResult(probeOutput: string): void {
  const normalized = probeOutput.replace(/\r\n/g, '\n').trim();
  if (normalized.length === 0) {
    throw new Error('Rollback probe returned empty output');
  }
  const lines = normalized.split('\n');
  if (lines.length !== 1) {
    throw new Error(`Rollback probe expected exactly 1 result row, got ${lines.length}`);
  }
  const parts = lines[0].split('|');
  if (parts.length !== 3) {
    throw new Error('Rollback probe returned an unexpected result format');
  }
  const [caughtError, reservationStatus, idemCount] = parts;
  if (caughtError !== INJECTED_ROLLBACK_FAILURE_MARKER) {
    throw new Error('Rollback probe did not fail with the exact injected mid-transaction error');
  }
  if (reservationStatus !== 'reserved') {
    throw new Error(`Rollback probe reservation status was ${reservationStatus}, expected reserved`);
  }
  if (idemCount !== '0') {
    throw new Error(`Rollback probe idempotency count was ${idemCount}, expected 0`);
  }
}

class SafeOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeOperationError';
  }
}

function describeErrorSafely(err: unknown, fallbackLabel: string): string {
  if (err instanceof SafeOperationError) {
    return err.message;
  }
  return `${fallbackLabel} failed (raw diagnostics omitted)`;
}

export function assertConfirmedAccountDeletion(params: {
  status: number;
  body: unknown;
  expectedSubscriptionId: string;
  canceledSubscriptionIds: readonly string[];
}): void {
  if (params.status !== 200) {
    throw new SafeOperationError(`Account deletion returned HTTP ${params.status}, expected 200`);
  }
  const deleted =
    params.body !== null &&
    typeof params.body === 'object' &&
    (params.body as Record<string, unknown>).deleted === true;
  if (!deleted) {
    throw new SafeOperationError('Account deletion response did not confirm deleted === true');
  }
  if (!params.canceledSubscriptionIds.includes(params.expectedSubscriptionId)) {
    throw new SafeOperationError(
      'Expected Stripe subscription was not canceled before account deletion'
    );
  }
}

export async function deleteDisposableUser(
  deleteUser: (uid: string) => Promise<{ error: { message?: string } | null }>,
  uid: string
): Promise<void> {
  const res = await deleteUser(uid);
  if (res?.error) {
    throw new SafeOperationError('deleteUser returned an error');
  }
}

interface CleanupTask {
  label: string;
  run: () => Promise<void>;
}

export async function runWithCleanup(
  fn: () => Promise<void>,
  getCleanups: () => CleanupTask[],
  operationLabel = 'integration test'
): Promise<void> {
  let primaryDescription: string | null = null;
  try {
    await fn();
  } catch (err) {
    primaryDescription = describeErrorSafely(err, operationLabel);
  }

  const cleanupErrors: string[] = [];
  for (const task of getCleanups()) {
    try {
      await task.run();
    } catch (err) {
      cleanupErrors.push(`${task.label}: ${describeErrorSafely(err, task.label)}`);
    }
  }

  if (primaryDescription !== null) {
    if (cleanupErrors.length > 0) {
      throw new SafeOperationError(
        `${primaryDescription}; cleanup failed [${cleanupErrors.join('; ')}]`
      );
    }
    throw new SafeOperationError(primaryDescription);
  }

  if (cleanupErrors.length > 0) {
    throw new SafeOperationError(`Test cleanup failed [${cleanupErrors.join('; ')}]`);
  }
}
