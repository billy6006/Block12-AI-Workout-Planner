import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayUnits } from '@block12/plan-schema';
import { App } from '../../App.tsx';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  exportFreeBackupJson,
  listPlanExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  type ExerciseLogRecord,
} from '../../services/localWorkspace.ts';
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

function makePlan(name: string, displayUnits: DisplayUnits = 'imperial') {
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
                restSeconds: 90,
                progressionNote: 'Add 5 lbs when ready.',
              },
              {
                name: 'Row',
                sets: 2,
                repRange: '8-12',
                restSeconds: 90,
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
                restSeconds: 90,
                progressionNote: 'Add 5 lbs when ready.',
              },
              {
                name: 'Row',
                sets: 2,
                repRange: '8-12',
                restSeconds: 90,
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

describe('Issue #12: Preserve saved sets while workout logs load', () => {
  const realListPlanLogs = localWorkspace.listPlanExerciseLogs;
  let storeRef: AppStoreContextValue | null = null;
  let planId = '';
  let exerciseId = '';

  const StoreProbe: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    }, [store]);
    return null;
  };

  async function mountPlan() {
    window.history.pushState({}, '', '/plan');
    const view = render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(planId));
    return view;
  }

  beforeEach(async () => {
    storeRef = null;
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace('guest');
    await saveConfirmedIntake('guest', makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan('guest', makePlan('Load Safety Plan', 'imperial'));
    planId = plan.id;
    exerciseId = plan.weeks[0].sessions[0].exercises[0].exerciseId;
    await saveExerciseLog({
      scope: 'guest',
      planId,
      weekNumber: 1,
      exerciseId,
      sets: [{ setNumber: 1, weight: '50', reps: '12', weightUnit: 'imperial' }],
      updatedAt: new Date().toISOString(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks edits during delayed read, then preserves both sets, 804 lb total, and backup across reload', async () => {
    const user = userEvent.setup();
    let resolveDelayedRead!: (rows: ExerciseLogRecord[]) => void;
    const realRows = await realListPlanLogs('guest', planId);

    const spy = vi
      .spyOn(localWorkspace, 'listPlanExerciseLogs')
      .mockImplementationOnce(
        () =>
          new Promise<ExerciseLogRecord[]>((resolve) => {
            resolveDelayedRead = resolve;
          })
      );

    const firstView = await mountPlan();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    const set1Weight = screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement;
    const set2Weight = screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement;
    const set2Reps = screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement;

    // While loading, editing must be disabled and forced change must not overwrite Set 1
    expect(set1Weight).toBeDisabled();
    expect(set2Weight).toBeDisabled();
    expect(set2Reps).toBeDisabled();

    fireEvent.change(set2Weight, { target: { value: '25,5' } });
    fireEvent.change(set2Reps, { target: { value: '8' } });

    const midLoadLogs = await realListPlanLogs('guest', planId);
    expect(midLoadLogs[0]?.sets[0]).toMatchObject({
      weight: '50',
      reps: '12',
      weightUnit: 'imperial',
    });

    // Resolve delayed read -> Set 1 displays and inputs enable
    await act(async () => {
      resolveDelayedRead(realRows);
    });
    await waitFor(() => expect(set1Weight).toBeEnabled());
    expect(set1Weight.value).toBe('50');
    expect((screen.getByLabelText('Goblet Squat Set 1 reps') as HTMLInputElement).value).toBe('12');

    // Now enter Set 2 at 25,5 x 8
    await user.type(set2Weight, '25,5');
    await user.type(set2Reps, '8');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('804/804 lbs')
    );

    // Normal reload restores BOTH sets and 804 lb
    firstView.unmount();
    spy.mockRestore();
    storeRef = null;
    await mountPlan();

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe('50')
    );
    expect((screen.getByLabelText('Goblet Squat Set 1 reps') as HTMLInputElement).value).toBe('12');
    expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
      '25,5'
    );
    expect((screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement).value).toBe('8');
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('804/804 lbs');

    // Backup contains both sets with original precision and source units
    const exported = JSON.parse(await exportFreeBackupJson('guest')) as {
      exerciseLogs: ExerciseLogRecord[];
    };
    const log = exported.exerciseLogs.find((r) => r.planId === planId && r.exerciseId === exerciseId);
    expect(log?.sets[0]).toMatchObject({ weight: '50', reps: '12', weightUnit: 'imperial' });
    expect(log?.sets[1]).toMatchObject({ weight: '25,5', reps: '8', weightUnit: 'imperial' });
  });

  it('keeps inputs disabled and preserves saved sets on read failure, then recovers on Retry', async () => {
    const user = userEvent.setup();
    const spy = vi
      .spyOn(localWorkspace, 'listPlanExerciseLogs')
      .mockRejectedValueOnce(new Error('IndexedDB read failed'));

    await mountPlan();

    expect(await screen.findByRole('alert')).toHaveTextContent(/unable to load saved workout logs/i);
    expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeDisabled();
    expect(screen.getByLabelText('Goblet Squat Set 2 weight')).toBeDisabled();

    // Restore normal read and retry
    spy.mockRestore();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe('50')
    );
    expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeEnabled();
  });

  it('ignores late log read response resolving after a unit switch', async () => {
    const user = userEvent.setup();
    const realRows = await realListPlanLogs('guest', planId);
    let resolveStaleRead!: (rows: ExerciseLogRecord[]) => void;

    const spy = vi
      .spyOn(localWorkspace, 'listPlanExerciseLogs')
      .mockImplementationOnce(
        () =>
          new Promise<ExerciseLogRecord[]>((resolve) => {
            resolveStaleRead = resolve;
          })
      );

    await mountPlan();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    // Switch units to kg -> triggers newer load that resolves immediately
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '22.68'
      )
    );

    // Late stale response resolves -> must NOT overwrite converted kg value
    await act(async () => {
      resolveStaleRead(realRows);
    });
    expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
      '22.68'
    );
  });

  it('patchExerciseLogSet preserves untouched sets and source units atomically', async () => {
    await localWorkspace.patchExerciseLogSet({
      scope: 'guest',
      planId,
      weekNumber: 1,
      exerciseId,
      totalSets: 2,
      setIndex: 1,
      patch: { weight: '25,5', reps: '8', weightUnit: 'imperial' },
    });

    const logs = await listPlanExerciseLogs('guest', planId);
    expect(logs[0]?.sets[0]).toMatchObject({ weight: '50', reps: '12', weightUnit: 'imperial' });
    expect(logs[0]?.sets[1]).toMatchObject({ weight: '25,5', reps: '8', weightUnit: 'imperial' });
  });
});

