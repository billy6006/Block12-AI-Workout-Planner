import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import { App } from '../../App.tsx';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  clearWorkspace,
  getProfile,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

const sampleIntake = {
  biologicalSex: 'male' as const,
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial' as const,
  primaryGoal: 'muscle_gain' as const,
  experienceLevel: 'intermediate' as const,
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30 as const,
  equipment: ['full_gym' as const],
};

function makePlan(name: string) {
  return stampBlueprintToPlanDocument(
    {
      programName: name,
      phases: [
        {
          startWeek: 1,
          endWeek: 2,
          phaseName: 'Base',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Squat',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
        {
          startWeek: 3,
          endWeek: 4,
          phaseName: 'Peak',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Squat',
                sets: 4,
                repRange: '6-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench',
                sets: 4,
                repRange: '6-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
      ],
    },
    sampleIntake,
    'pro_ai'
  );
}

function makeCloudSnapshot(planName: string): {
  profile: CloudProfileRow;
  plans: CloudPlanRow[];
} {
  const doc = makePlan(planName);
  return {
    profile: {
      active_plan_id: doc.id,
      sync_version: 2,
      profile_data: { intake: sampleIntake },
      updated_at: new Date().toISOString(),
    },
    plans: [
      {
        id: doc.id,
        origin: 'pro_ai',
        status: 'active',
        sync_version: 2,
        schema_version: SCHEMA_VERSION,
        plan_data: doc as unknown as Record<string, unknown>,
        created_at: doc.createdAt,
        updated_at: doc.updatedAt,
      },
    ],
  };
}

let mockSessionUser: { id: string; email: string } | null = null;
const mockSignOut = vi.fn(async () => ({ error: null }));
const mockSignInWithPassword = vi.fn(
  async (args: { email: string }) => ({
    data: {
      user: mockSessionUser ?? { id: 'u-a', email: args.email },
      session: {
        access_token: `tok-${mockSessionUser?.id ?? 'u-a'}`,
        user: mockSessionUser ?? { id: 'u-a', email: args.email },
      },
    },
    error: null,
  })
);
let mockRpcImpl: (fn: string, params?: Record<string, unknown>) => Promise<{
  data: unknown;
  error: { message: string } | null;
}> = async () => ({
  data: {
    status: 'active',
    remaining_plans: 3,
    reserved_plans: 0,
    period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    cancel_at_period_end: false,
    has_active_cloud_data: true,
    active_plan_activated_at: new Date().toISOString(),
  },
  error: null,
});
let mockFetchSnapshotImpl: (uid: string) => Promise<{
  profile: CloudProfileRow | null;
  plans: CloudPlanRow[];
}> = async (uid) => cloudSnapshotsByUser.get(uid) ?? { profile: null, plans: [] };

const cloudSnapshotsByUser = new Map<
  string,
  { profile: CloudProfileRow | null; plans: CloudPlanRow[] }
>();

let authStateListener:
  | ((event: string, session: { user: { id: string; email: string } } | null) => void)
  | null = null;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: mockSessionUser
            ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
            : null,
        },
      }),
      signInWithPassword: (args: { email: string; password: string }) =>
        mockSignInWithPassword(args),
      signOut: () => mockSignOut(),
      onAuthStateChange: (
        cb: (event: string, session: { user: { id: string; email: string } } | null) => void
      ) => {
        authStateListener = cb;
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                if (authStateListener === cb) authStateListener = null;
              },
            },
          },
        };
      },
    },
    rpc: (fn: string, params?: Record<string, unknown>) => mockRpcImpl(fn, params),
  }),
}));

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchSnapshotImpl(uid),
    flushOutbox: vi.fn(async () => ({ state: 'backed_up' as const })),
  };
});

