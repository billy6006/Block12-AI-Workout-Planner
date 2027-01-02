import {
  applyGuestMergeTransaction,
  captureAccountWorkspaceState,
  captureWorkspaceRevision,
  clearWorkspace,
  CloudRestoreBlockedError,
  decideAutoCloudRestore,
  getOutboxEnqueueSeq,
  getWorkspaceContentSeq,
  getWorkspaceDataSeq,
  hasMeaningfulLocalData,
  listOutbox,
  restoreCloudWorkspace,
  revisionsEqual,
} from './localWorkspace.ts';
import { getSupabaseClient } from './supabaseClient.ts';
import {
  InvalidSubscriptionResponseError,
  reconcileSubscription,
  type ReconcileResult,
} from './stripeClient.ts';
import {
  CloudSnapshotError,
  fetchCloudWorkspaceSnapshot,
  flushOutbox,
  type CloudWorkspaceSnapshot,
} from './syncOutbox.ts';

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement | string,
        opts: {
          sitekey: string;
          callback: (token: string) => void;
          'error-callback'?: () => void;
          'expired-callback'?: () => void;
          theme?: 'dark' | 'light';
        }
      ) => string;
      reset: (widgetId?: string) => void;
      remove?: (widgetId: string) => void;
    };
  }
}

let turnstileLoadPromise: Promise<void> | null = null;

export function getTurnstileSiteKey(): string {
  return import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() ?? '';
}

export function resetTurnstileLoaderForTests(): void {
  turnstileLoadPromise = null;
}

export async function loadTurnstileScript(): Promise<boolean> {
  const siteKey = getTurnstileSiteKey();
  if (!siteKey) {
    return false;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  if (window.turnstile) {
    return true;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return false;
  }

  if (!turnstileLoadPromise) {
    turnstileLoadPromise = new Promise<void>((resolve, reject) => {
      const existing = document.querySelector('script[data-block12-turnstile]');
      if (existing) {
        if (window.turnstile) {
          resolve();
          return;
        }
        existing.remove();
      }
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.dataset.block12Turnstile = 'true';
      script.onload = () => {
        if (!window.turnstile) {
          script.remove();
          turnstileLoadPromise = null;
          reject(
            new Error('Unable to load human verification. Check your connection and try again.')
          );
          return;
        }
        resolve();
      };
      script.onerror = () => {
        script.remove();
        turnstileLoadPromise = null;
        reject(
          new Error('Unable to load human verification. Check your connection and try again.')
        );
      };
      document.head.appendChild(script);
    });
  }

  await turnstileLoadPromise;
  return Boolean(window.turnstile);
}

export interface ProQuotaStatus {
  status: 'active' | 'in_grace_period' | 'expired' | 'none';
  remaining_plans: number;
  used_plans?: number;
  committed_plans?: number;
  reserved_plans: number;
  quota_limit?: number | null;
  period_end: string | null;
  cancel_at_period_end: boolean;
  has_active_cloud_data: boolean;
  active_plan_activated_at: string | null;
}

export type PostSignInSyncState =
  | 'backed_up'
  | 'local_only'
  | 'pending_sync'
  | 'sync_failed'
  | 'conflict_local_cloud';

const VALID_PRO_QUOTA_STATUSES = new Set<ProQuotaStatus['status']>([
  'active',
  'in_grace_period',
  'expired',
  'none',
]);

const ISO_OR_PG_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)?)?$/i;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

function isValidNullableTimestamp(value: unknown): value is string | null {
  if (value === null) {
    return true;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  const match = ISO_OR_PG_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    return false;
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return false;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) {
      return false;
    }
  }
  if (match[8] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = match[9] !== undefined ? Number(match[9]) : 0;
    if (tzHour > 23 || tzMin > 59) {
      return false;
    }
  }
  return Number.isFinite(Date.parse(trimmed));
}

