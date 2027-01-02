import { act, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PostSignInResolution } from '../../services/authService.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  getProfile,
  listOutbox,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../../services/localWorkspace.ts';
import { makeAccountPlan } from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

const uidA = '77777777-7777-4777-8777-777777777777';
const scopeA = `users/${uidA}` as const;

const mockResolvePostSignInWorkspace = vi.fn();

vi.mock('../../services/authService.ts', async () => {
  const actual = await vi.importActual<typeof import('../../services/authService.ts')>(
    '../../services/authService.ts'
  );
  return {
    ...actual,
    resolvePostSignInWorkspace: (...args: unknown[]) => mockResolvePostSignInWorkspace(...args),
  };
});

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: { id: uidA, email: 'merge@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
          },
        },
        error: null,
      }),
      signOut: async () => ({ error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
    rpc: async () => ({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 }),
  }),
}));

const mockFetchCloudSnapshot = vi.fn();

vi.mock('../../services/syncOutbox.ts', async () => {
  const actual = await vi.importActual<typeof import('../../services/syncOutbox.ts')>(
    '../../services/syncOutbox.ts'
  );
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (...args: unknown[]) => mockFetchCloudSnapshot(...args),
  };
});

vi.mock('../../services/stripeClient.ts', () => ({
  reconcileSubscription: async () => ({ status: 'active' as const, cached: false }),
}));

function Harness({ onReady }: { onReady: (s: AppStoreContextValue) => void }) {
  const s = useAppStore();
  useEffect(() => {
    onReady(s);
  });
  return null;
}

describe('Phase 2 WS4 — Explicit resolveMerge & cancelMerge flows', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/auth');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    await closeWorkspaceDb();
    await clearWorkspace('guest');
    await clearWorkspace(scopeA);
  });

  afterEach(async () => {
    await closeWorkspaceDb();
  });

  async function seedMergeScenario(source: 'local_account' | 'cloud' = 'local_account') {
    const guestPlan = { ...makeAccountPlan('Guest Merge Plan', 'free_copy_paste'), status: 'active' as const };
    const cloudPlan = { ...makeAccountPlan('Cloud Merge Plan', 'pro_ai'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake('guest', guestPlan.intake);
    await saveAndActivatePlan('guest', guestPlan);
    await saveConfirmedIntake(scopeA, cloudPlan.intake);
    await saveAndActivatePlan(scopeA, cloudPlan);
    mockFetchCloudSnapshot.mockResolvedValue({
      profile: {
        active_plan_id: cloudPlan.id,
        sync_version: 1,
        profile_data: { intake: cloudPlan.intake },
        updated_at: new Date().toISOString(),
      },
      plans: [
        {
          id: cloudPlan.id,
          origin: cloudPlan.origin,
          status: cloudPlan.status,
          sync_version: 1,
          schema_version: cloudPlan.schemaVersion,
          plan_data: cloudPlan as unknown as Record<string, unknown>,
          created_at: cloudPlan.createdAt,
          updated_at: cloudPlan.updatedAt,
        },
      ],
    });
    const resolution: PostSignInResolution = {
      kind: 'needs_merge',
      quota: {
        status: 'active',
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: true,
        active_plan_activated_at: null,
      },
      cloudWeekNumber: 1,
      source,
    };
    mockResolvePostSignInWorkspace.mockResolvedValue(resolution);
    return { guestPlan, cloudPlan };
  }

  it('resolveMerge(keep_local) activates guest plan under users/{uid}, persists across IDB reopen, sets local_only, and navigates /plan', async () => {
    const { guestPlan } = await seedMergeScenario('local_account');
    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <Harness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.mergeState).not.toBeNull();
    });
    expect(latest.mergeState?.source).toBe('local_account');
    await act(async () => {
      await latest.resolveMerge('keep_local');
    });

    expect(latest.mergeState).toBeNull();
    expect(latest.userId).toBe(uidA);
    expect(latest.syncBadgeState).not.toBe('backed_up');
    expect(window.location.pathname).toBe('/plan');

    await closeWorkspaceDb();
    const prof = await getProfile(scopeA);
    const plans = await listPlans(scopeA);
    const outbox = await listOutbox(scopeA);
    expect(prof?.activePlanId).toBe(guestPlan.id);
    expect(plans.some((p) => p.id === guestPlan.id && p.status === 'active')).toBe(true);
    expect(outbox).toEqual([]);
  });

  it('resolveMerge(keep_cloud) retains cloud plan and reports backed_up with clean outbox (source: cloud)', async () => {
    const { cloudPlan } = await seedMergeScenario('cloud');
    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <Harness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.mergeState).not.toBeNull();
    });
    expect(latest.mergeState?.source).toBe('cloud');
    await act(async () => {
      await latest.resolveMerge('keep_cloud');
    });

    expect(latest.mergeState).toBeNull();
    expect(latest.syncBadgeState).toBe('backed_up');
    expect(window.location.pathname).toBe('/plan');

    await closeWorkspaceDb();
    const prof = await getProfile(scopeA);
    expect(prof?.activePlanId).toBe(cloudPlan.id);
    expect(await listOutbox(scopeA)).toEqual([]);
  });

  it('cancelMerge clears mergeState and navigates to / without mutating workspaces', async () => {
    const { cloudPlan } = await seedMergeScenario();
    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <Harness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.mergeState).not.toBeNull();
    });
    await act(async () => {
      latest.cancelMerge();
    });

    expect(latest.mergeState).toBeNull();
    expect(window.location.pathname).toBe('/');
    expect((await getProfile(scopeA))?.activePlanId).toBe(cloudPlan.id);
  });
});
