import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { enqueueProfileSync } from '../../services/syncOutbox.ts';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

let mockConfigured = true;
let mockSessionUser: { id: string; email: string } | null = null;
const mockSignOut = vi.fn(async () => {
  mockSessionUser = null;
  return { error: null };
});
const mockSignInWithPassword = vi.fn(async (args: { email: string }) => ({
  data: {
    user: mockSessionUser ?? { id: 'u-free', email: args.email },
    session: {
      access_token: `tok-${mockSessionUser?.id ?? 'u-free'}`,
      user: mockSessionUser ?? { id: 'u-free', email: args.email },
    },
  },
  error: null,
}));
const mockSignUp = vi.fn(async (args: { email: string }) => ({
  data: {
    user: { id: 'u-new', email: args.email },
    session: null,
  },
  error: null,
}));
const mockResend = vi.fn(async () => ({ error: null }));
const mockResetPasswordForEmail = vi.fn(async () => ({ error: null }));
const mockVerifyOtp = vi.fn(async ({ email }: { email: string; type: string; token: string }) => {
  mockSessionUser = { id: 'u-free', email };
  return { data: { user: mockSessionUser, session: { user: mockSessionUser } }, error: null };
});
const mockUpdateUser = vi.fn(async (_params: { password: string }) => ({ error: null }));
const mockReconcile = vi.fn(async () => ({ status: 'none', cached: false }));

let mockRpcImpl: (fn: string, params?: Record<string, unknown>) => Promise<{
  data: unknown;
  error: { message: string } | null;
}> = async () => ({
  data: {
    status: 'none',
    remaining_plans: 0,
    reserved_plans: 0,
    period_end: null,
    cancel_at_period_end: false,
    has_active_cloud_data: false,
    active_plan_activated_at: null,
  },
  error: null,
});

const cloudSnapshotsByUser = new Map<
  string,
  { profile: CloudProfileRow | null; plans: CloudPlanRow[] }
>();