describe('Account deletion response and Issue #8 workspace isolation (real AppStore)', () => {
  const origOnLine = navigator.onLine;
  let storeRef: AppStoreContextValue | null = null;
  let capturedTurnstileCallback: ((token: string) => void) | null = null;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let resolveDeleteFetch: ((resp: Response) => void) | null = null;

  const StoreProbe: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    }, [store]);
    return null;
  };

  async function renderAppAtDeleteAccount() {
    window.history.pushState({}, '', '/delete-account');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    await waitFor(() => expect(capturedTurnstileCallback).not.toBeNull());
  }

  async function startDeletionForAAndLeaveScreen() {
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => capturedTurnstileCallback?.('tok-captcha-a'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));

    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Delete My Account Permanently' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: 'Back to Settings' }));
    await waitFor(() => expect(storeRef?.currentPath).toBe('/settings'));
  }

  beforeEach(async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://proj.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key');
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

    storeRef = null;
    capturedTurnstileCallback = null;
    resolveDeleteFetch = null;
    authStateListener = null;
    mockSignOut.mockClear();
    mockSignInWithPassword.mockClear();
    cloudSnapshotsByUser.clear();

    mockRpcImpl = async () => ({
      data: {
        status: 'active',
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: true,
        active_plan_activated_at: new Date().toISOString(),
      },
      error: null,
    });
    mockFetchSnapshotImpl = async (uid: string) =>
      cloudSnapshotsByUser.get(uid) ?? { profile: null, plans: [] };

    await clearWorkspace('guest');
    await clearWorkspace('users/u-a');
    await clearWorkspace('users/u-b');
    await clearWorkspace('users/u-c');

    await saveConfirmedIntake('users/u-a', sampleIntake);
    await saveAndActivatePlan('users/u-a', makePlan('Plan A'));
    await saveConfirmedIntake('users/u-b', sampleIntake);
    await saveAndActivatePlan('users/u-b', makePlan('Plan B'));

    cloudSnapshotsByUser.set('u-a', makeCloudSnapshot('Plan A'));
    cloudSnapshotsByUser.set('u-b', makeCloudSnapshot('Plan B'));

    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    window.turnstile = {
      render: (_container, opts) => {
        capturedTurnstileCallback = opts.callback;
        return 'widget-del';
      },
      reset: vi.fn(),
      remove: vi.fn(),
    };

    fetchSpy = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveDeleteFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    delete window.turnstile;
    Object.defineProperty(navigator, 'onLine', { value: origOnLine, configurable: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('preserves account B screen, workspace, profile, plans, and session when A completes after leaving the screen and refreshing B', async () => {
    await renderAppAtDeleteAccount();
    await startDeletionForAAndLeaveScreen();

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await act(async () => {
      await storeRef!.refreshProStatus();
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(storeRef?.currentPath).toBe('/settings');
    expect(storeRef?.activeScope).toBe('users/u-b');
    expect(storeRef?.activePlan?.programName).toBe('Plan B');

    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(await getProfile('users/u-a')).toBeUndefined();
    expect(await listPlans('users/u-a')).toHaveLength(0);
    expect(await getProfile('users/u-b')).toBeDefined();
    expect((await listPlans('users/u-b'))[0]?.programName).toBe('Plan B');
    expect(mockSignOut).not.toHaveBeenCalled();

    expect(storeRef?.userId).toBe('u-b');
    expect(storeRef?.currentPath).toBe('/settings');
    expect(storeRef?.activeScope).toBe('users/u-b');
    expect(storeRef?.profile).not.toBeNull();
    expect(storeRef?.activePlan?.programName).toBe('Plan B');
  });

  it('Issue #8: isolates A immediately and loads B automatically on session-first switch after A deletion', async () => {
    await renderAppAtDeleteAccount();
    await startDeletionForAAndLeaveScreen();

    // Switch mocked session to B WITHOUT calling refreshProStatus() manually
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };

    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });

    // B's workspace must load automatically without manual refreshProStatus()
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));
    expect(storeRef?.currentPath).toBe('/settings');
    expect(storeRef?.activeScope).toBe('users/u-b');

    // Open My Plan and confirm Plan A is never shown and Plan B renders
    act(() => {
      storeRef!.navigate('/plan');
    });
    expect(await screen.findByText('Plan B')).toBeInTheDocument();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();

    expect(await getProfile('users/u-a')).toBeUndefined();
    expect(await getProfile('users/u-b')).toBeDefined();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it('Issue #8: hides A while B refresh is delayed and renders B automatically once resolved', async () => {
    let resolveBSnapshot!: (val: { profile: CloudProfileRow | null; plans: CloudPlanRow[] }) => void;
    mockFetchSnapshotImpl = async (uid: string) => {
      if (uid === 'u-b') {
        return new Promise((resolve) => {
          resolveBSnapshot = resolve;
        });
      }
      return cloudSnapshotsByUser.get(uid) ?? { profile: null, plans: [] };
    };

    await renderAppAtDeleteAccount();
    await startDeletionForAAndLeaveScreen();

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(storeRef?.activePlan).toBeNull();

    // Opening My Plan while B's refresh is still in flight must NOT render Plan A
    act(() => {
      storeRef!.navigate('/plan');
    });
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();

    // Resolve B's delayed refresh -> Plan B renders automatically
    await act(async () => {
      resolveBSnapshot(makeCloudSnapshot('Plan B'));
    });
    expect(await screen.findByText('Plan B')).toBeInTheDocument();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it('Issue #8: keeps A hidden on failed refresh for B and allows safe retry', async () => {
    await renderAppAtDeleteAccount();
    await startDeletionForAAndLeaveScreen();

    mockRpcImpl = async () => ({
      data: null,
      error: { message: 'Temporary network failure' },
    });

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(storeRef?.activePlan).toBeNull();
    expect(storeRef?.currentPath).toBe('/settings');
    expect(await getProfile('users/u-b')).toBeDefined();
    expect((await listPlans('users/u-b'))[0]?.programName).toBe('Plan B');

    // Retry succeeds and loads B cleanly
    mockRpcImpl = async () => ({
      data: {
        status: 'active',
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: true,
        active_plan_activated_at: new Date().toISOString(),
      },
      error: null,
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));
    expect(storeRef?.activeScope).toBe('users/u-b');
  });

  it('Issue #8: isolates workspaces during offline account switches', async () => {
    await renderAppAtDeleteAccount();
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan A'));

    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await act(async () => {
      await storeRef!.refreshProStatus();
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(storeRef?.activeScope).toBe('users/u-b');
    expect(storeRef?.activePlan?.programName).toBe('Plan B');

    // Switching offline to user C with no local data must hide Plan B
    mockSessionUser = { id: 'u-c', email: 'c@example.com' };
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-c'));
    expect(storeRef?.activePlan).toBeNull();
    expect(storeRef?.profile).toBeNull();
  });

  it('Issue #8: stale out-of-order refresh response for A cannot overwrite B', async () => {
    let resolveASnapshot!: (val: { profile: CloudProfileRow | null; plans: CloudPlanRow[] }) => void;
    mockFetchSnapshotImpl = async (uid: string) => {
      if (uid === 'u-a') {
        return new Promise((resolve) => {
          resolveASnapshot = resolve;
        });
      }
      return cloudSnapshotsByUser.get(uid) ?? { profile: null, plans: [] };
    };

    await renderAppAtDeleteAccount();
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));

    // Start slow refresh for A
    let slowRefreshA!: Promise<unknown>;
    act(() => {
      slowRefreshA = storeRef!.refreshProStatus();
    });

    // Switch to B and finish B's refresh immediately
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(storeRef?.activePlan?.programName).toBe('Plan B');

    // Resolve slow refresh for A -> must NOT overwrite B
    await act(async () => {
      resolveASnapshot(makeCloudSnapshot('Plan A'));
      await slowRefreshA;
    });

    expect(storeRef?.userId).toBe('u-b');
    expect(storeRef?.activeScope).toBe('users/u-b');
    expect(storeRef?.activePlan?.programName).toBe('Plan B');
  });

  it('still cleans up and resets A after navigating away when A remains the active account', async () => {
    await renderAppAtDeleteAccount();
    await startDeletionForAAndLeaveScreen();

    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });

    await waitFor(() => expect(storeRef?.userId).toBeNull());
    expect(storeRef?.activeScope).toBe('guest');
    expect(storeRef?.currentPath).toBe('/');
    expect(await getProfile('users/u-a')).toBeUndefined();
    expect(await listPlans('users/u-a')).toHaveLength(0);
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it('preserves ordinary sign-out behavior', async () => {
    await renderAppAtDeleteAccount();

    await act(async () => {
      const res = await storeRef!.handleSignOut({ force: true });
      expect(res.signedOut).toBe(true);
    });

    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBe('guest');
    expect(storeRef?.currentPath).toBe('/');
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });
});
