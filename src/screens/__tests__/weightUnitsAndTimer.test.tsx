import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { makeIntake, makeWorkoutPlan as makePlan } from '../../test/workoutFixtures.ts';
import {
  clearWorkspace,
  exportFreeBackupJson,
  listPlanExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveDisplayUnits,
  saveExerciseLog,
  type ExerciseLogRecord,
} from '../../services/localWorkspace.ts';
import { computeSetVolume, formatDisplayWeight } from '../../plans/unitFormat.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../../state/appStore.tsx';

const TEST_SCOPE = 'users/u-units-test' as const;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-units-test',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: { id: 'u-units-test', email: 'units@example.com' },
          },
        },
      }),
      signOut: async () => ({ error: null }),
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => undefined } },
      }),
    },
    rpc: async () => ({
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
    }),
  }),
}));

describe('Issue #9: Preserve weights when changing units', () => {
  const origOnLine = navigator.onLine;
  let storeRef: AppStoreContextValue | null = null;

  const StoreProbe: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    }, [store]);
    return null;
  };

  async function mountApp(path = '/plan') {
    window.history.pushState({}, '', path);
    const view = render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    return view;
  }

  beforeEach(async () => {
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    storeRef = null;
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace(TEST_SCOPE);
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'onLine', { value: origOnLine, configurable: true });
  });

  it('converts logged weights, selected/all-time/archived totals, and round-trips lbs -> kg -> lbs without drift', async () => {
    const user = userEvent.setup();
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('imperial'));

    const { plan: archived } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Old Plan', 'imperial'));
    const archivedEx = archived.weeks[0].sessions[0].exercises[0];
    await saveExerciseLog({
      scope: TEST_SCOPE,
      planId: archived.id,
      weekNumber: 1,
      exerciseId: archivedEx.exerciseId,
      sets: [{ setNumber: 1, weight: '100', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });

    const { plan: active } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Beta Plan', 'imperial'));
    const w1d1Ex = active.weeks[0].sessions[0].exercises[0];
    const w3d2Ex = active.weeks[2].sessions[1].exercises[0];
    await saveExerciseLog({
      scope: TEST_SCOPE,
      planId: active.id,
      weekNumber: 1,
      exerciseId: w1d1Ex.exerciseId,
      sets: [{ setNumber: 1, weight: '50', reps: '12' }],
      updatedAt: new Date().toISOString(),
    });
    await saveExerciseLog({
      scope: TEST_SCOPE,
      planId: active.id,
      weekNumber: 3,
      exerciseId: w3d2Ex.exerciseId,
      sets: [{ setNumber: 1, weight: '25', reps: '8' }],
      updatedAt: new Date().toISOString(),
    });

    await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(active.id));
    fireEvent.change(screen.getByLabelText('Program week'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Workout day'), { target: { value: '2' } });

    const w3d2WeightInput = screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement;
    await waitFor(() => expect(w3d2WeightInput.value).toBe('25'));
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('200/1.8k lbs');

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '11.34'
      )
    );
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('91/816 kg');

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('91 kg')).toBeInTheDocument();
    expect(screen.getByText('816 kg')).toBeInTheDocument();

    const storedLogs = await listPlanExerciseLogs(TEST_SCOPE, active.id);
    const w3d2Log = storedLogs.find((r) => r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId);
    expect(w3d2Log?.sets[0].weight).toBe('25');
    expect(w3d2Log?.sets[0].weightUnit).toBe('imperial');

    const exported = JSON.parse(await exportFreeBackupJson(TEST_SCOPE)) as {
      exerciseLogs: ExerciseLogRecord[];
    };
    const exportedW3D2 = exported.exerciseLogs.find(
      (r) => r.planId === active.id && r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId
    );
    expect(exportedW3D2?.sets[0].weight).toBe('25');
    expect(exportedW3D2?.sets[0].weightUnit).toBe('imperial');

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Pounds (lbs)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '25'
      )
    );
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('200/1.8k lbs');
  });

  it('preserves mixed-unit edits, Prev fill source unit, and offline reload in kg', async () => {
    const user = userEvent.setup();
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('metric'));
    const { plan } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Metric Plan', 'metric'));

    const firstView = await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(plan.id));

    const set1Weight = screen.getByLabelText('Goblet Squat Set 1 weight');
    const set1Reps = screen.getByLabelText('Goblet Squat Set 1 reps');
    await user.type(set1Weight, '20');
    await user.type(set1Reps, '10');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('200/200 kg')
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Pounds (lbs)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '44.09'
      )
    );

    const prevBtn = screen.getByRole('button', { name: /Paste prev \(44\.09 x 10\)/i });
    await user.click(prevBtn);
    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
        '44.09'
      )
    );

    await user.type(screen.getByLabelText('Row Set 1 weight'), '50');
    await user.type(screen.getByLabelText('Row Set 1 reps'), '4');

    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('1.1k/1.1k lbs')
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    firstView.unmount();

    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    storeRef = null;
    await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(plan.id));
    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '20'
      )
    );
    expect((screen.getByLabelText('Row Set 1 weight') as HTMLInputElement).value).toBe('22.68');
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('491/491 kg');

    const exId = plan.weeks[0].sessions[0].exercises[0].exerciseId;
    const rowExId = plan.weeks[0].sessions[0].exercises[1].exerciseId;
    const logs = await listPlanExerciseLogs(TEST_SCOPE, plan.id);
    const squatLog = logs.find((r) => r.exerciseId === exId);
    const rowLog = logs.find((r) => r.exerciseId === rowExId);
    expect(squatLog?.sets[0]).toMatchObject({ weight: '20', weightUnit: 'metric' });
    expect(squatLog?.sets[1]).toMatchObject({ weight: '20', weightUnit: 'metric' });
    expect(rowLog?.sets[0]).toMatchObject({ weight: '50', weightUnit: 'imperial' });

    await saveDisplayUnits(TEST_SCOPE, 'imperial');
  });

  it('handles decimal-comma weights identically to dot decimals across both directions, Prev fill, backups, offline reload, and rejects invalid prefixes', async () => {
    const user = userEvent.setup();
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Comma Plan', 'imperial'));
    const w1d1Ex = plan.weeks[0].sessions[0].exercises[0];
    const w3d2Ex = plan.weeks[2].sessions[1].exercises[0];
    await saveExerciseLog({
      scope: TEST_SCOPE,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: w1d1Ex.exerciseId,
      sets: [{ setNumber: 1, weight: '50', reps: '12', weightUnit: 'imperial' }],
      updatedAt: new Date().toISOString(),
    });

    const firstView = await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(plan.id));
    fireEvent.change(screen.getByLabelText('Program week'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Workout day'), { target: { value: '2' } });

    const set1Weight = screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement;
    const set1Reps = screen.getByLabelText('Goblet Squat Set 1 reps');
    await user.type(set1Weight, '25,5');
    await user.type(set1Reps, '8');

    expect(set1Weight.value).toBe('25,5');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('204/804 lbs')
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '11.57'
      )
    );
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('93/365 kg');

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('93 kg')).toBeInTheDocument();
    expect(screen.getByText('365 kg')).toBeInTheDocument();

    const exported = JSON.parse(await exportFreeBackupJson(TEST_SCOPE)) as {
      exerciseLogs: ExerciseLogRecord[];
    };
    const exportedW3D2 = exported.exerciseLogs.find(
      (r) => r.planId === plan.id && r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId
    );
    expect(exportedW3D2?.sets[0]).toMatchObject({ weight: '25,5', weightUnit: 'imperial' });

    firstView.unmount();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    storeRef = null;
    await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(plan.id));
    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '11.57'
      )
    );
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('93/365 kg');

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Pounds (lbs)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '25,5'
      )
    );
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('204/804 lbs');

    await user.click(screen.getByRole('button', { name: /Paste prev \(25,5 x 8\)/i }));
    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
        '25,5'
      )
    );
    const savedLogs = await listPlanExerciseLogs(TEST_SCOPE, plan.id);
    const w3d2Log = savedLogs.find((r) => r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId);
    expect(w3d2Log?.sets[1]).toMatchObject({ weight: '25,5', weightUnit: 'imperial' });

    await user.type(screen.getByLabelText('Row Set 1 weight'), '25abc');
    await user.type(screen.getByLabelText('Row Set 1 reps'), '8');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('408/1k lbs')
    );

    expect(formatDisplayWeight('25,5', 'imperial', 'metric')).toBe(
      formatDisplayWeight('25.5', 'imperial', 'metric')
    );
    expect(formatDisplayWeight('25,5', 'metric', 'imperial')).toBe('56.22');
    expect(formatDisplayWeight('25,5', 'metric', 'imperial')).toBe(
      formatDisplayWeight('25.5', 'metric', 'imperial')
    );
    expect(computeSetVolume('25,5', '8', 'metric', 'imperial')).toBeCloseTo(
      computeSetVolume('25.5', '8', 'metric', 'imperial'),
      6
    );
    expect(Math.round(computeSetVolume('25,5', '8', 'metric', 'imperial'))).toBe(450);
    expect(computeSetVolume('25abc', '8', 'imperial', 'imperial')).toBe(0);
    expect(computeSetVolume('25,5kg', '8', 'imperial', 'metric')).toBe(0);
    expect(computeSetVolume('1,2,3', '8', 'imperial', 'metric')).toBe(0);
    expect(formatDisplayWeight('25abc', 'imperial', 'metric')).toBe('25abc');
  });
});