let authStateListener:
  | ((event: string, session: { user: { id: string; email: string } } | null) => void)
  | null = null;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => mockConfigured,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () =>
    mockConfigured
      ? {
          auth: {
            getSession: async () => ({
              data: {
                session: mockSessionUser
                  ? { access_token: `tok-${mockSessionUser.id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, user: mockSessionUser }
                  : null,
              },
            }),
            signInWithPassword: (args: { email: string; password: string }) =>
              mockSignInWithPassword(args),
            signUp: (args: { email: string; password: string }) => mockSignUp(args),
            resend: () => mockResend(),
            resetPasswordForEmail: () => mockResetPasswordForEmail(),
            verifyOtp: mockVerifyOtp,
            updateUser: mockUpdateUser,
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
        }
      : null,
}));

vi.mock('../../services/stripeClient.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/stripeClient.ts')>();
  return {
    ...actual,
    reconcileSubscription: () => mockReconcile(),
  };
});

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: async (uid: string) =>
      cloudSnapshotsByUser.get(uid) ?? { profile: null, plans: [] },
    flushOutbox: vi.fn(async () => ({ state: 'backed_up' as const })),
  };
});

function validReplyJson(name = 'Free Account Plan'): string {
  const sessions = [1, 2, 3, 4].map((dayNumber) => ({
    dayNumber,
    focusLabel: `Day ${dayNumber} Lift`,
    exercises: [
      {
        name: 'Dumbbell Goblet Squat',
        sets: 3,
        repRange: '8-12',
        restSeconds: 90,
        progressionNote: 'Add weight once all sets hit 12 reps.',
      },
      {
        name: 'Dumbbell Bench Press',
        sets: 3,
        repRange: '8-12',
        restSeconds: 90,
        progressionNote: 'Add weight once all sets hit 12 reps.',
      },
      {
        name: 'Chest-Supported Row',
        sets: 3,
        repRange: '10-12',
        restSeconds: 60,
        progressionNote: 'Control the eccentric for 2 seconds.',
      },
      {
        name: 'Romanian Deadlift',
        sets: 3,
        repRange: '8-10',
        restSeconds: 90,
        progressionNote: 'Increase load cleanly after hitting 10 reps.',
      },
    ],
  }));
  return JSON.stringify({
    programName: name,
    phases: [
      { startWeek: 1, endWeek: 2, phaseName: 'Volume', sessions },
      { startWeek: 3, endWeek: 4, phaseName: 'Strength', sessions },
    ],
  });
}

describe('B12-03: Mandatory email and password accounts', () => {
  const origOnLine = navigator.onLine;
  let storeRef: AppStoreContextValue | null = null;
  let capturedTurnstileCallback: ((token: string) => void) | null = null;

  const StoreSpy: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    });
    return null;
  };

  function renderApp(initialPath = '/') {
    window.history.pushState({}, '', initialPath);
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  async function seedLegacyGuest() {
    const guestPlan = makeAccountPlan('Legacy Guest Plan', 'free_copy_paste');
    await saveConfirmedIntake('guest', makeIntake('imperial'));
    await saveAndActivatePlan('guest', guestPlan);
    await saveExerciseLog({
      scope: 'guest',
      planId: guestPlan.id,
      weekNumber: 1,
      exerciseId: guestPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });
    return guestPlan;
  }

  beforeEach(async () => {
    mockConfigured = true;
    mockSessionUser = null;
    authStateListener = null;
    storeRef = null;
    capturedTurnstileCallback = null;
    cloudSnapshotsByUser.clear();
    mockSignOut.mockClear();
    mockSignInWithPassword.mockClear();
    mockSignUp.mockClear();
    mockResend.mockClear();
    mockResetPasswordForEmail.mockClear();
    mockVerifyOtp.mockClear();
    mockUpdateUser.mockClear();
    mockReconcile.mockClear();
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'test-turnstile-site-key');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    mockRpcImpl = async () => ({
      data: {
        status: 'none',
        remaining_plans: 0,
        reserved_plans: 0,
        period_end: null,
        cancel_at_period_end: false,
        has_active_cloud_data: false,
        active_plan_activated_at: null,
      },
      error: null,
    });
    window.turnstile = {
      render: (_container, opts) => {
        capturedTurnstileCallback = opts.callback;
        return 'widget-1';
      },
      reset: () => undefined,
      remove: () => undefined,
    };
    await clearWorkspace('guest');
    await clearWorkspace('users/u-free');
    await clearWorkspace('users/u-a');
    await clearWorkspace('users/u-b');
    await clearWorkspace('users/u-expired');
    await clearWorkspace('users/u-pro');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: origOnLine });
    delete window.turnstile;
  });

  it('shows Create Account, Sign In, and Forgot Password on signed-out startup with no guest access and preserves legacy guest data', async () => {
    const guestPlan = await seedLegacyGuest();
    renderApp('/');

    expect(await screen.findByRole('button', { name: 'Create Account' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Sign In' }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /Forgot password/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start Free 4-Week Setup/i })).toBeNull();
    expect(screen.queryByText(/No account required/i)).toBeNull();

    await waitFor(() => expect(storeRef?.ready).toBe(true));
    expect(storeRef?.activeScope).toBeNull();
    expect(storeRef?.profile).toBeNull();
    expect(storeRef?.plans).toHaveLength(0);

    // Legacy guest data remains completely intact
    expect((await listPlans('guest')).map((p) => p.id)).toEqual([guestPlan.id]);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);
  });

  it('blocks direct access to protected routes while signed out', async () => {
    await seedLegacyGuest();
    for (const protectedPath of [
      '/intake',
      '/generate',
      '/preview',
      '/plan',
      '/stats',
      '/settings',
      '/pro',
      '/pro/success',
      '/delete-account',
    ]) {
      const { unmount } = renderApp(protectedPath);
      await waitFor(() => expect(storeRef?.ready).toBe(true));
      await waitFor(() => expect(storeRef?.currentPath).toBe('/'));
      expect(screen.getByRole('button', { name: 'Create Account' })).toBeInTheDocument();
      unmount();
    }
  });

  it.each(['signup', 'reset'])('Sec186 can resume an existing %s code after reopening the app', async (flow) => {
    const user = userEvent.setup();
    renderApp('/');
    if (flow === 'reset') await user.click(await screen.findByText('Forgot password?'));
    await user.type(await screen.findByLabelText(flow === 'reset' ? 'Account email' : 'Email address'), 'member@example.com');
    await user.click(screen.getByText(flow === 'reset' ? 'Enter an existing reset code' : 'Enter a signup code'));
    expect(screen.getByLabelText('6-digit code')).toHaveValue('');
    expect(mockSignUp).not.toHaveBeenCalled();
    expect(mockResetPasswordForEmail).not.toHaveBeenCalled();
    expect(mockVerifyOtp).not.toHaveBeenCalled();
  });

  it('Sec186 confirms registration with a six-digit email code after resend', async () => {
    const user = userEvent.setup();
    renderApp('/');
    await waitFor(() => expect(storeRef?.ready).toBe(true));

    await user.click(screen.getByRole('button', { name: 'Create Account' }));
    await user.type(screen.getByLabelText('Email address'), 'newuser@example.com');
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    await waitFor(() => expect(capturedTurnstileCallback).not.toBeNull());
    act(() => capturedTurnstileCallback!('tok-signup'));
    await user.click(screen.getAllByRole('button', { name: 'Create Account' })[1]);

    expect(await screen.findByText('Confirm your email')).toBeInTheDocument();
    expect(mockSignUp).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(capturedTurnstileCallback).not.toBeNull());
    act(() => capturedTurnstileCallback!('tok-resend'));
    await user.click(screen.getByRole('button', { name: 'Resend email' }));
    await waitFor(() => expect(mockResend).toHaveBeenCalledTimes(1));

    const code = screen.getByLabelText('6-digit code');
    await user.type(code, '01234');
    act(() => capturedTurnstileCallback!('tok-confirm'));
    const verify = screen.getByRole('button', { name: 'Verify code' });
    expect(verify).toBeDisabled();
    await user.type(code, '5');
    await user.click(verify);
    expect(mockVerifyOtp).toHaveBeenCalledExactlyOnceWith({
      email: 'newuser@example.com', token: '012345', type: 'email', options: { captchaToken: 'tok-confirm' },
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/intake'));
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it('Sec186 verifies recovery code before password update, handles a retry and returns to onboarding', async () => {
    const user = userEvent.setup();
    renderApp('/');
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await user.click(screen.getByRole('button', { name: /Forgot password/i }));
    await user.type(screen.getByLabelText('Account email'), 'Member@example.com');
    await waitFor(() => expect(capturedTurnstileCallback).not.toBeNull());
    act(() => capturedTurnstileCallback!('tok-reset'));
    await user.click(screen.getByRole('button', { name: 'Send Password Reset Code' }));
    await waitFor(() => expect(mockResetPasswordForEmail).toHaveBeenCalledTimes(1));
    mockVerifyOtp.mockRejectedValueOnce(new Error('Code expired'));
    const code = await screen.findByLabelText('6-digit code');
    await user.type(code, '987654');
    act(() => capturedTurnstileCallback!('tok-expired'));
    await user.click(screen.getByRole('button', { name: 'Verify code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/code/i);
    expect(screen.queryByLabelText('New password')).toBeNull();
    expect(mockUpdateUser).not.toHaveBeenCalled();
    act(() => capturedTurnstileCallback!('tok-resend'));
    await user.click(screen.getByRole('button', { name: 'Resend email' }));
    expect(mockResetPasswordForEmail).toHaveBeenCalledTimes(2);
    expect(mockResend).not.toHaveBeenCalled();
    expect(code).toHaveValue('');
    await user.type(code, '012345');
    act(() => capturedTurnstileCallback!('tok-recovery'));
    await user.click(screen.getByRole('button', { name: 'Verify code' }));
    expect(mockVerifyOtp).toHaveBeenLastCalledWith({
      email: 'member@example.com', type: 'recovery', token: '012345', options: { captchaToken: 'tok-recovery' },
    });
    await user.type(await screen.findByLabelText('New password'), 'NewPassword123!');
    await user.click(screen.getByRole('button', { name: 'Save New Password' }));
    expect(mockUpdateUser).toHaveBeenCalledExactlyOnceWith({ password: 'NewPassword123!' });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/intake'));
    expect(window.location.search).toBe('');
  });

  it('onboards a Free account inside users/{id} with zero paid calls and no automatic guest promotion', async () => {
    const guestPlan = await seedLegacyGuest();
    mockSessionUser = { id: 'u-free', email: 'free@example.com' };

    const user = userEvent.setup();
    const { unmount } = renderApp('/');
    await waitFor(() => expect(storeRef?.currentPath).toBe('/intake'));

    expect(storeRef?.activeScope).toBe('users/u-free');
    expect(storeRef?.tierStatus).toBe('free');
    expect(mockReconcile).not.toHaveBeenCalled();

    for (let s = 1; s < 9; s++) {
      await user.click(screen.getByRole('button', { name: 'Continue' }));
    }
    await user.click(screen.getByRole('button', { name: 'Finish Setup' }));

    const textarea = await screen.findByLabelText('AI Workout Text');
    await user.click(textarea);
    await user.paste(validReplyJson('My Free Account Plan'));
    await user.click(screen.getByRole('button', { name: 'Import Text' }));
    expect(await screen.findByText('My Free Account Plan')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Activate Plan' }));

    expect(await screen.findByLabelText('Program week')).toHaveValue('1');
    const weightInput = await screen.findByLabelText('Dumbbell Goblet Squat Set 1 weight');
    const repsInput = await screen.findByLabelText('Dumbbell Goblet Squat Set 1 reps');
    await waitFor(() => expect(weightInput).toBeEnabled());
    await waitFor(() => expect(repsInput).toBeEnabled());
    await user.type(weightInput, '45{Enter}');
    await user.type(repsInput, '10{Enter}');
    expect(weightInput).toHaveValue('45');
    expect(repsInput).toHaveValue('10');

    const userPlans = await listPlans('users/u-free');
    expect(userPlans).toHaveLength(1);
    const activeFreePlan = userPlans[0];
    const targetExerciseId = activeFreePlan.weeks[0].sessions[0].exercises[0].exerciseId;
    await waitFor(async () => {
      const logs = await listScopeExerciseLogs('users/u-free');
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        scope: 'users/u-free',
        planId: activeFreePlan.id,
        weekNumber: 1,
        exerciseId: targetExerciseId,
      });
      expect(logs[0].sets[0]).toEqual({
        setNumber: 1,
        weight: '45',
        reps: '10',
        weightUnit: 'imperial',
      });
    });
    // Legacy guest data was never touched or promoted
    expect((await listPlans('guest')).map((p) => p.id)).toEqual([guestPlan.id]);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);
    expect(mockReconcile).not.toHaveBeenCalled();

    // Reopen as the same Free user: data persists inside users/u-free
    unmount();
    await closeWorkspaceDb();
    renderApp('/');
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    expect(storeRef?.activeScope).toBe('users/u-free');
    expect(storeRef?.tierStatus).toBe('free');
    const reopenedWeight = await screen.findByLabelText('Dumbbell Goblet Squat Set 1 weight');
    const reopenedReps = await screen.findByLabelText('Dumbbell Goblet Squat Set 1 reps');
    await waitFor(() => expect(reopenedWeight).toBeEnabled());
    await waitFor(() => expect(reopenedReps).toBeEnabled());
    expect(reopenedWeight).toHaveValue('45');
    expect(reopenedReps).toHaveValue('10');
    const reopenedLogs = await listScopeExerciseLogs('users/u-free');
    expect(reopenedLogs).toHaveLength(1);
    expect(reopenedLogs[0].sets[0]).toEqual({
      setNumber: 1,
      weight: '45',
      reps: '10',
      weightUnit: 'imperial',
    });
  });

  it('preserves local workout history and pending outbox across ordinary sign-out and isolates Account A vs Account B', async () => {
    const planA = makeAccountPlan('Account A Plan', 'free_copy_paste');
    await saveConfirmedIntake('users/u-a', makeIntake('imperial'));
    await saveAndActivatePlan('users/u-a', planA);
    await saveExerciseLog({
      scope: 'users/u-a',
      planId: planA.id,
      weekNumber: 1,
      exerciseId: planA.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '185', reps: '5', weightUnit: 'imperial' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });
    const profA = (await getProfile('users/u-a'))!;
    await enqueueProfileSync('u-a', profA);

    const planB = makeAccountPlan('Account B Plan', 'free_copy_paste');
    await saveConfirmedIntake('users/u-b', makeIntake('metric'));
    await saveAndActivatePlan('users/u-b', planB);

    mockSessionUser = { id: 'u-a', email: 'a@example.com' };
    const { unmount } = renderApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Account A Plan'));
    expect(storeRef?.activeScope).toBe('users/u-a');

    // Ordinary sign-out (forced past pending outbox guard) hides data immediately
    // while retaining users/u-a records and pending outbox in IndexedDB
    let signOutRes: { signedOut: boolean; pendingCount?: number } | undefined;
    await act(async () => {
      signOutRes = await storeRef!.handleSignOut({ force: true });
    });
    expect(signOutRes?.signedOut).toBe(true);
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(storeRef?.activePlan).toBeNull();
    expect(storeRef?.profile).toBeNull();
    expect(storeRef?.currentPath).toBe('/');

    expect((await listPlans('users/u-a')).map((p) => p.programName)).toEqual(['Account A Plan']);
    expect(await listScopeExerciseLogs('users/u-a')).toHaveLength(1);
    expect(await listOutbox('users/u-a')).toHaveLength(1);

    // Account B signs in and sees only Account B data
    unmount();
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    const mountB = renderApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Account B Plan'));
    expect(storeRef?.activeScope).toBe('users/u-b');
    expect(storeRef?.plans.map((p) => p.programName)).toEqual(['Account B Plan']);
    mountB.unmount();

    // Returning Account A signs back in and retains local history + pending outbox
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };
    renderApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Account A Plan'));
    expect(storeRef?.activeScope).toBe('users/u-a');
    expect(await listScopeExerciseLogs('users/u-a')).toHaveLength(1);
    expect(await listOutbox('users/u-a')).toHaveLength(1);
  });

  it('keeps Expired Pro users inside users/{id} with workout access and paused cloud sync', async () => {
    const expiredPlan = makeAccountPlan('Expired Pro Plan', 'pro_ai');
    await saveConfirmedIntake('users/u-expired', makeIntake('imperial'));
    await saveAndActivatePlan('users/u-expired', expiredPlan);

    mockSessionUser = { id: 'u-expired', email: 'expired@example.com' };
    mockRpcImpl = async () => ({
      data: {
        status: 'expired',
        remaining_plans: 0,
        reserved_plans: 0,
        period_end: null,
        cancel_at_period_end: true,
        has_active_cloud_data: true,
        active_plan_activated_at: new Date().toISOString(),
      },
      error: null,
    });

    renderApp('/');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_canceled'));
    expect(storeRef?.activeScope).toBe('users/u-expired');
    expect(storeRef?.syncBadgeState).toBe('paused_pro_lapsed');
    expect(storeRef?.activePlan?.programName).toBe('Expired Pro Plan');
    expect(storeRef?.currentPath).toBe('/plan');
  });

  it('reopens offline with a valid session inside users/{id} without inferring Pro or falling back to guest', async () => {
    await seedLegacyGuest();
    const savedPlan = makeAccountPlan('Saved Offline Plan', 'free_copy_paste');
    await saveConfirmedIntake('users/u-pro', makeIntake('imperial'));
    await saveAndActivatePlan('users/u-pro', savedPlan);

    mockSessionUser = { id: 'u-pro', email: 'offline@example.com' };
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    expect(storeRef?.activeScope).toBe('users/u-pro');
    expect(storeRef?.activePlan?.programName).toBe('Saved Offline Plan');
    expect(storeRef?.tierStatus).toBe('free');
    expect(storeRef?.tierStatus).not.toBe('pro_active');
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('shows unavailable state without opening guest workspace when auth is not configured', async () => {
    await seedLegacyGuest();
    mockConfigured = false;

    renderApp('/intake');
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.currentPath).toBe('/'));

    expect(screen.getByRole('alert')).toHaveTextContent(/not configured|unavailable/i);
    expect(screen.queryByRole('button', { name: /Start Free 4-Week Setup/i })).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(storeRef?.plans).toHaveLength(0);
  });

  it('never promotes legacy guest data when an active Pro user signs in', async () => {
    const guestPlan = await seedLegacyGuest();
    mockSessionUser = { id: 'u-pro', email: 'pro@example.com' };
    mockRpcImpl = async () => ({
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
    });

    renderApp('/');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.activeScope).toBe('users/u-pro');
    expect(storeRef?.mergeState).toBeNull();
    expect(await listPlans('users/u-pro')).toHaveLength(0);
    expect((await listPlans('guest')).map((p) => p.id)).toEqual([guestPlan.id]);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);
  });
});