describe('Issue #14: Silent workout save failures', () => {
  let storeRef: AppStoreContextValue | null = null;
  let planId = '';
  let exerciseId = '';

  const StoreProbe: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    }, [store]);
    return null;
  };

  async function mountPlanReady() {
    window.history.pushState({}, '', '/plan');
    const view = render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(planId));
    await waitFor(() =>
      expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeEnabled()
    );
    return view;
  }

  beforeEach(async () => {
    storeRef = null;
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace('guest');
    await saveConfirmedIntake('guest', makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan('guest', makePlan('Save Safety Plan', 'imperial'));
    planId = plan.id;
    exerciseId = plan.weeks[0].sessions[0].exercises[0].exerciseId;
    await saveExerciseLog({
      scope: 'guest',
      planId,
      weekNumber: 1,
      exerciseId,
      sets: [
        { setNumber: 1, weight: '50', reps: '12', weightUnit: 'imperial' },
        { setNumber: 2, weight: '25,5', reps: '8', weightUnit: 'imperial' },
      ],
      updatedAt: new Date().toISOString(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns on aborted IndexedDB write, keeps stored data intact, and persists edit on Retry Save', async () => {
    const user = userEvent.setup();
    const firstView = await mountPlanReady();

    // Abort the first write transaction on exercise_logs
    const origPut = IDBObjectStore.prototype.put;
    let shouldAbort = true;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey
    ) {
      if (shouldAbort && this.name === 'exercise_logs') {
        shouldAbort = false;
        this.transaction.abort();
        throw new DOMException('Transaction aborted', 'AbortError');
      }
      return origPut.call(this, value, key);
    });

    const set2Reps = screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement;
    await user.type(set2Reps, '1');
    expect(set2Reps.value).toBe('81');

    // Clear warning + Retry Save button; badge must NOT claim "Saved on this device only"
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);
    expect(screen.getByRole('button', { name: 'Retry Save' })).toBeInTheDocument();
    expect(screen.queryByText('Saved on this device only')).not.toBeInTheDocument();

    // Existing stored IndexedDB record must be preserved (still 8 reps)
    const beforeRetry = await listPlanExerciseLogs('guest', planId);
    expect(beforeRetry[0]?.sets[0]).toMatchObject({
      weight: '50',
      reps: '12',
      weightUnit: 'imperial',
    });
    expect(beforeRetry[0]?.sets[1]).toMatchObject({
      weight: '25,5',
      reps: '8',
      weightUnit: 'imperial',
    });

    // Retry Save persists latest edit (81 reps) and clears warning
    putSpy.mockRestore();
    await user.click(screen.getByRole('button', { name: 'Retry Save' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByText('Saved on this device only')).toBeInTheDocument()
    );

    // Reload and export confirm both sets and source units survived
    firstView.unmount();
    storeRef = null;
    await mountPlanReady();

    expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe('50');
    expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
      '25,5'
    );
    expect((screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement).value).toBe('81');

    const exported = JSON.parse(await exportFreeBackupJson('guest')) as {
      exerciseLogs: ExerciseLogRecord[];
    };
    const log = exported.exerciseLogs.find((r) => r.planId === planId && r.exerciseId === exerciseId);
    expect(log?.sets[0]).toMatchObject({ weight: '50', reps: '12', weightUnit: 'imperial' });
    expect(log?.sets[1]).toMatchObject({ weight: '25,5', reps: '81', weightUnit: 'imperial' });
  });

  it('ignores a stale save failure superseded by a later successful edit on the same set', async () => {
    const user = userEvent.setup();
    const realPatch = localWorkspace.patchExerciseLogSet;
    let rejectFirst!: (err: Error) => void;
    let callCount = 0;

    vi.spyOn(localWorkspace, 'patchExerciseLogSet').mockImplementation((params) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<ExerciseLogRecord>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return realPatch(params);
    });

    await mountPlanReady();

    const set2Reps = screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement;
    fireEvent.change(set2Reps, { target: { value: '81' } });
    fireEvent.change(set2Reps, { target: { value: '82' } });

    await waitFor(() =>
      expect(screen.getByText('Saved on this device only')).toBeInTheDocument()
    );

    // First write fails late -> must NOT show unsaved alert or overwrite '82'
    await act(async () => {
      rejectFirst(new Error('Stale write failed'));
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(set2Reps.value).toBe('82');
    const saved = await listPlanExerciseLogs('guest', planId);
    expect(saved[0]?.sets[1]?.reps).toBe('82');

    // Also verify userEvent interaction stays clean
    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByRole('heading', { name: 'Stats' })).toBeInTheDocument();
  });

  it('preserves unsaved failed edits across unit switches and clears stale save state on plan switch', async () => {
    const user = userEvent.setup();
    const realPatch = localWorkspace.patchExerciseLogSet;
    let failWrites = true;

    vi.spyOn(localWorkspace, 'patchExerciseLogSet').mockImplementation((params) => {
      if (failWrites) {
        return Promise.reject(new DOMException('Quota exceeded', 'QuotaExceededError'));
      }
      return realPatch(params);
    });

    await mountPlanReady();

    const set2Reps = screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement;
    await user.type(set2Reps, '1');
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);

    // Switch units to kg -> unsaved '81' reps and Retry Save must survive reload
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
        '11.57'
      )
    );
    expect((screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement).value).toBe('81');
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn't save/i);

    // Retry Save succeeds preserving original imperial weightUnit
    failWrites = false;
    await user.click(screen.getByRole('button', { name: 'Retry Save' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    const savedAfterRetry = await listPlanExerciseLogs('guest', planId);
    expect(savedAfterRetry[0]?.sets[1]).toMatchObject({
      weight: '25,5',
      reps: '81',
      weightUnit: 'imperial',
    });

    // Trigger another failed save then switch to a new plan -> stale alert clears
    failWrites = true;
    await user.type(screen.getByLabelText('Goblet Squat Set 2 reps'), '0');
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);

    await saveAndActivatePlan('guest', makePlan('New Active Plan', 'metric'));
    await act(async () => {
      await storeRef!.hydrateUserPreview();
    });
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('New Active Plan'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
