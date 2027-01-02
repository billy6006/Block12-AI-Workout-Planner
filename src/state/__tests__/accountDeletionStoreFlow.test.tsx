import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { makeAccountPlan as makePlan, makeCloudSnapshot, makeIntake } from '../../test/workoutFixtures.ts';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  getProfile,
  listOutbox,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { enqueueProfileSync } from '../../services/syncOutbox.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

const sampleIntake = makeIntake();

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

let mockGetSessionImpl: () => Promise<{
  data: {
    session: { access_token: string; user: { id: string; email: string } } | null;
  };
}> = async () => ({
  data: {
    session: mockSessionUser
      ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
      : null,
  },
});

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: () => mockGetSessionImpl(),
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
    mockGetSessionImpl = async () => ({
      data: {
        session: mockSessionUser
          ? { access_token: `tok-${mockSessionUser.id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, user: mockSessionUser }
          : null,
      },
    });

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

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };

    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));
    expect(storeRef?.currentPath).toBe('/settings');
    expect(storeRef?.activeScope).toBe('users/u-b');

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

    act(() => {
      storeRef!.navigate('/plan');
    });
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();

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

    let slowRefreshA!: Promise<unknown>;
    act(() => {
      slowRefreshA = storeRef!.refreshProStatus();
    });

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(storeRef?.activePlan?.programName).toBe('Plan B');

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
    await waitFor(() => expect(storeRef?.currentPath).toBe('/'));
    expect(storeRef?.activeScope).toBeNull();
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

    await waitFor(() => expect(storeRef?.currentPath).toBe('/'));
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it('Issue #11: external SIGNED_OUT hides A immediately, never opens guest workspace, and preserves A records and unsynced outbox', async () => {
    const profA = (await getProfile('users/u-a'))!;
    await enqueueProfileSync('u-a', profA);

    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    expect(await screen.findByText('Plan A')).toBeInTheDocument();

    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', makePlan('Guest Plan'));

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });

    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
    expect(screen.queryByText('Guest Plan')).not.toBeInTheDocument();

    expect(await getProfile('users/u-a')).toBeDefined();
    expect((await listPlans('users/u-a'))[0]?.programName).toBe('Plan A');
    expect((await listOutbox('users/u-a')).some((e) => e.status === 'pending')).toBe(true);
  });

  it('Issue #11: external SIGNED_OUT invalidates a delayed getSession and prevents resurrecting A', async () => {
    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    expect(await screen.findByText('Plan A')).toBeInTheDocument();

    let resolveDelayedSession!: (val: {
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
    }) => void;
    mockGetSessionImpl = () =>
      new Promise((resolve) => {
        resolveDelayedSession = resolve;
      });

    let pendingRefresh!: Promise<unknown>;
    act(() => {
      pendingRefresh = storeRef!.refreshProStatus();
    });

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });

    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();

    await act(async () => {
      resolveDelayedSession({
        data: { session: { access_token: 'tok-u-a', user: { id: 'u-a', email: 'a@example.com' } } },
      });
      await pendingRefresh;
    });

    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
  });

  it('Issue #11: rapid SIGNED_IN for B after external SIGNED_OUT cannot be overwritten by guest or delayed A refresh', async () => {
    let resolveASnapshot!: (val: { profile: CloudProfileRow | null; plans: CloudPlanRow[] }) => void;
    mockFetchSnapshotImpl = async (uid: string) => {
      if (uid === 'u-a') {
        return new Promise((resolve) => {
          resolveASnapshot = resolve;
        });
      }
      return cloudSnapshotsByUser.get(uid) ?? { profile: null, plans: [] };
    };

    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));

    let slowRefreshA!: Promise<unknown>;
    act(() => {
      slowRefreshA = storeRef!.refreshProStatus();
    });

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));

    await act(async () => {
      resolveASnapshot(makeCloudSnapshot('Plan A'));
      await slowRefreshA;
    });

    expect(storeRef?.userId).toBe('u-b');
    expect(storeRef?.activeScope).toBe('users/u-b');
    expect(storeRef?.activePlan?.programName).toBe('Plan B');
    expect(await screen.findByText('Plan B')).toBeInTheDocument();
  });

  it('Issue #11: ordinary sign-out and account deletion still navigate to / when signOut emits SIGNED_OUT', async () => {
    mockSignOut.mockImplementationOnce(async () => {
      mockSessionUser = null;
      authStateListener?.('SIGNED_OUT', null);
      return { error: null };
    });

    await renderAppAtDeleteAccount();
    await startDeletionForAAndLeaveScreen();

    await act(async () => {
      resolveDeleteFetch?.(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    });

    await waitFor(() => expect(storeRef?.userId).toBeNull());
    await waitFor(() => expect(storeRef?.currentPath).toBe('/'));
    expect(storeRef?.activeScope).toBeNull();
    expect(await getProfile('users/u-a')).toBeUndefined();
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it('Issue #11 startup: SIGNED_OUT during initial getSession invalidates stale A session and stays signed out', async () => {
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', makePlan('Guest Plan'));
    const profA = (await getProfile('users/u-a'))!;
    await enqueueProfileSync('u-a', profA);

    let resolveInitialSession!: (val: {
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
    }) => void;
    let resolveFollowUpSession: ((val: {
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
    }) => void) | null = null;
    let callCount = 0;
    mockGetSessionImpl = () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveInitialSession = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveFollowUpSession = resolve;
      });
    };

    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(authStateListener).not.toBeNull());
    expect(storeRef?.userId).toBeNull();

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });

    await act(async () => {
      resolveInitialSession({
        data: { session: { access_token: 'tok-u-a', user: { id: 'u-a', email: 'a@example.com' } } },
      });
    });

    await waitFor(() => expect(storeRef?.ready).toBe(true));
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(screen.queryByText('Guest Plan')).not.toBeInTheDocument();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();

    if (resolveFollowUpSession) {
      await act(async () => {
        resolveFollowUpSession!({ data: { session: null } });
      });
    }
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
    expect(await getProfile('users/u-a')).toBeDefined();
    expect((await listOutbox('users/u-a')).some((e) => e.status === 'pending')).toBe(true);
  });

  it('Issue #11 startup: SIGNED_OUT then immediate SIGNED_IN for B during initial getSession finishes ready with B', async () => {
    let resolveInitialSession!: (val: {
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
    }) => void;
    let firstCall = true;
    mockGetSessionImpl = () => {
      if (firstCall) {
        firstCall = false;
        return new Promise((resolve) => {
          resolveInitialSession = resolve;
        });
      }
      return Promise.resolve({
        data: {
          session: mockSessionUser
            ? { access_token: `tok-${mockSessionUser.id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, user: mockSessionUser }
            : null,
        },
      });
    };

    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(authStateListener).not.toBeNull());

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    await act(async () => {
      resolveInitialSession({
        data: { session: { access_token: 'tok-u-a', user: { id: 'u-a', email: 'a@example.com' } } },
      });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    expect(screen.queryByText(/Loading your workspace/i)).not.toBeInTheDocument();
    expect(await screen.findByText('Plan B')).toBeInTheDocument();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
  });

  it('Issue #11 startup: SIGNED_OUT while A getPendingPreview is delayed finishes ready with guest workspace', async () => {
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', makePlan('Guest Plan'));

    const realGetPendingPreview = localWorkspace.getPendingPreview;
    let resolvePreviewA!: (val: undefined) => void;
    let previewCalledForA = false;
    const previewSpy = vi
      .spyOn(localWorkspace, 'getPendingPreview')
      .mockImplementation((scope) => {
        if (scope === 'users/u-a' && !previewCalledForA) {
          previewCalledForA = true;
          return new Promise((resolve) => {
            resolvePreviewA = resolve;
          });
        }
        return realGetPendingPreview(scope);
      });

    try {
      window.history.pushState({}, '', '/plan');
      render(
        <AppStoreProvider>
          <StoreProbe />
          <App />
        </AppStoreProvider>
      );
      await waitFor(() => expect(previewCalledForA).toBe(true));

      mockSessionUser = null;
      act(() => {
        authStateListener?.('SIGNED_OUT', null);
      });

      await act(async () => {
        resolvePreviewA(undefined);
      });

      await waitFor(() => expect(storeRef?.ready).toBe(true));
      expect(storeRef?.userId).toBeNull();
      expect(storeRef?.activeScope).toBeNull();
      expect(screen.queryByText(/Loading your workspace/i)).not.toBeInTheDocument();
      expect(screen.queryByText('Guest Plan')).not.toBeInTheDocument();
      expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
      expect(await getProfile('users/u-a')).toBeDefined();
    } finally {
      previewSpy.mockRestore();
    }
  });

  it('Issue #11 startup: SIGNED_IN for B whose session recheck returns null finishes ready signed out without guest fallback', async () => {
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', makePlan('Guest Plan'));

    let resolveInitialSession!: (val: {
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
    }) => void;
    let firstCall = true;
    mockGetSessionImpl = () => {
      if (firstCall) {
        firstCall = false;
        return new Promise((resolve) => {
          resolveInitialSession = resolve;
        });
      }
      return Promise.resolve({ data: { session: null } });
    };

    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(authStateListener).not.toBeNull());

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });
    act(() => {
      authStateListener?.('SIGNED_IN', { user: { id: 'u-b', email: 'b@example.com' } });
    });

    await act(async () => {
      resolveInitialSession({
        data: { session: { access_token: 'tok-u-a', user: { id: 'u-a', email: 'a@example.com' } } },
      });
    });

    await waitFor(() => expect(storeRef?.ready).toBe(true));
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(screen.queryByText(/Loading your workspace/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Guest Plan')).not.toBeInTheDocument();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
    expect(await getProfile('users/u-a')).toBeDefined();
  });

  it('Issue #11 startup: SIGNED_IN for C whose session recheck returns B finishes ready with Plan B', async () => {
    let resolveInitialSession!: (val: {
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
    }) => void;
    let firstCall = true;
    mockGetSessionImpl = () => {
      if (firstCall) {
        firstCall = false;
        return new Promise((resolve) => {
          resolveInitialSession = resolve;
        });
      }
      return Promise.resolve({
        data: {
          session: { access_token: 'tok-u-b', user: { id: 'u-b', email: 'b@example.com' } },
        },
      });
    };

    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(authStateListener).not.toBeNull());

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: { id: 'u-c', email: 'c@example.com' } });
    });

    await act(async () => {
      resolveInitialSession({
        data: { session: { access_token: 'tok-u-a', user: { id: 'u-a', email: 'a@example.com' } } },
      });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    expect(screen.queryByText(/Loading your workspace/i)).not.toBeInTheDocument();
    expect(await screen.findByText('Plan B')).toBeInTheDocument();
    expect(screen.queryByText('Plan A')).not.toBeInTheDocument();
    expect(await getProfile('users/u-a')).toBeDefined();
  });
});