export function parseProQuotaStatus(raw: unknown): ProQuotaStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.status !== 'string' || !VALID_PRO_QUOTA_STATUSES.has(obj.status as ProQuotaStatus['status'])) {
    return null;
  }
  if (
    typeof obj.remaining_plans !== 'number' ||
    !Number.isSafeInteger(obj.remaining_plans) ||
    obj.remaining_plans < 0
  ) {
    return null;
  }
  if (
    typeof obj.reserved_plans !== 'number' ||
    !Number.isSafeInteger(obj.reserved_plans) ||
    obj.reserved_plans < 0 ||
    (obj.used_plans !== undefined && (
      typeof obj.used_plans !== 'number' ||
      !Number.isSafeInteger(obj.used_plans) ||
      obj.used_plans < obj.reserved_plans
    ))
  ) {
    return null;
  }
  if (typeof obj.cancel_at_period_end !== 'boolean' || typeof obj.has_active_cloud_data !== 'boolean') {
    return null;
  }
  if (!isValidNullableTimestamp(obj.period_end)) {
    return null;
  }
  if (!isValidNullableTimestamp(obj.active_plan_activated_at)) {
    return null;
  }
  if (
    obj.committed_plans !== undefined &&
    (typeof obj.committed_plans !== 'number' ||
      !Number.isSafeInteger(obj.committed_plans) ||
      obj.committed_plans < 0)
  ) {
    return null;
  }
  if (
    obj.quota_limit !== undefined &&
    obj.quota_limit !== null &&
    (typeof obj.quota_limit !== 'number' ||
      !Number.isSafeInteger(obj.quota_limit) ||
      obj.quota_limit < 0)
  ) {
    return null;
  }
  return {
    status: obj.status as ProQuotaStatus['status'],
    remaining_plans: obj.remaining_plans,
    ...(obj.used_plans !== undefined && { used_plans: obj.used_plans }),
    ...(obj.committed_plans !== undefined && { committed_plans: obj.committed_plans }),
    reserved_plans: obj.reserved_plans,
    ...(obj.quota_limit !== undefined && { quota_limit: obj.quota_limit }),
    period_end: obj.period_end,
    cancel_at_period_end: obj.cancel_at_period_end,
    has_active_cloud_data: obj.has_active_cloud_data,
    active_plan_activated_at: obj.active_plan_activated_at,
  };
}

export type PostSignInResolution =
  | {
      kind: 'ready';
      quota: ProQuotaStatus;
      syncState?: PostSignInSyncState;
      verifiedContentSeq?: number;
    }
  | { kind: 'unpaid'; quota: ProQuotaStatus }
  | { kind: 'expired_pro'; quota: ProQuotaStatus }
  | { kind: 'unverified' }
  | {
      kind: 'needs_merge';
      quota: ProQuotaStatus;
      cloudWeekNumber: number;
      source: 'cloud' | 'local_account';
    };

function requireClient() {
  const client = getSupabaseClient();
  if (!client) {
    throw new Error('Cloud accounts are not configured in this build.');
  }
  return client;
}

function requireCaptchaToken(captchaToken: string): string {
  const trimmed = captchaToken.trim();
  if (!trimmed) {
    throw new Error('Please complete human verification before continuing.');
  }
  return trimmed;
}

export async function signUpWithTurnstile(
  email: string,
  password: string,
  captchaToken: string
): Promise<{ userId: string | null; needsConfirmation: boolean }> {
  const token = requireCaptchaToken(captchaToken);
  const client = requireClient();
  const emailRedirectTo =
    typeof window !== 'undefined' ? `${window.location.origin}/auth` : undefined;
  const { data, error } = await client.auth.signUp({
    email: email.trim().toLowerCase(),
    password,
    options: {
      captchaToken: token,
      emailRedirectTo,
    },
  });
  if (error) throw new Error(error.message);
  return {
    userId: data.user?.id ?? null,
    needsConfirmation: !data.session,
  };
}

export async function resendSignupConfirmation(
  email: string,
  captchaToken: string
): Promise<void> {
  const token = requireCaptchaToken(captchaToken);
  const client = requireClient();
  const emailRedirectTo =
    typeof window !== 'undefined' ? `${window.location.origin}/auth` : undefined;
  const { error } = await client.auth.resend({
    type: 'signup',
    email: email.trim().toLowerCase(),
    options: {
      captchaToken: token,
      emailRedirectTo,
    },
  });
  if (error) throw new Error(error.message);
}

