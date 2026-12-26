import { computeProgramWeek } from '../plans/planDocument.ts';
import {
  applyGuestMergeTransaction,
  captureWorkspaceRevision,
  clearWorkspace,
  getProfile,
  hasWorkspaceData,
  listOutbox,
  listPlans,
  promoteGuestToUser,
  restoreCloudWorkspace,
} from './localWorkspace.ts';
import { getSupabaseClient } from './supabaseClient.ts';
import { reconcileSubscription, type ReconcileResult } from './stripeClient.ts';
import {
  CloudSnapshotError,
  enqueuePlanActivationSync,
  enqueuePlanUpsertSync,
  enqueueProfileSync,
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
  reserved_plans: number;
  period_end: string | null;
  cancel_at_period_end: boolean;
  has_active_cloud_data: boolean;
  active_plan_activated_at: string | null;
}

export type PostSignInResolution =
  | { kind: 'ready'; quota: ProQuotaStatus }
  | { kind: 'unpaid'; quota: ProQuotaStatus; keepGuest: true }
  | { kind: 'expired_pro'; quota: ProQuotaStatus; keepGuest: true }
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

export async function updateAccountPassword(newPassword: string): Promise<void> {
  const client = requireClient();
  const { error } = await client.auth.updateUser({ password: newPassword });
  if (error) throw new Error(error.message);
}

export interface PostSignInDeps {
  getQuotaStatus: () => Promise<ProQuotaStatus>;
  reconcile: () => Promise<ReconcileResult>;
  fetchCloudSnapshot: (userId: string) => Promise<CloudWorkspaceSnapshot>;
}

function createDefaultPostSignInDeps(): PostSignInDeps {
  return {
    getQuotaStatus: async () => {
      const client = requireClient();
      const { data, error } = await client.rpc('get_pro_quota_status');
      if (error || !data) {
        throw new Error(error?.message ?? 'Unable to verify Pro status.');
      }
      return data as ProQuotaStatus;
    },
    reconcile: () => reconcileSubscription(),
    fetchCloudSnapshot: (userId) => fetchCloudWorkspaceSnapshot(userId),
  };
}

export async function resolvePostSignInWorkspace(
  userId: string,
  options?: { reconcile?: boolean },
  customDeps?: Partial<PostSignInDeps>
): Promise<PostSignInResolution> {
  const deps = { ...createDefaultPostSignInDeps(), ...customDeps };
  let quota = await deps.getQuotaStatus();

  if (quota.status === 'none' || options?.reconcile) {
    try {
      await deps.reconcile();
      quota = await deps.getQuotaStatus();
    } catch {
      // Keep queried quota if reconcile fails temporarily
    }
  }

  if (quota.status === 'expired') {
    return { kind: 'expired_pro', quota, keepGuest: true };
  }
  if (quota.status === 'none') {
    return { kind: 'unpaid', quota, keepGuest: true };
  }

  const localGuestHasData = await hasWorkspaceData('guest');
  if (localGuestHasData && quota.has_active_cloud_data) {
    const cloudWeekNumber = quota.active_plan_activated_at
      ? computeProgramWeek(quota.active_plan_activated_at)
      : 1;
    return { kind: 'needs_merge', quota, cloudWeekNumber, source: 'cloud' };
  }

  if (quota.has_active_cloud_data) {
    const userScope = `users/${userId}` as const;
    const expectedRevision = await captureWorkspaceRevision(userScope);
    if (expectedRevision.pendingOutboxIds.length === 0) {
      const snapshot = await deps.fetchCloudSnapshot(userId);
      if (snapshot.profile === null && snapshot.plans.length === 0) {
        throw new CloudSnapshotError(
          'partial',
          'Cloud reported active data but returned an empty snapshot.'
        );
      }
      await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans, {
        expectedRevision,
      });
    }
  } else if (localGuestHasData) {
    const userScope = `users/${userId}` as const;
    const localAccountHasData = await hasWorkspaceData(userScope);
    if (localAccountHasData) {
      return { kind: 'needs_merge', quota, cloudWeekNumber: 1, source: 'local_account' };
    }
    const promoted = await promoteGuestToUser(userId);
    if (promoted.conflict) {
      return { kind: 'needs_merge', quota, cloudWeekNumber: 1, source: 'local_account' };
    }
    const [profile, plans] = await Promise.all([
      getProfile(userScope),
      listPlans(userScope),
    ]);
    for (const plan of plans) {
      if (plan.status === 'archived') {
        await enqueuePlanUpsertSync(userId, plan);
      }
    }
    const active = plans.find((p) => p.status === 'active');
    if (active && profile) {
      await enqueuePlanActivationSync(userId, profile, active, []);
    } else if (profile) {
      await enqueueProfileSync(userId, profile);
    }
  }

  return { kind: 'ready', quota };
}

export async function applyMergeChoice(
  userId: string,
  choice: 'keep_cloud' | 'keep_local',
  customDeps?: Partial<PostSignInDeps & { flush: (uid: string) => Promise<unknown> }>,
  source: 'cloud' | 'local_account' = 'cloud'
): Promise<void> {
  const deps = {
    ...createDefaultPostSignInDeps(),
    flush: (uid: string) => flushOutbox(uid),
    ...customDeps,
  };
  const userScope = `users/${userId}` as const;
  const [expectedAccountRevision, expectedGuestRevision] = await Promise.all([
    captureWorkspaceRevision(userScope),
    captureWorkspaceRevision('guest'),
  ]);

  let cloudSnapshot: CloudWorkspaceSnapshot | undefined;
  if (source === 'cloud') {
    cloudSnapshot = await deps.fetchCloudSnapshot(userId);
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

  try {
    await deps.flush(userId);
  } catch {
    // Durable merged copies, logs, preview, and pending outbox entries are already saved locally.
  }
}

export async function countPendingOutboxItems(userId: string): Promise<number> {
  const rows = await listOutbox(`users/${userId}`);
  return rows.filter((r) => r.status === 'pending').length;
}

export async function signOutWithGuard(
  userId: string | null,
  options?: { force?: boolean; syncFirst?: boolean }
): Promise<{ signedOut: boolean; pendingCount?: number }> {
  if (userId) {
    if (options?.syncFirst) {
      await flushOutbox(userId);
    }
    const pendingCount = await countPendingOutboxItems(userId);
    if (pendingCount > 0 && !options?.force) {
      return { signedOut: false, pendingCount };
    }
    await clearWorkspace(`users/${userId}`);
  }
  const client = getSupabaseClient();
  if (client) {
    await client.auth.signOut({ scope: 'local' });
  }
  return { signedOut: true };
}

export interface DeleteAccountSessionAuth {
  accessToken: string;
  userId: string | null;
}

export interface DeleteAccountClientDeps {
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
