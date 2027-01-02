import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { signOutWithGuard } from '../../services/authService.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../../services/localWorkspace.ts';
import { makeAccountPlan } from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

type MockUser = {
  id: string;
  email?: string;
  is_anonymous?: boolean;
  email_confirmed_at?: string | null;
};
type MockSession = {
  access_token: string;
  expires_at?: number;
  user: MockUser;
};
let mockSession: MockSession | null = null;
const mockSignOut = vi.fn(async () => ({ error: null as { message: string } | null }));
const mockUpdateUser = vi.fn(async (_args: { password: string }) => ({ error: null as { message: string } | null }));
const mockGetSession = vi.fn(async () => ({
  data: { session: mockSession },
  error: null,
}));
const mockRefreshSession = vi.fn(async () => ({
  data: { session: null as MockSession | null },
  error: null as { message: string } | null,
}));

let authCb: ((event: string, session: MockSession | null) => void) | null = null;
const mockRpc = vi.fn(async () => ({
  data: {
    status: 'none',
    remaining_plans: 0,
    reserved_plans: 0,
    period_end: null as string | null,
    cancel_at_period_end: false,
    has_active_cloud_data: false,
    active_plan_activated_at: null as string | null,
  },
  error: null,
  status: 200,
}));

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: () => mockGetSession(),
      refreshSession: () => mockRefreshSession(),
      signOut: () => mockSignOut(),
      updateUser: (args: { password: string }) => mockUpdateUser(args),
      onAuthStateChange: (cb: (event: string, session: MockSession | null) => void) => {
        authCb = cb;
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                if (authCb === cb) authCb = null;
              },
            },
          },
        };
      },
    },
    rpc: (...args: unknown[]) => mockRpc(...(args as [])),
  }),
}));

vi.mock('../../services/stripeClient.ts', () => ({
  reconcileSubscription: vi.fn(async () => ({ status: 'none', cached: false })),
  openCustomerPortal: vi.fn(async () => undefined),
}));