export async function signInWithTurnstile(
  email: string,
  password: string,
  captchaToken: string
): Promise<{ userId: string }> {
  const token = requireCaptchaToken(captchaToken);
  const client = requireClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
    options: { captchaToken: token },
  });
  if (error || !data.user) {
    throw new Error(error?.message ?? 'Invalid login credentials.');
  }
  return { userId: data.user.id };
}

export async function sendPasswordResetEmail(
  email: string,
  captchaToken: string
): Promise<void> {
  const token = requireCaptchaToken(captchaToken);
  const client = requireClient();
  const redirectTo =
    typeof window !== 'undefined'
      ? `${window.location.origin}/auth?type=recovery`
      : undefined;
  const { error } = await client.auth.resetPasswordForEmail(
    email.trim().toLowerCase(),
    { captchaToken: token, redirectTo }
  );
  if (error) throw new Error(error.message);
}

export async function verifyAccountCode(
  email: string,
  code: string,
  type: 'email' | 'recovery',
  captchaToken: string
): Promise<void> {
  if (!/^\d{6}$/.test(code)) throw new Error('Enter the six-digit code from your email.');
  const { data, error } = await requireClient().auth.verifyOtp({
    email: email.trim().toLowerCase(),
    token: code,
    type,
    options: { captchaToken: requireCaptchaToken(captchaToken) },
  });
  if (error || !data.session) {
    throw new Error('We could not verify that code. Check your latest email or request a new code.');
  }
}

export async function updateAccountPassword(newPassword: string): Promise<void> {
  const client = requireClient();
  const { error } = await client.auth.updateUser({ password: newPassword });
  if (error) throw new Error(error.message);
}

interface PostSignInDeps {
  getQuotaStatus: () => Promise<ProQuotaStatus>;
  reconcile: () => Promise<ReconcileResult>;
  fetchCloudSnapshot: (userId: string) => Promise<CloudWorkspaceSnapshot>;
}

function createDefaultPostSignInDeps(): PostSignInDeps {
  return {
    getQuotaStatus: async () => {
      const client = requireClient();
      const { data, error } = await client.rpc('get_pro_quota_status');
      if (error) {
        throw new Error(error.message ?? 'Unable to verify Pro status.');
      }
      return data as ProQuotaStatus;
    },
    reconcile: () => reconcileSubscription(),
    fetchCloudSnapshot: (userId) => fetchCloudWorkspaceSnapshot(userId),
  };
}

async function resolveQuota(
  deps: PostSignInDeps,
  reconcile: boolean
): Promise<ProQuotaStatus | null> {
  const initial = parseProQuotaStatus(await deps.getQuotaStatus());
  if (!reconcile) return initial;
  let reconciled: ReconcileResult;
  try {
    reconciled = await deps.reconcile();
  } catch (err) {
    if (err instanceof InvalidSubscriptionResponseError) {
      return null;
    }
    return initial;
  }
  if (
    !reconciled ||
    typeof reconciled !== 'object' ||
    typeof reconciled.status !== 'string' ||
    !VALID_PRO_QUOTA_STATUSES.has(reconciled.status)
  ) {
    return null;
  }
  return parseProQuotaStatus(await deps.getQuotaStatus());
}

const MAX_ACK_COMPARISON_ATTEMPTS = 2;

