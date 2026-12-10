import { computeProgramWeek } from '../plans/planDocument.ts';
import {
  clearWorkspace,
  getProfile,
  hasWorkspaceData,
  listOutbox,
  listPlans,
  promoteGuestToUser,
  restoreCloudWorkspace,
  saveAndActivatePlan,
  type CloudPlanRow,
  type CloudProfileRow,
} from './localWorkspace.ts';
import { getSupabaseClient } from './supabaseClient.ts';
import { reconcileSubscription, type ReconcileResult } from './stripeClient.ts';
import {
  enqueuePlanActivationSync,
  enqueuePlanUpsertSync,
  enqueueProfileSync,
  flushOutbox,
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

export function resetTurnstileLoaderForTests(): void {
  turnstileLoadPromise = null;
}

/** Lazy-loads Cloudflare Turnstile API script only when needed online on auth/deletion views. */
export async function loadTurnstileScript(): Promise<boolean> {
  const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim();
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
        resolve();
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.dataset.block12Turnstile = 'true';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Unable to load Cloudflare Turnstile verification.'));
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
  | { kind: 'needs_merge'; quota: ProQuotaStatus; cloudWeekNumber: number };

function requireClient() {
  const client = getSupabaseClient();
  if (!client) {
    throw new Error('Cloud accounts are not configured in this build.');
  }
  return client;
}

export async function signUpWithTurnstile(
  email: string,
  password: string,
  captchaToken: string
): Promise<{ userId: string | null; needsOtp: boolean }> {
  const client = requireClient();
  const { data, error } = await client.auth.signUp({
    email: email.trim().toLowerCase(),
    password,
    options: { captchaToken },
  });
  if (error) throw new Error(error.message);
  return {
    userId: data.user?.id ?? null,
    needsOtp: !data.session,
  };
}

export async function verifyOtpCode(
  email: string,
  token: string,
  type: 'signup' | 'recovery'
): Promise<{ userId: string | null }> {
  const client = requireClient();
  const { data, error } = await client.auth.verifyOtp({
    email: email.trim().toLowerCase(),
    token: token.trim(),
    type,
  });
  if (error) throw new Error(error.message);
  return { userId: data.user?.id ?? null };
}

export async function resendSignupOtp(
  email: string,
  captchaToken: string
): Promise<void> {
  const client = requireClient();
  const { error } = await client.auth.resend({
    type: 'signup',
    email: email.trim().toLowerCase(),
    options: { captchaToken },
  });
  if (error) throw new Error(error.message);
}

export async function signInWithTurnstile(
  email: string,
  password: string,
  captchaToken: string
): Promise<{ userId: string }> {
  const client = requireClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
    options: { captchaToken },
  });
  if (error || !data.user) {
    throw new Error(error?.message ?? 'Invalid login credentials.');
  }
  return { userId: data.user.id };
}

export async function sendRecoveryOtp(
  email: string,
  captchaToken: string
): Promise<void> {
  const client = requireClient();
  const { error } = await client.auth.resetPasswordForEmail(
    email.trim().toLowerCase(),
    { captchaToken }
  );
  if (error) throw new Error(error.message);
}

export async function completePasswordRecovery(
  email: string,
  token: string,
  newPassword?: string
): Promise<{ userId: string | null }> {
  const client = requireClient();
  const { data, error } = await client.auth.verifyOtp({
    email: email.trim().toLowerCase(),
    token: token.trim(),
    type: 'recovery',
  });
  if (error) throw new Error(error.message);

  if (newPassword && newPassword.length >= 8) {
    const { error: updErr } = await client.auth.updateUser({ password: newPassword });
    if (updErr) throw new Error(updErr.message);
  }
  return { userId: data.user?.id ?? null };
}

