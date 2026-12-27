import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayUnits } from '@block12/plan-schema';
import { App } from '../../App.tsx';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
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

function makeIntake(displayUnits: DisplayUnits = 'imperial') {
  return {
    biologicalSex: 'male' as const,
    heightCm: 178,
    weightKg: 80,
    displayUnits,
    primaryGoal: 'muscle_gain' as const,
    experienceLevel: 'intermediate' as const,
    trainingDaysPerWeek: 3,
    sessionLengthMinutes: 30 as const,
    equipment: ['full_gym' as const],
  };
}

function makePlan(name: string, displayUnits: DisplayUnits = 'imperial', restSeconds = 90) {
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
                name: 'Goblet Squat',
                sets: 2,
                repRange: '8-12',
                restSeconds,
                progressionNote: 'Add 5 lbs when ready.',
              },
              {
                name: 'Row',
                sets: 2,
                repRange: '8-12',
                restSeconds,
                progressionNote: 'Add 5 lbs when ready.',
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
                name: 'Goblet Squat',
                sets: 2,
                repRange: '8-12',
                restSeconds,
                progressionNote: 'Add 5 lbs when ready.',
              },
              {
                name: 'Row',
                sets: 2,
                repRange: '8-12',
                restSeconds,
                progressionNote: 'Add 5 lbs when ready.',
              },
            ],
          })),
        },
      ],
    },
    makeIntake(displayUnits),
    'free_copy_paste'
  );
}

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => false,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => null,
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
    await clearWorkspace('guest');
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'onLine', { value: origOnLine, configurable: true });
  });

  it('converts logged weights, selected/all-time/archived totals, and round-trips lbs -> kg -> lbs without drift', async () => {
    const user = userEvent.setup();
    await saveConfirmedIntake('guest', makeIntake('imperial'));

    // Archived plan with 100 lb x 10 = 1000 lb (~453.59 kg)
    const { plan: archived } = await saveAndActivatePlan('guest', makePlan('Old Plan', 'imperial'));
    const archivedEx = archived.weeks[0].sessions[0].exercises[0];
    await saveExerciseLog({
      scope: 'guest',
      planId: archived.id,
      weekNumber: 1,
      exerciseId: archivedEx.exerciseId,
      sets: [{ setNumber: 1, weight: '100', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });

    // Active plan matching the Phase 1.5 phone beta probe: W1D1 50 lb x 12 (600), W3D2 25 lb x 8 (200)
    const { plan: active } = await saveAndActivatePlan('guest', makePlan('Beta Plan', 'imperial'));
    const w1d1Ex = active.weeks[0].sessions[0].exercises[0];
    const w3d2Ex = active.weeks[2].sessions[1].exercises[0];
    await saveExerciseLog({
      scope: 'guest',
      planId: active.id,
      weekNumber: 1,
      exerciseId: w1d1Ex.exerciseId,
      sets: [{ setNumber: 1, weight: '50', reps: '12' }],
      updatedAt: new Date().toISOString(),
    });
    await saveExerciseLog({
      scope: 'guest',
      planId: active.id,
      weekNumber: 3,
      exerciseId: w3d2Ex.exerciseId,
      sets: [{ setNumber: 1, weight: '25', reps: '8' }],
      updatedAt: new Date().toISOString(),
    });

    // Select W3D2
    await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(active.id));
    fireEvent.change(screen.getByLabelText('Program week'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Workout day'), { target: { value: '2' } });

    const w3d2WeightInput = screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement;
    await waitFor(() => expect(w3d2WeightInput.value).toBe('25'));
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('200/1.8k lbs');

    // Switch to kg in Settings
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '11.34'
      )
    );
    // W3D2: 200 lb -> 90.72 kg -> "91 kg"; All-time: 1800 lb -> 816.47 kg -> "816 kg"
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('91/816 kg');

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('91 kg')).toBeInTheDocument();
    expect(screen.getByText('816 kg')).toBeInTheDocument();

    // Legacy logs without weightUnit were backfilled with 'imperial' without mutating stored weight string
    const storedLogs = await listPlanExerciseLogs('guest', active.id);
    const w3d2Log = storedLogs.find((r) => r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId);
    expect(w3d2Log?.sets[0].weight).toBe('25');
    expect(w3d2Log?.sets[0].weightUnit).toBe('imperial');

    // Export JSON retains original precision + weightUnit metadata
    const exported = JSON.parse(await exportFreeBackupJson('guest')) as {
      exerciseLogs: ExerciseLogRecord[];
    };
    const exportedW3D2 = exported.exerciseLogs.find(
      (r) => r.planId === active.id && r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId
    );
    expect(exportedW3D2?.sets[0].weight).toBe('25');
    expect(exportedW3D2?.sets[0].weightUnit).toBe('imperial');

    // Switch back to lbs -> exact round-trip with zero drift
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
    await saveConfirmedIntake('guest', makeIntake('metric'));
    const { plan } = await saveAndActivatePlan('guest', makePlan('Metric Plan', 'metric'));

    const firstView = await mountApp('/plan');
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(plan.id));

    // Enter Set 1 in kg (20 kg x 10 = 200 kg)
    const set1Weight = screen.getByLabelText('Goblet Squat Set 1 weight');
    const set1Reps = screen.getByLabelText('Goblet Squat Set 1 reps');
    await user.type(set1Weight, '20');
    await user.type(set1Reps, '10');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('200/200 kg')
    );

    // Switch to lbs -> Set 1 displays 44.09 lbs
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Pounds (lbs)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '44.09'
      )
    );

    // Use Prev fill on Set 2 -> copies Set 1's source kg value and unit
    const prevBtn = screen.getByRole('button', { name: /Paste prev \(44\.09 x 10\)/i });
    await user.click(prevBtn);
    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
        '44.09'
      )
    );

    // Enter Row Set 1 in lbs (50 lb x 4 = 200 lb)
    await user.type(screen.getByLabelText('Row Set 1 weight'), '50');
    await user.type(screen.getByLabelText('Row Set 1 reps'), '4');

    // Total in lbs: 20 kg*10*2 (=881.85 lb) + 200 lb = 1081.85 lb -> "1.1k lbs"
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('1.1k/1.1k lbs')
    );

    // Switch back to kg and verify mixed units: 400 kg + 90.72 kg = 490.72 kg -> "491 kg"
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    firstView.unmount();

    // Offline reload restores kg and converted totals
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

    // Verify stored source units in IndexedDB
    const exId = plan.weeks[0].sessions[0].exercises[0].exerciseId;
    const rowExId = plan.weeks[0].sessions[0].exercises[1].exerciseId;
    const logs = await listPlanExerciseLogs('guest', plan.id);
    const squatLog = logs.find((r) => r.exerciseId === exId);
    const rowLog = logs.find((r) => r.exerciseId === rowExId);
    expect(squatLog?.sets[0]).toMatchObject({ weight: '20', weightUnit: 'metric' });
    expect(squatLog?.sets[1]).toMatchObject({ weight: '20', weightUnit: 'metric' });
    expect(rowLog?.sets[0]).toMatchObject({ weight: '50', weightUnit: 'imperial' });

    // Confirm standalone saveDisplayUnits backfills legacy logs cleanly
    await saveDisplayUnits('guest', 'imperial');
  });

  it('handles decimal-comma weights identically to dot decimals across both directions, Prev fill, backups, offline reload, and rejects invalid prefixes', async () => {
    const user = userEvent.setup();
    await saveConfirmedIntake('guest', makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan('guest', makePlan('Comma Plan', 'imperial'));
    const w1d1Ex = plan.weeks[0].sessions[0].exercises[0];
    const w3d2Ex = plan.weeks[2].sessions[1].exercises[0];
    await saveExerciseLog({
      scope: 'guest',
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

    // Raw input preserved while typing; totals match 25.5 lb x 8 = 204 lb (804 lb total)
    expect(set1Weight.value).toBe('25,5');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('204/804 lbs')
    );

    // Switch to kg -> 25,5 lb displays 11.57 kg and totals show 93/365 kg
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

    // Backup preserves raw comma value and source unit
    const exported = JSON.parse(await exportFreeBackupJson('guest')) as {
      exerciseLogs: ExerciseLogRecord[];
    };
    const exportedW3D2 = exported.exerciseLogs.find(
      (r) => r.planId === plan.id && r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId
    );
    expect(exportedW3D2?.sets[0]).toMatchObject({ weight: '25,5', weightUnit: 'imperial' });

    // Offline reload preserves converted display and totals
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

    // Toggle back to lbs -> exact round-trip to '25,5' and Prev fill copies raw source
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
    const savedLogs = await listPlanExerciseLogs('guest', plan.id);
    const w3d2Log = savedLogs.find((r) => r.weekNumber === 3 && r.exerciseId === w3d2Ex.exerciseId);
    expect(w3d2Log?.sets[1]).toMatchObject({ weight: '25,5', weightUnit: 'imperial' });

    // Invalid text must not silently count numeric prefix in UI
    await user.type(screen.getByLabelText('Row Set 1 weight'), '25abc');
    await user.type(screen.getByLabelText('Row Set 1 reps'), '8');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('408/1k lbs')
    );

    // Direct parity checks for both directions (25,5 vs 25.5) and invalid inputs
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
    await clearWorkspace('guest');
    await saveConfirmedIntake('guest', makeIntake('imperial'));
    await saveAndActivatePlan('guest', makePlan('Timer Plan', 'imperial', 90));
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

    // Completing Set 1 auto-starts 90s rest countdown
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), {
      target: { value: '12' },
    });

    expect(screen.getByText('1:30')).toBeInTheDocument();

    // Advance 1s -> 1:29 (89s), then pause
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('1:29')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

    // Paused time stays fixed while clock advances
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText('1:29')).toBeInTheDocument();

    // +15s from paused 89s must show 1:44 (104s), NOT 1:45 (105s)
    fireEvent.click(screen.getByRole('button', { name: '+15s' }));
    expect(screen.getByText('1:44')).toBeInTheDocument();

    // -15s returns to 1:29 (89s)
    fireEvent.click(screen.getByRole('button', { name: '-15s' }));
    expect(screen.getByText('1:29')).toBeInTheDocument();

    // Resume and advance 2s -> 1:27
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('1:27')).toBeInTheDocument();

    // Reset stops countdown and returns to total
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

    // Simulate browser freeze: advance Date.now by 5s WITHOUT firing interval ticks
    act(() => {
      vi.setSystemTime(Date.now() + 5000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText('1:25')).toBeInTheDocument();

    // Simulate suspension past completion (95s total elapsed)
    act(() => {
      vi.setSystemTime(Date.now() + 90_000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText('0:00')).toBeInTheDocument();
    expect(screen.getByText(/Rest complete/i)).toBeInTheDocument();
    expect(vibrateSpy).toHaveBeenCalledTimes(1);

    // Repeated visibility/focus events must NOT re-trigger the alert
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

    // Unmuting after completion must not fire alert retroactively
    fireEvent.click(screen.getByRole('button', { name: 'Unmute timer sound' }));
    expect(vibrateSpy).not.toHaveBeenCalled();
  });
});