export async function resolvePostSignInWorkspace(
  userId: string,
  options?: {
    reconcile?: boolean;
    isStale?: () => boolean;
    knownConflict?: boolean;
    requireCloudComparison?: boolean;
    startOutboxEnqueueSeq?: number;
  },
  customDeps?: Partial<PostSignInDeps>
): Promise<PostSignInResolution> {
  const deps = { ...createDefaultPostSignInDeps(), ...customDeps };
  const userScope = `users/${userId}` as const;
  const baselineEnqueueSeq = options?.startOutboxEnqueueSeq ?? getOutboxEnqueueSeq(userScope);
  const quota = await resolveQuota(deps, options?.reconcile ?? false);
  if (options?.isStale?.() || !quota) {
    return { kind: 'unverified' };
  }

  if (quota.status === 'expired') {
    return { kind: 'expired_pro', quota };
  }
  if (quota.status === 'none') {
    return { kind: 'unpaid', quota };
  }
  if (quota.status !== 'active' && quota.status !== 'in_grace_period') {
    return { kind: 'unverified' };
  }

  const initialContentSeq = getWorkspaceContentSeq(userScope);
  const initialEnqueueSeq = getOutboxEnqueueSeq(userScope);
  const initialDataSeq = getWorkspaceDataSeq(userScope);
  let localBefore = await captureAccountWorkspaceState(userScope);
  if (options?.isStale?.()) {
    return { kind: 'ready', quota };
  }

  let verifiedContentSeq = getWorkspaceContentSeq(userScope);
  const mustCompareCloud = Boolean(
    options?.knownConflict ||
      options?.requireCloudComparison ||
      getOutboxEnqueueSeq(userScope) !== baselineEnqueueSeq
  );

  const hasPendingOutbox = localBefore.outboxRows.some((r) => r.status === 'pending');
  const hasDeadLetterOutbox = localBefore.outboxRows.some((r) => r.status === 'dead_letter');
  const outboxSyncState: PostSignInSyncState | null = hasPendingOutbox
    ? 'pending_sync'
    : hasDeadLetterOutbox
      ? 'sync_failed'
      : null;

  if (!quota.has_active_cloud_data && !options?.knownConflict) {
    if (outboxSyncState) {
      return { kind: 'ready', quota, syncState: outboxSyncState, verifiedContentSeq };
    }
    return {
      kind: 'ready',
      quota,
      syncState: hasMeaningfulLocalData(localBefore) ? 'local_only' : 'backed_up',
      verifiedContentSeq,
    };
  }

  if (outboxSyncState && !mustCompareCloud) {
    return { kind: 'ready', quota, syncState: outboxSyncState, verifiedContentSeq };
  }

  let currentSnapshot!: CloudWorkspaceSnapshot;
  let localAfter = localBefore;
  for (let attempt = 0; attempt < MAX_ACK_COMPARISON_ATTEMPTS; attempt += 1) {
    const beforeContentSeq =
      attempt === 0 ? initialContentSeq : getWorkspaceContentSeq(userScope);
    const beforeEnqueueSeq =
      attempt === 0 ? initialEnqueueSeq : getOutboxEnqueueSeq(userScope);
    const beforeDataSeq = attempt === 0 ? initialDataSeq : getWorkspaceDataSeq(userScope);
    if (attempt > 0) {
      localBefore = await captureAccountWorkspaceState(userScope);
      if (options?.isStale?.()) {
        return { kind: 'ready', quota };
      }
    }

    currentSnapshot = await deps.fetchCloudSnapshot(userId);
    if (options?.isStale?.()) {
      return { kind: 'ready', quota };
    }

    if (
      quota.has_active_cloud_data &&
      currentSnapshot.profile === null &&
      currentSnapshot.plans.length === 0
    ) {
      throw new CloudSnapshotError(
        'partial',
        'Cloud reported active data but returned an empty snapshot.'
      );
    }

    localAfter = await captureAccountWorkspaceState(userScope);
    if (options?.isStale?.()) {
      return { kind: 'ready', quota };
    }
    if (revisionsEqual(localAfter.revision, localBefore.revision)) {
      break;
    }
    const canRetryAckOnlyChange =
      attempt + 1 < MAX_ACK_COMPARISON_ATTEMPTS &&
      getWorkspaceContentSeq(userScope) === beforeContentSeq &&
      getOutboxEnqueueSeq(userScope) === beforeEnqueueSeq &&
      getWorkspaceDataSeq(userScope) !== beforeDataSeq &&
      localAfter.revision.previewFingerprint === localBefore.revision.previewFingerprint &&
      localAfter.revision.inFlightFingerprint === localBefore.revision.inFlightFingerprint &&
      localAfter.revision.metaFingerprint === localBefore.revision.metaFingerprint &&
      JSON.stringify(localAfter.revision.exerciseLogFingerprints) ===
        JSON.stringify(localBefore.revision.exerciseLogFingerprints);
    if (!canRetryAckOnlyChange) {
      throw new CloudRestoreBlockedError(
        'concurrent_local_edit',
        'Your local data changed while checking the cloud backup. Your recent changes were kept.'
      );
    }
  }
  verifiedContentSeq = getWorkspaceContentSeq(userScope);

  const decision = decideAutoCloudRestore(localAfter, currentSnapshot.profile, currentSnapshot.plans, {
    knownConflict: options?.knownConflict,
    requireCloudComparison: mustCompareCloud,
  });
  if (decision === 'restore_empty_local') {
    await restoreCloudWorkspace(userId, currentSnapshot.profile, currentSnapshot.plans, {
      expectedRevision: localAfter.revision,
      isCanceled: options?.isStale,
    });
    verifiedContentSeq = getWorkspaceContentSeq(userScope);
    return { kind: 'ready', quota, syncState: 'backed_up', verifiedContentSeq };
  }
  if (decision === 'keep_local_equivalent') {
    return { kind: 'ready', quota, syncState: 'backed_up', verifiedContentSeq };
  }
  if (decision === 'keep_local_pending_outbox') {
    return {
      kind: 'ready',
      quota,
      syncState: localAfter.outboxRows.some((r) => r.status === 'pending')
        ? 'pending_sync'
        : 'sync_failed',
      verifiedContentSeq,
    };
  }
  return { kind: 'ready', quota, syncState: 'conflict_local_cloud', verifiedContentSeq };
}

