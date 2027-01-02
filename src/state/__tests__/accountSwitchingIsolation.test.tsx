import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  getPendingPreview,
  getProfile,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  setPendingPreview,
} from '../../services/localWorkspace.ts';
import { PlanPreviewScreen } from '../../screens/PlanPreviewScreen.tsx';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

let mockSessionUser: { id: string; email: string } | null = null;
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

const mockSignOut = vi.fn(async () => {
  mockSessionUser = null;
  return { error: null };
});

let authStateListener:
  | ((event: string, session: { user: { id: string; email: string } } | null) => void)
  | null = null;

let mockGetSessionImpl: () => Promise<{
  data: {
    session: { access_token: string; user: { id: string; email: string } } | null;
  };
  error?: { message: string } | null;
}> = async () => ({
  data: {
    session: mockSessionUser
      ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
      : null,
  },
  error: null,
});

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: () => mockGetSessionImpl(),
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

describe('B12-03A: Account switching and component state isolation', () => {
  let storeRef: AppStoreContextValue | null = null;

  const StoreSpy: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    });
    return null;
  };

  function renderApp(initialPath: string) {
    window.history.pushState({}, '', initialPath);
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  async function seedTwoMetricProfiles() {
    const intakeA = {
      ...makeIntake('metric'),
      heightCm: 191,
      weightKg: 91,
      trainingDaysPerWeek: 4,
      sessionLengthMinutes: 60 as const,
      injuries: 'A-only draft',
    };
    const intakeB = {
      ...makeIntake('metric'),
      heightCm: 166,
      weightKg: 67,
      trainingDaysPerWeek: 4,
      sessionLengthMinutes: 60 as const,
      injuries: 'B-only draft',
    };
    await saveConfirmedIntake('users/u-a', intakeA);
    await saveIntakeDraft('users/u-a', intakeA);
    await saveConfirmedIntake('users/u-b', intakeB);
    await saveIntakeDraft('users/u-b', intakeB);
    return { intakeA, intakeB };
  }

  beforeEach(async () => {
    mockSessionUser = null;
    authStateListener = null;
    storeRef = null;
    mockSignOut.mockClear();
    mockGetSessionImpl = async () => ({
      data: {
        session: mockSessionUser
          ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
          : null,
      },
      error: null,
    });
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
    await clearWorkspace('users/u-a');
    await clearWorkspace('users/u-b');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. isolates intake form state when switching A -> B without unmounting and preserves both DB records', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const user = userEvent.setup();
    renderApp('/intake');
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByLabelText('Weight kg')).toHaveValue(91);
    expect(screen.getByLabelText('Height cm')).toHaveValue(191);

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));

    // After B loads, intake must have reset cleanly to B's workspace
    const continueBtn = screen.queryByRole('button', { name: 'Continue' });
    if (continueBtn) {
      await user.click(continueBtn);
    }
    const weightB = await screen.findByLabelText('Weight kg');
    const heightB = screen.getByLabelText('Height cm');
    expect(weightB).toHaveValue(67);
    expect(heightB).toHaveValue(166);

    fireEvent.change(heightB, { target: { value: '170' } });

    await waitFor(async () => {
      const profB = await getProfile('users/u-b');
      expect(profB?.intakeDraft?.heightCm).toBe(170);
    });

    await closeWorkspaceDb();
    const reopenedA = await getProfile('users/u-a');
    const reopenedB = await getProfile('users/u-b');
    expect(reopenedA?.intakeDraft?.heightCm).toBe(191);
    expect(reopenedA?.intakeDraft?.weightKg).toBe(91);
    expect(reopenedA?.intakeDraft?.injuries).toBe('A-only draft');
    expect(reopenedB?.intakeDraft?.heightCm).toBe(170);
    expect(reopenedB?.intakeDraft?.weightKg).toBe(67);
    expect(reopenedB?.intakeDraft?.injuries).toBe('B-only draft');
  });

  it('2. clears pasted workout import text when switching A -> B on /generate without unmounting', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const user = userEvent.setup();
    renderApp('/generate');
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    const textareaA = await screen.findByLabelText('AI Workout Text');
    await user.click(textareaA);
    await user.paste('A-ONLY-WORKOUT-PASTE-TEXT');
    expect(textareaA).toHaveValue('A-ONLY-WORKOUT-PASTE-TEXT');

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));
    const textareaB = await screen.findByLabelText('AI Workout Text');
    expect(textareaB).toHaveValue('');
    expect(screen.queryByDisplayValue('A-ONLY-WORKOUT-PASTE-TEXT')).toBeNull();
  });

  it('3. switches workout logs cleanly from A to B on /plan without unmounting', async () => {
    const planA = makeAccountPlan('Plan A', 'free_copy_paste');
    const planB = makeAccountPlan('Plan B', 'free_copy_paste');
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

    await saveConfirmedIntake('users/u-b', makeIntake('imperial'));
    await saveAndActivatePlan('users/u-b', planB);
    await saveExerciseLog({
      scope: 'users/u-b',
      planId: planB.id,
      weekNumber: 1,
      exerciseId: planB.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '95', reps: '10', weightUnit: 'imperial' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });

    mockSessionUser = { id: 'u-a', email: 'a@example.com' };
    renderApp('/plan');
    expect(await screen.findByText('Plan A')).toBeInTheDocument();
    expect(await screen.findByDisplayValue('185')).toBeInTheDocument();

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    expect(await screen.findByText('Plan B')).toBeInTheDocument();
    expect(await screen.findByDisplayValue('95')).toBeInTheDocument();
    expect(screen.queryByText('Plan A')).toBeNull();
    expect(screen.queryByDisplayValue('185')).toBeNull();
  });

  it('4. prevents a pending save from A from overwriting B after switching', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const realSaveDraft = localWorkspace.saveIntakeDraft;
    let resolveDelayedA!: () => void;
    let delayedSaveStarted = false;
    const saveSpy = vi.spyOn(localWorkspace, 'saveIntakeDraft').mockImplementation(
      async (scope, draft) => {
        if (scope === 'users/u-a') {
          delayedSaveStarted = true;
          await new Promise<void>((resolve) => {
            resolveDelayedA = resolve;
          });
        }
        return realSaveDraft(scope, draft);
      }
    );

    const user = userEvent.setup();
    renderApp('/intake');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    const heightA = await screen.findByLabelText('Height cm');
    fireEvent.change(heightA, { target: { value: '199' } });
    await waitFor(() => expect(delayedSaveStarted).toBe(true));

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));

    await act(async () => {
      resolveDelayedA();
    });
    saveSpy.mockRestore();

    await waitFor(async () => {
      const a = await getProfile('users/u-a');
      expect(a?.intakeDraft?.heightCm).toBe(199);
    });

    await closeWorkspaceDb();
    const reopenedB = await getProfile('users/u-b');
    expect(reopenedB?.intakeDraft?.heightCm).toBe(166);
    expect(reopenedB?.intakeDraft?.weightKg).toBe(67);
    expect(reopenedB?.intakeDraft?.injuries).toBe('B-only draft');
  });

  it('5. hides A immediately and blocks editing while B hydration is delayed', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const user = userEvent.setup();
    renderApp('/intake');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByLabelText('Weight kg')).toHaveValue(91);

    const realGetProfile = localWorkspace.getProfile;
    let resolveBProfile!: () => void;
    const getSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (scope) => {
      if (scope === 'users/u-b') {
        await new Promise<void>((resolve) => {
          resolveBProfile = resolve;
        });
      }
      return realGetProfile(scope);
    });

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    expect(await screen.findByText(/Loading your workspace/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Weight kg')).toBeNull();
    expect(screen.queryByDisplayValue('91')).toBeNull();

    await act(async () => {
      resolveBProfile();
    });
    getSpy.mockRestore();

    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));
    expect(screen.queryByText(/Loading your workspace/i)).toBeNull();
  });

  it('6. handles failed B workspace hydration safely with retry and intact records', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    renderApp('/intake');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    let failB = true;
    mockRpcImpl = async () => {
      if (failB) {
        return { data: null, error: { message: 'Temporary RPC failure' } };
      }
      return {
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
      };
    };

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to load your workspace/i);
    expect(screen.queryByLabelText('Weight kg')).toBeNull();

    failB = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));
    expect(await screen.findByText('Biological sex')).toBeInTheDocument();
  });

  it('7. survives rapid A -> B -> A transitions without cross-account contamination', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    renderApp('/intake');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    act(() => {
      mockSessionUser = { id: 'u-b', email: 'b@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
      mockSessionUser = { id: 'u-a', email: 'a@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
    });

    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    await closeWorkspaceDb();
    expect((await getProfile('users/u-a'))?.intakeDraft?.injuries).toBe('A-only draft');
    expect((await getProfile('users/u-b'))?.intakeDraft?.injuries).toBe('B-only draft');
  });

  it('8. hides editing UI on external SIGNED_OUT while preserving persisted records', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const user = userEvent.setup();
    renderApp('/intake');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByLabelText('Weight kg')).toHaveValue(91);

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });

    await waitFor(() => expect(storeRef?.currentPath).toBe('/'));
    expect(screen.queryByLabelText('Weight kg')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Create Account' })).toBeInTheDocument();

    await closeWorkspaceDb();
    expect((await getProfile('users/u-a'))?.intakeDraft?.weightKg).toBe(91);
  });

  it('9. preserves in-progress edits during same-account TOKEN_REFRESHED', async () => {
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const user = userEvent.setup();
    renderApp('/generate');
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    const textarea = await screen.findByLabelText('AI Workout Text');
    await user.click(textarea);
    await user.paste('A-IN-PROGRESS-EDIT');

    act(() => {
      authStateListener?.('TOKEN_REFRESHED', { user: mockSessionUser! });
    });

    expect(screen.getByLabelText('AI Workout Text')).toHaveValue('A-IN-PROGRESS-EDIT');
  });

  it('10. ignores stale A hydration response completing after switching to B', async () => {
    const planA = makeAccountPlan('Stale Plan A', 'free_copy_paste');
    await saveAndActivatePlan('users/u-a', planA);
    await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    const realGetProfile = localWorkspace.getProfile;
    let resolveStaleA!: () => void;
    let staleAStarted = false;
    let staleGetEntered = false;
    const getSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (scope) => {
      if (scope === 'users/u-a' && staleAStarted) {
        staleGetEntered = true;
        await new Promise<void>((resolve) => {
          resolveStaleA = resolve;
        });
      }
      return realGetProfile(scope);
    });

    renderApp('/intake');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    staleAStarted = true;
    let staleRefresh!: Promise<unknown>;
    act(() => {
      staleRefresh = storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(staleGetEntered).toBe(true));

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));

    await act(async () => {
      resolveStaleA();
      await staleRefresh;
    });
    getSpy.mockRestore();

    expect(storeRef?.userId).toBe('u-b');
    expect(storeRef?.profile?.intake?.weightKg).toBe(67);
    expect(await listPlans('users/u-a')).toHaveLength(1);
    expect(await listPlans('users/u-b')).toHaveLength(0);
  });

  function makeValidBlueprint(programName: string) {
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
    return {
      programName,
      phases: [
        { startWeek: 1, endWeek: 2, phaseName: 'Volume', sessions },
        { startWeek: 3, endWeek: 4, phaseName: 'Strength', sessions },
      ],
    };
  }

  function makeValidJsonFile(programName: string, deferredText: () => Promise<string>): File {
    const file = new File([JSON.stringify(makeValidBlueprint(programName))], 'plan.json', {
      type: 'application/json',
    });
    Object.defineProperty(file, 'text', { value: deferredText });
    return file;
  }

  it('Section 63 #1a: delayed file import from A cannot leak into B or overwrite B preview', async () => {
    const { intakeB } = await seedTwoMetricProfiles();
    await setPendingPreview({
      scope: 'users/u-b',
      blueprint: makeValidBlueprint('Existing B Preview'),
      intake: intakeB,
      origin: 'free_copy_paste',
      createdAt: '2026-12-10T10:00:00.000Z',
    });

    mockSessionUser = { id: 'u-a', email: 'a@example.com' };
    const { container } = renderApp('/generate');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    let resolveFileText!: (text: string) => void;
    let fileTextStarted = false;
    const file = makeValidJsonFile('A File Plan', () => {
      fileTextStarted = true;
      return new Promise<string>((resolve) => {
        resolveFileText = resolve;
      });
    });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(fileTextStarted).toBe(true));

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));

    await act(async () => {
      resolveFileText(JSON.stringify(makeValidBlueprint('A File Plan')));
    });

    expect(storeRef?.currentPath).toBe('/generate');
    expect(storeRef?.pendingPreview?.scope).toBe('users/u-b');
    expect(storeRef?.pendingPreview?.blueprint.programName).toBe('Existing B Preview');

    await closeWorkspaceDb();
    expect(await getPendingPreview('users/u-a')).toBeUndefined();
    expect((await getPendingPreview('users/u-b'))?.blueprint.programName).toBe(
      'Existing B Preview'
    );
    expect(await listPlans('users/u-b')).toHaveLength(0);
  });

  it('Section 63 #1b: delayed clipboard import from A cannot leak into B or overwrite B preview', async () => {
    const { intakeB } = await seedTwoMetricProfiles();
    await setPendingPreview({
      scope: 'users/u-b',
      blueprint: makeValidBlueprint('Existing B Preview'),
      intake: intakeB,
      origin: 'free_copy_paste',
      createdAt: '2026-12-10T10:00:00.000Z',
    });

    let resolveClipboard!: (text: string) => void;
    let clipboardStarted = false;
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => undefined),
        readText: () => {
          clipboardStarted = true;
          return new Promise<string>((resolve) => {
            resolveClipboard = resolve;
          });
        },
      },
    });

    try {
      mockSessionUser = { id: 'u-a', email: 'a@example.com' };
      renderApp('/generate');
      await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

      fireEvent.click(screen.getByRole('button', { name: /Paste from Clipboard/i }));
      await waitFor(() => expect(clipboardStarted).toBe(true));

      mockSessionUser = { id: 'u-b', email: 'b@example.com' };
      act(() => {
        authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
      });
      await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
      await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));

      await act(async () => {
        resolveClipboard(JSON.stringify(makeValidBlueprint('A Clipboard Plan')));
      });

      expect(storeRef?.currentPath).toBe('/generate');
      expect(storeRef?.pendingPreview?.scope).toBe('users/u-b');
      expect(storeRef?.pendingPreview?.blueprint.programName).toBe('Existing B Preview');

      await closeWorkspaceDb();
      expect(await getPendingPreview('users/u-a')).toBeUndefined();
      expect((await getPendingPreview('users/u-b'))?.blueprint.programName).toBe(
        'Existing B Preview'
      );
      expect(await listPlans('users/u-b')).toHaveLength(0);
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
    }
  });

  it('Section 63 #1c: delayed file and clipboard imports are ignored after A -> B -> A and after SIGNED_OUT', async () => {
    await seedTwoMetricProfiles();

    // Delayed file import during A -> B -> A
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };
    const view1 = renderApp('/generate');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    let resolveFile!: (text: string) => void;
    let fileStarted = false;
    const file = makeValidJsonFile('Stale A File', () => {
      fileStarted = true;
      return new Promise<string>((resolve) => {
        resolveFile = resolve;
      });
    });
    const fileInput = view1.container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(fileStarted).toBe(true));

    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(67));

    mockSessionUser = { id: 'u-a', email: 'a@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    await act(async () => {
      resolveFile(JSON.stringify(makeValidBlueprint('Stale A File')));
    });

    expect(storeRef?.currentPath).toBe('/generate');
    expect(storeRef?.pendingPreview).toBeNull();
    expect(await getPendingPreview('users/u-a')).toBeUndefined();

    // Delayed clipboard import during SIGNED_OUT
    let resolveClip!: (text: string) => void;
    let clipStarted = false;
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => undefined),
        readText: () => {
          clipStarted = true;
          return new Promise<string>((resolve) => {
            resolveClip = resolve;
          });
        },
      },
    });
    try {
      fireEvent.click(screen.getByRole('button', { name: /Paste from Clipboard/i }));
      await waitFor(() => expect(clipStarted).toBe(true));

      mockSessionUser = null;
      act(() => {
        authStateListener?.('SIGNED_OUT', null);
      });
      await waitFor(() => expect(storeRef?.currentPath).toBe('/'));

      await act(async () => {
        resolveClip(JSON.stringify(makeValidBlueprint('Signed Out Clip')));
      });

      expect(storeRef?.userId).toBeNull();
      expect(storeRef?.currentPath).toBe('/');
      expect(await getPendingPreview('users/u-a')).toBeUndefined();
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
      view1.unmount();
    }
  });

  it('Section 63 #1d: allows normal imports and same-account TOKEN_REFRESHED during delayed import, and rejects mismatched preview ownership', async () => {
    const { intakeA } = await seedTwoMetricProfiles();
    mockSessionUser = { id: 'u-a', email: 'a@example.com' };

    let resolveFile!: (text: string) => void;
    let fileStarted = false;
    const file = makeValidJsonFile('Same Account Plan', () => {
      fileStarted = true;
      return new Promise<string>((resolve) => {
        resolveFile = resolve;
      });
    });

    const view = renderApp('/generate');
    await waitFor(() => expect(storeRef?.profile?.intake?.weightKg).toBe(91));

    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(fileStarted).toBe(true));

    // Same-account token refresh must NOT invalidate the pending import
    act(() => {
      authStateListener?.('TOKEN_REFRESHED', { user: mockSessionUser! });
    });

    await act(async () => {
      resolveFile(JSON.stringify(makeValidBlueprint('Same Account Plan')));
    });

    await waitFor(() => expect(storeRef?.currentPath).toBe('/preview'));
    expect(storeRef?.pendingPreview?.scope).toBe('users/u-a');
    expect(await screen.findByText('Same Account Plan')).toBeInTheDocument();
    view.unmount();

    // Independent display-time mismatch check on PlanPreviewScreen
    const mismatchedPreview = {
      scope: 'users/u-a' as const,
      blueprint: makeValidBlueprint('Foreign Preview'),
      intake: intakeA,
      origin: 'free_copy_paste' as const,
      createdAt: '2026-12-10T10:00:00.000Z',
    };
    mockSessionUser = { id: 'u-b', email: 'b@example.com' };
    await setPendingPreview(mismatchedPreview);

    const mismatchRender = render(
      <AppStoreProvider>
        <PlanPreviewScreen />
      </AppStoreProvider>
    );
    expect(await screen.findByText(/No workout plan is waiting for preview/i)).toBeInTheDocument();
    expect(screen.queryByText('Foreign Preview')).toBeNull();
    mismatchRender.unmount();
  });

  it('Section 63 #2: handles rejected getSession, failed listOutbox, repeated retries, and stale early rejections with zero unhandled rejections', async () => {
    await seedTwoMetricProfiles();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    const nodeProc = (
      globalThis as unknown as {
        process: {
          on: (event: string, listener: (reason: unknown) => void) => void;
          off: (event: string, listener: (reason: unknown) => void) => void;
        };
      }
    ).process;
    nodeProc.on('unhandledRejection', onUnhandled);

    try {
      // 2a: Rejected listOutbox during signed-in startup
      mockSessionUser = { id: 'u-a', email: 'a@example.com' };
      const realListOutbox = localWorkspace.listOutbox;
      let failOutboxOnce = true;
      const outboxSpy = vi.spyOn(localWorkspace, 'listOutbox').mockImplementation(async (scope) => {
        if (scope === 'users/u-a' && failOutboxOnce) {
          failOutboxOnce = false;
          throw new Error('INTERNAL_IDB_SECRET_DETAIL');
        }
        return realListOutbox(scope);
      });
      let failRetryRpcOnce = true;
      const origRpc = mockRpcImpl;
      mockRpcImpl = async (fn, params) => {
        if (failRetryRpcOnce) {
          failRetryRpcOnce = false;
          return { data: null, error: { message: 'INTERNAL_RPC_DETAIL' } };
        }
        return origRpc(fn, params);
      };

      const startupView = renderApp('/plan');
      expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to load your workspace/i);
      await waitFor(() => expect(storeRef?.ready).toBe(true));
      expect(screen.queryByText(/INTERNAL_IDB_SECRET_DETAIL/)).toBeNull();

      // Repeated failure stays recoverable without exposing provider details
      await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to load your workspace/i);
      expect(screen.queryByText(/INTERNAL_RPC_DETAIL/)).toBeNull();

      // Next retry succeeds
      await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      expect(storeRef?.profile?.intake?.weightKg).toBe(91);
      outboxSpy.mockRestore();
      mockRpcImpl = origRpc;

      // 2b: Rejected getSession during Account B session recheck
      mockSessionUser = { id: 'u-b', email: 'b@example.com' };
      let failSessionB = true;
      mockGetSessionImpl = async () => {
        if (failSessionB) {
          throw new Error('INTERNAL_AUTH_PROVIDER_DETAIL');
        }
        return {
          data: {
            session: mockSessionUser
              ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
              : null,
          },
          error: null,
        };
      };

      act(() => {
        authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
      });

      expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to load your workspace/i);
      expect(screen.queryByText(/INTERNAL_AUTH_PROVIDER_DETAIL/)).toBeNull();

      failSessionB = false;
      await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      expect(storeRef?.userId).toBe('u-b');
      expect(storeRef?.profile?.intake?.weightKg).toBe(67);

      // 2c: Stale rejection from A cannot replace loaded Account B workspace
      mockSessionUser = { id: 'u-a', email: 'a@example.com' };
      act(() => {
        authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
      });
      await waitFor(() => expect(storeRef?.userId).toBe('u-a'));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      expect(storeRef?.profile?.intake?.weightKg).toBe(91);

      let rejectStaleA!: (err: Error) => void;
      let staleSessionStarted = false;
      mockGetSessionImpl = () => {
        if (!staleSessionStarted) {
          staleSessionStarted = true;
          return new Promise((_resolve, reject) => {
            rejectStaleA = reject;
          });
        }
        return Promise.resolve({
          data: {
            session: mockSessionUser
              ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
              : null,
          },
          error: null,
        });
      };

      let pendingStale!: Promise<unknown>;
      act(() => {
        pendingStale = storeRef!.refreshProStatus();
      });
      await waitFor(() => expect(staleSessionStarted).toBe(true));

      mockSessionUser = { id: 'u-b', email: 'b@example.com' };
      act(() => {
        authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
      });
      await waitFor(() => expect(storeRef?.userId).toBe('u-b'));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      expect(storeRef?.profile?.intake?.weightKg).toBe(67);

      await act(async () => {
        rejectStaleA(new Error('STALE_A_SESSION_ERROR'));
        await pendingStale;
      });

      expect(storeRef?.workspaceStatus).toBe('ready');
      expect(storeRef?.userId).toBe('u-b');
      expect(storeRef?.profile?.intake?.weightKg).toBe(67);

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toHaveLength(0);
      startupView.unmount();

      await closeWorkspaceDb();
      expect((await getProfile('users/u-a'))?.intakeDraft?.weightKg).toBe(91);
      expect((await getProfile('users/u-b'))?.intakeDraft?.weightKg).toBe(67);
    } finally {
      nodeProc.off('unhandledRejection', onUnhandled);
    }
  });
});