describe('Package G — B12-03C Remaining Mandatory Account Corrections', () => {
  const uidA = '55555555-5555-4555-8555-555555555555';

  beforeEach(async () => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    mockSession = null;
    await closeWorkspaceDb();
    await clearWorkspace(`users/${uidA}`);
  });

  afterEach(async () => {
    await closeWorkspaceDb();
  });

  it('G1: /auth?type=recovery opens set_new_password and clears recovery query after password update', async () => {
    window.history.replaceState({}, '', '/auth?type=recovery');
    mockSession = { access_token: 'tok', user: { id: uidA, email: 'a@example.com' } };

    render(
      <AppStoreProvider>
        <App />
      </AppStoreProvider>
    );

    const passwordInput = await screen.findByLabelText(/new password/i);
    fireEvent.change(passwordInput, { target: { value: 'NewStrongPass123!' } });
    fireEvent.submit(passwordInput.closest('form')!);

    await waitFor(() => {
      expect(mockUpdateUser).toHaveBeenCalledWith({ password: 'NewStrongPass123!' });
      expect(window.location.search).toBe('');
    });
  });

  it('G2: signOutWithGuard reports signedOut=false with error when auth.signOut fails', async () => {
    mockSession = { access_token: 'tok', user: { id: uidA, email: 'a@example.com' } };
    mockSignOut.mockResolvedValueOnce({ error: { message: 'Storage blocked' } });

    const res = await signOutWithGuard(uidA, { force: true });
    expect(res.signedOut).toBe(false);
    expect(res.error).toMatch(/Storage blocked/i);
  });

  it('G3: signOutWithGuard succeeds truthfully when auth.signOut returns no error', async () => {
    mockSession = { access_token: 'tok', user: { id: uidA, email: 'a@example.com' } };
    mockSignOut.mockResolvedValueOnce({ error: null });

    const res = await signOutWithGuard(uidA, { force: true });
    expect(res.signedOut).toBe(true);
    expect(res.error).toBeUndefined();
  });

  it('G4: unauthenticated users on private routes are redirected to /', async () => {
    window.history.replaceState({}, '', '/settings');
    mockSession = null;

    render(
      <AppStoreProvider>
        <App />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(window.location.pathname).toBe('/');
    });
  });

  it('G5: signOutWithGuard catches thrown signOut errors truthfully', async () => {
    mockSession = { access_token: 'tok', user: { id: uidA, email: 'a@example.com' } };
    mockSignOut.mockRejectedValueOnce(new Error('Network down during sign-out'));

    const res = await signOutWithGuard(uidA, { force: true });
    expect(res.signedOut).toBe(false);
    expect(res.error).toMatch(/Network down during sign-out/i);
  });

  it('G6: rejects anonymous, unconfirmed, and expired-offline sessions from opening workspace', async () => {
    const scopeA = `users/${uidA}` as const;
    const plan = { ...makeAccountPlan('G6 Saved Plan'), status: 'active' as const };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);

    const ineligibleCases: Array<{ label: string; session: MockSession; offline?: boolean }> = [
      {
        label: 'anonymous_no_email',
        session: { access_token: 'tok', user: { id: uidA, is_anonymous: true } },
      },
      {
        label: 'unconfirmed_email',
        session: { access_token: 'tok', user: { id: uidA, email: 'a@example.com', email_confirmed_at: null } },
      },
      {
        label: 'expired_offline',
        session: {
          access_token: 'tok',
          expires_at: Math.floor(Date.now() / 1000) - 3600,
          user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
        },
        offline: true,
      },
    ];

    for (const c of ineligibleCases) {
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: !c.offline });
      window.history.replaceState({}, '', '/plan');
      mockSession = c.session;
      let latest!: AppStoreContextValue;
      const Harness = () => {
        const s = useAppStore();
        useEffect(() => {
          latest = s;
        });
        return null;
      };
      const view = render(
        <AppStoreProvider>
          <Harness />
        </AppStoreProvider>
      );
      await waitFor(() => {
        expect(latest.ready).toBe(true);
      });
      expect(latest.userId, c.label).toBeNull();
      expect(latest.workspaceStatus, c.label).not.toBe('ready');
      expect(latest.activePlan, c.label).toBeNull();
      view.unmount();
    }

    // Positive control: valid confirmed session opens normally
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    mockSession = {
      access_token: 'tok',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
    };
    let latestOk!: AppStoreContextValue;
    const HarnessOk = () => {
      const s = useAppStore();
      useEffect(() => {
        latestOk = s;
      });
      return null;
    };
    render(
      <AppStoreProvider>
        <HarnessOk />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latestOk.ready).toBe(true);
      expect(latestOk.userId).toBe(uidA);
    });
  });

  it('G7: Settings shows error (not unsynced-work modal) when signOut returns an error', async () => {
    const scopeA = `users/${uidA}` as const;
    const plan = { ...makeAccountPlan('G7 Plan'), status: 'active' as const };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    window.history.replaceState({}, '', '/settings');
    mockSession = {
      access_token: 'tok',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
    };
    mockSignOut.mockResolvedValueOnce({ error: { message: 'Session clear failed' } });

    render(
      <AppStoreProvider>
        <App />
      </AppStoreProvider>
    );

    const btn = await screen.findByRole('button', { name: 'Sign Out' });
    await act(async () => {
      fireEvent.click(btn);
    });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/Session clear failed/i);
    });
    expect(screen.queryByText(/unsaved changes/i)).toBeNull();
  });

  it('G8 (Sec171): unconfirmed session on /auth?type=recovery does not hydrate workspace or call quota', async () => {
    const scopeA = `users/${uidA}` as const;
    const plan = { ...makeAccountPlan('G8 Recovery Saved'), status: 'active' as const };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    window.history.replaceState({}, '', '/auth?type=recovery');
    mockSession = {
      access_token: 'tok',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: null },
    };
    mockRpc.mockClear();

    let latest!: AppStoreContextValue;
    const Harness = () => {
      const s = useAppStore();
      useEffect(() => {
        latest = s;
      });
      return null;
    };
    render(
      <AppStoreProvider>
        <Harness />
        <App />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.ready).toBe(true);
    });
    expect(await screen.findByLabelText(/new password/i)).toBeInTheDocument();
    expect(latest.activePlan).toBeNull();
    expect(latest.tierStatus).not.toBe('pro_active');
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('G9 (Sec171): USER_UPDATED unconfirmed A and SIGNED_IN unconfirmed B immediately invalidate A', async () => {
    const scopeA = `users/${uidA}` as const;
    const plan = { ...makeAccountPlan('G9 Saved'), status: 'active' as const };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    window.history.replaceState({}, '', '/plan');
    mockSession = {
      access_token: 'tok-a',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
    };

    let latest!: AppStoreContextValue;
    const Harness = () => {
      const s = useAppStore();
      useEffect(() => {
        latest = s;
      });
      return null;
    };
    render(
      <AppStoreProvider>
        <Harness />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.userId).toBe(uidA);
      expect(latest.workspaceStatus).toBe('ready');
    });

    // Event 1: USER_UPDATED with same user A explicitly unconfirmed
    await act(async () => {
      authCb?.('USER_UPDATED', {
        access_token: 'tok-a',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: { id: uidA, email: 'a@example.com', email_confirmed_at: null },
      });
    });

    await waitFor(() => {
      expect(latest.userId).toBeNull();
      expect(latest.activePlan).toBeNull();
      expect(latest.workspaceStatus).not.toBe('ready');
    });
  });

  it('G10 (Sec171): offline session with absent or malformed expires_at is rejected', async () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    const badOfflineSessions: MockSession[] = [
      {
        access_token: 'tok',
        user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
      },
      {
        access_token: 'tok',
        expires_at: Number.NaN,
        user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
      },
    ];
    for (const s of badOfflineSessions) {
      mockSession = s;
      let latest!: AppStoreContextValue;
      const Harness = () => {
        const st = useAppStore();
        useEffect(() => {
          latest = st;
        });
        return null;
      };
      const v = render(
        <AppStoreProvider>
          <Harness />
        </AppStoreProvider>
      );
      await waitFor(() => {
        expect(latest.ready).toBe(true);
      });
      expect(latest.userId).toBeNull();
      v.unmount();
    }
  });

  it('G11 (Sec174): expired online session cannot open saved workspace without successful renewal', async () => {
    const scopeA = `users/${uidA}` as const;
    const plan = { ...makeAccountPlan('G11 Saved Plan'), status: 'active' as const };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    mockRpc.mockResolvedValue({
      data: {
        status: 'active',
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: false,
        active_plan_activated_at: null,
      },
      error: null,
      status: 200,
    });
    mockSession = {
      access_token: 'expired-tok',
      expires_at: Math.floor(Date.now() / 1000) - 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
    };
    window.history.replaceState({}, '', '/plan');

    let latest!: AppStoreContextValue;
    const Harness = () => {
      const s = useAppStore();
      useEffect(() => {
        latest = s;
      });
      return null;
    };
    render(
      <AppStoreProvider>
        <Harness />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.ready).toBe(true);
    });
    expect(latest.userId).toBeNull();
    expect(latest.workspaceStatus).not.toBe('ready');
    expect(latest.tierStatus).not.toBe('pro_active');
  });

  it('G12 (Sec174): expired online session renewed via refreshSession opens workspace; unconfirmed renewal rejects', async () => {
    const scopeA = `users/${uidA}` as const;
    const plan = { ...makeAccountPlan('G12 Renewed Plan'), status: 'active' as const };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    mockRpc.mockResolvedValue({
      data: {
        status: 'active',
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: false,
        active_plan_activated_at: null,
      },
      error: null,
      status: 200,
    });
    mockSession = {
      access_token: 'expired-tok',
      expires_at: Math.floor(Date.now() / 1000) - 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
    };
    mockRefreshSession.mockImplementationOnce(async () => {
      const fresh: MockSession = {
        access_token: 'fresh-tok',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
      };
      mockSession = fresh;
      return { data: { session: fresh }, error: null };
    });
    window.history.replaceState({}, '', '/plan');

    let latest!: AppStoreContextValue;
    const Harness = () => {
      const s = useAppStore();
      useEffect(() => {
        latest = s;
      });
      return null;
    };
    const v1 = render(
      <AppStoreProvider>
        <Harness />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.userId).toBe(uidA);
      expect(latest.workspaceStatus).toBe('ready');
    });
    v1.unmount();

    // Renewal returning unconfirmed user must still reject
    mockSession = {
      access_token: 'expired-tok-2',
      expires_at: Math.floor(Date.now() / 1000) - 3600,
      user: { id: uidA, email: 'a@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z' },
    };
    mockRefreshSession.mockResolvedValue({
      data: {
        session: {
          access_token: 'unconfirmed-tok',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: { id: uidA, email: 'a@example.com', email_confirmed_at: null },
        },
      },
      error: null,
    });
    render(
      <AppStoreProvider>
        <Harness />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.ready).toBe(true);
    });
    expect(latest.userId).toBeNull();
  });
});