export async function applyMergeChoice(
  userId: string,
  choice: 'keep_cloud' | 'keep_local',
  customDeps?: Partial<PostSignInDeps & { flush: (uid: string) => Promise<unknown> }>,
  source: 'cloud' | 'local_account' = 'cloud',
  options?: { isStale?: () => boolean }
): Promise<void> {
  const isStale = () => Boolean(options?.isStale?.());
  const deps = {
    ...createDefaultPostSignInDeps(),
    flush: (uid: string) => flushOutbox(uid, { isStale }),
    ...customDeps,
  };
  if (isStale()) return;
  const userScope = `users/${userId}` as const;
  const [expectedAccountRevision, expectedGuestRevision] = await Promise.all([
    captureWorkspaceRevision(userScope),
    captureWorkspaceRevision('guest'),
  ]);
  if (isStale()) return;

  let cloudSnapshot: CloudWorkspaceSnapshot | undefined;
  if (source === 'cloud') {
    cloudSnapshot = await deps.fetchCloudSnapshot(userId);
    if (isStale()) return;
    if (cloudSnapshot.profile === null && cloudSnapshot.plans.length === 0) {
      throw new CloudSnapshotError(
        'partial',
        'Your cloud backup was empty. Both your account and device plans were kept.'
      );
    }
  }

  await applyGuestMergeTransaction({
    userId,
    choice,
    source,
    expectedAccountRevision,
    expectedGuestRevision,
    cloudSnapshot,
  });
  if (isStale()) return;

  try {
    await deps.flush(userId);
  } catch {
    return;
  }
}

export async function countPendingOutboxItems(userId: string): Promise<number> {
  const rows = await listOutbox(`users/${userId}`);
  return rows.filter((r) => r.status === 'pending').length;
}

export interface SessionLike {
  expires_at?: number;
  user?: {
    id?: string | null;
    email?: string | null;
    is_anonymous?: boolean;
    email_confirmed_at?: string | null;
  } | null;
}

/**
 * Validates that a Supabase session represents an eligible, confirmed, non-anonymous
 * email/password account (and is not expired when offline).
 */
export function isEligibleAccountSession(
  session: SessionLike | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const user = session?.user;
  if (!user || typeof user.id !== 'string' || user.id.trim().length === 0) {
    return false;
  }
  if (user.is_anonymous === true) {
    return false;
  }
  if (typeof user.email !== 'string' || user.email.trim().length === 0) {
    return false;
  }
  if (user.email_confirmed_at === null || user.email_confirmed_at === '') {
    return false;
  }
  const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
  if (isOffline) {
    if (
      typeof session?.expires_at !== 'number' ||
      !Number.isFinite(session.expires_at) ||
      session.expires_at <= 0 ||
      session.expires_at * 1000 <= nowMs
    ) {
      return false;
    }
  } else if (
    session?.expires_at !== undefined &&
    (typeof session.expires_at !== 'number' ||
      !Number.isFinite(session.expires_at) ||
      session.expires_at <= 0 ||
      session.expires_at * 1000 <= nowMs)
  ) {
    return false;
  }
  return true;
}