export interface PostSignInDeps {
  getQuotaStatus: () => Promise<ProQuotaStatus>;
  reconcile: () => Promise<ReconcileResult>;
  fetchCloudSnapshot: (userId: string) => Promise<{
    profile: CloudProfileRow | null;
    plans: CloudPlanRow[];
  }>;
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
    fetchCloudSnapshot: async (userId) => {
      const client = requireClient();
      const [{ data: pData }, { data: plansData }] = await Promise.all([
        client
          .from('user_profiles')
          .select('user_id, active_plan_id, sync_version, profile_data, updated_at')
          .eq('user_id', userId)
          .maybeSingle(),
        client
          .from('plans')
          .select('id, origin, status, sync_version, schema_version, plan_data, created_at, updated_at')
          .eq('user_id', userId),
      ]);
      return {
        profile: (pData as CloudProfileRow | null) ?? null,
        plans: (plansData as CloudPlanRow[] | null) ?? [],
      };
    },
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
    return { kind: 'needs_merge', quota, cloudWeekNumber };
  }

  if (quota.has_active_cloud_data) {
    const snapshot = await deps.fetchCloudSnapshot(userId);
    await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans);
  } else if (localGuestHasData) {
    await promoteGuestToUser(userId, { forceOverwrite: true });
    const [profile, plans] = await Promise.all([
      getProfile(`users/${userId}`),
      listPlans(`users/${userId}`),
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
  customDeps?: Partial<PostSignInDeps & { flush: (uid: string) => Promise<unknown> }>
): Promise<void> {
  const deps = {
    ...createDefaultPostSignInDeps(),
    flush: (uid: string) => flushOutbox(uid),
    ...customDeps,
  };
  const snapshot = await deps.fetchCloudSnapshot(userId);
  const guestPlans = await listPlans('guest');
  const guestProfile = await getProfile('guest');

  if (choice === 'keep_cloud') {
    await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans);
    const archivedGuestPlans = guestPlans.map((p) => ({
      ...p,
      scope: `users/${userId}` as const,
      status: 'archived' as const,
      syncVersion: 0,
    }));
    const existingCloud = await listPlans(`users/${userId}`);
    // Preserve cloud plans and upload local guest plans as archived
    for (const gp of archivedGuestPlans) {
      if (existingCloud.length < 20) {
        await enqueuePlanUpsertSync(userId, gp);
      }
    }
    await clearWorkspace('guest');
    await deps.flush(userId);
    return;
  }

  // keep_local: hydrate cloud first (to retain cloud profile syncVersion and archive prior cloud active plans), then overlay local guest active plan
  await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans);
  const userScope = `users/${userId}` as const;
  const activeGuestPlan =
    guestPlans.find((p) => p.status === 'active') ?? guestPlans[0] ?? null;

  if (activeGuestPlan) {
    const { plan: activated, prunedPlanIds } = await saveAndActivatePlan(userScope, {
      ...activeGuestPlan,
      syncVersion: 0,
    });
    const nextProfile = (await getProfile(userScope)) ?? {
      scope: userScope,
      schemaVersion: 1,
      syncVersion: snapshot.profile?.sync_version ?? 0,
      activePlanId: activated.id,
      intake: guestProfile?.intake ?? activated.intake,
      intakeDraft: guestProfile?.intakeDraft ?? activated.intake,
      updatedAt: new Date().toISOString(),
    };
    await enqueuePlanActivationSync(userId, nextProfile, activated, prunedPlanIds);
  } else if (guestProfile) {
    await enqueueProfileSync(userId, {
      ...guestProfile,
      scope: userScope,
      syncVersion: snapshot.profile?.sync_version ?? 0,
    });
  }

  await clearWorkspace('guest');
  await deps.flush(userId);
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

export interface DeleteAccountClientDeps {
  getAccessToken: () => Promise<string | null>;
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
    getAccessToken: async () => {
      if (!client) return null;
      const { data } = await client.auth.getSession();
      return data.session?.access_token ?? null;
    },
    fetchImpl: fetch,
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

  const token = await deps.getAccessToken();
  if (!token || !deps.supabaseUrl) {
    return {
      deleted: false,
      errorCode: 'unauthorized',
      message: 'Please sign in before deleting your account.',
    };
  }

  const resp = await deps.fetchImpl(`${deps.supabaseUrl}/functions/v1/delete-account`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: deps.anonKey,
    },
  });

  const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    return {
      deleted: false,
      errorCode: String(payload.error_code ?? 'delete_failed'),
      message: String(payload.message ?? `Account deletion failed (HTTP ${resp.status}).`),
    };
  }

  await deps.clearUserWorkspace(userId);
  await deps.signOutLocal();
  return { deleted: true };
}