describe('Issue #10: Keep rest time accurate with elapsed timestamps', () => {
  const origVibrate = navigator.vibrate;
  let vibrateSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vibrateSpy = vi.fn(() => true);
    Object.defineProperty(navigator, 'vibrate', { value: vibrateSpy, configurable: true });
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace(TEST_SCOPE);
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('imperial'));
    await saveAndActivatePlan(TEST_SCOPE, makePlan('Timer Plan', 'imperial', 90));
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, 'vibrate', { value: origVibrate, configurable: true });
  });

  async function mountPlan() {
    window.history.pushState({}, '', '/plan');
    render(
      <AppStoreProvider>
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(screen.getByText('Timer Plan')).toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeEnabled()
    );
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
  }

  it('keeps paused time fixed, applies +15s/-15s to remaining time, and supports resume/reset', async () => {
    await mountPlan();

    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), {
      target: { value: '12' },
    });

    expect(screen.getByText('1:30')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('1:29')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText('1:29')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '+15s' }));
    expect(screen.getByText('1:44')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '-15s' }));
    expect(screen.getByText('1:29')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('1:27')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('1:30')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
  });

  it('syncs elapsed time after background suspension and alerts only once on completion', async () => {
    await mountPlan();

    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), {
      target: { value: '12' },
    });
    expect(screen.getByText('1:30')).toBeInTheDocument();

    act(() => {
      vi.setSystemTime(Date.now() + 5000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText('1:25')).toBeInTheDocument();

    act(() => {
      vi.setSystemTime(Date.now() + 90_000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText('0:00')).toBeInTheDocument();
    expect(screen.getByText(/Rest complete/i)).toBeInTheDocument();
    expect(vibrateSpy).toHaveBeenCalledTimes(1);

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(vibrateSpy).toHaveBeenCalledTimes(1);
  });

  it('does not alert when muted and does not retroactively alert when unmuted after completion', async () => {
    await mountPlan();

    fireEvent.click(screen.getByRole('button', { name: 'Mute timer sound' }));
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), {
      target: { value: '12' },
    });

    act(() => {
      vi.setSystemTime(Date.now() + 95_000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText('0:00')).toBeInTheDocument();
    expect(vibrateSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Unmute timer sound' }));
    expect(vibrateSpy).not.toHaveBeenCalled();
  });
});