export async function signOutWithGuard(
  userId: string | null,
  options?: {
    force?: boolean;
    syncFirst?: boolean;
    isStale?: () => boolean;
    canSync?: () => boolean;
  }
): Promise<{ signedOut: boolean; pendingCount?: number; error?: string }> {
  const isStale = () => Boolean(options?.isStale?.());
  const canSync = () => (options?.canSync ? options.canSync() : true);
  if (isStale()) {
    return { signedOut: false };
  }
  if (userId) {
    if (options?.syncFirst && canSync()) {
      const outcome = await flushOutbox(userId, {
        isStale,
        canDispatch: canSync,
      });
      if (isStale() || outcome.state === 'canceled') {
        return { signedOut: false };
      }
    }
    const pendingCount = await countPendingOutboxItems(userId);
    if (isStale()) {
      return { signedOut: false };
    }
    if (pendingCount > 0 && !options?.force) {
      return { signedOut: false, pendingCount };
    }
  }
  if (isStale()) {
    return { signedOut: false };
  }
  const client = getSupabaseClient();
  if (client) {
    try {
      const res = await client.auth.signOut({ scope: 'local' });
      if (res?.error) {
        return {
          signedOut: false,
          error: res.error.message ?? 'Unable to sign out right now.',
        };
      }
    } catch (err) {
      return {
        signedOut: false,
        error: err instanceof Error ? err.message : 'Unable to sign out right now.',
      };
    }
  }
  return { signedOut: true };
}

interface DeleteAccountSessionAuth {
  accessToken: string;
  userId: string | null;
}

interface DeleteAccountClientDeps {
  getSessionAuth: () => Promise<DeleteAccountSessionAuth | null>;
  fetchImpl: typeof fetch;
  signOutLocal: () => Promise<void>;
  clearUserWorkspace: (uid: string) => Promise<void>;
  supabaseUrl: string;
  anonKey: string;
}

export async function deleteAccountPermanently(
  userId: string,
  customDeps?: Partial<DeleteAccountClientDeps>
): Promise<{ deleted: true } | { deleted: false; errorCode: string; message: string }> {
  const client = getSupabaseClient();
  const deps: DeleteAccountClientDeps = {
    getSessionAuth: async () => {
      if (!client) return null;
      const { data } = await client.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) return null;
      return {
        accessToken,
        userId: data.session?.user?.id ?? null,
      };
    },
    fetchImpl: (input, init) => fetch(input, init),
    signOutLocal: async () => {
      if (client) {
        await client.auth.signOut({ scope: 'local' });
      }
    },
    clearUserWorkspace: (uid) => clearWorkspace(`users/${uid}`),
    supabaseUrl: (import.meta.env.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, ''),
    anonKey: (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim(),
    ...customDeps,
  };

  const sessionAuth = await deps.getSessionAuth();
  if (!sessionAuth?.accessToken || !deps.supabaseUrl) {
    return {
      deleted: false,
      errorCode: 'unauthorized',
      message: 'Please sign in before deleting your account.',
    };
  }

  if (!userId || !sessionAuth.userId || sessionAuth.userId !== userId) {
    return {
      deleted: false,
      errorCode: 'account_mismatch',
      message: 'Signed-in account changed. Please verify your password again before deleting your account.',
    };
  }

  const resp = await deps.fetchImpl(`${deps.supabaseUrl}/functions/v1/delete-account`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sessionAuth.accessToken}`,
      apikey: deps.anonKey,
    },
  });

  let parsed: unknown = null;
  let jsonValid = false;
  try {
    parsed = await resp.json();
    jsonValid = true;
  } catch {
    jsonValid = false;
  }
  const payload =
    jsonValid && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;

  if (!resp.ok) {
    return {
      deleted: false,
      errorCode: String(payload?.error_code ?? 'delete_failed'),
      message: String(payload?.message ?? `Account deletion failed (HTTP ${resp.status}).`),
    };
  }

  if (!payload || payload.deleted !== true) {
    return {
      deleted: false,
      errorCode: 'unconfirmed_deletion',
      message: 'Account deletion could not be confirmed. Your local data and session were kept.',
    };
  }

  await deps.clearUserWorkspace(userId);
  const postDeleteSession = await deps.getSessionAuth();
  if (postDeleteSession?.userId === userId) {
    await deps.signOutLocal();
  }
  return { deleted: true };
}
