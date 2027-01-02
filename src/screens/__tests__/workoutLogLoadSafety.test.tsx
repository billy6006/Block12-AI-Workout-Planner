import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { makeIntake, makeWorkoutPlan as makePlan } from '../../test/workoutFixtures.ts';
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

const TEST_SCOPE = 'users/u-load-test' as const;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-load-test',
            user: { id: 'u-load-test', email: 'load@example.com' },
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
    await clearWorkspace(TEST_SCOPE);
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Load Safety Plan', 'imperial'));
    planId = plan.id;
    exerciseId = plan.weeks[0].sessions[0].exercises[0].exerciseId;
    await saveExerciseLog({
      scope: TEST_SCOPE,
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
    const realRows = await realListPlanLogs(TEST_SCOPE, planId);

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

    expect(set1Weight).toBeDisabled();
    expect(set2Weight).toBeDisabled();
    expect(set2Reps).toBeDisabled();

    fireEvent.change(set2Weight, { target: { value: '25,5' } });
    fireEvent.change(set2Reps, { target: { value: '8' } });

    const midLoadLogs = await realListPlanLogs(TEST_SCOPE, planId);
    expect(midLoadLogs[0]?.sets[0]).toMatchObject({
      weight: '50',
      reps: '12',
      weightUnit: 'imperial',
    });

    await act(async () => {
      resolveDelayedRead(realRows);
    });
    await waitFor(() => expect(set1Weight).toBeEnabled());
    expect(set1Weight.value).toBe('50');
    expect((screen.getByLabelText('Goblet Squat Set 1 reps') as HTMLInputElement).value).toBe('12');

    await user.type(set2Weight, '25,5');
    await user.type(set2Reps, '8');
    await waitFor(() =>
      expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('804/804 lbs')
    );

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

    const exported = JSON.parse(await exportFreeBackupJson(TEST_SCOPE)) as {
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

    spy.mockRestore();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe('50')
    );
    expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeEnabled();
  });

  it('ignores late log read response resolving after a unit switch', async () => {
    const user = userEvent.setup();
    const realRows = await realListPlanLogs(TEST_SCOPE, planId);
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

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        '22.68'
      )
    );

    await act(async () => {
      resolveStaleRead(realRows);
    });
    expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
      '22.68'
    );
  });

  it('patchExerciseLogSet preserves untouched sets and source units atomically', async () => {
    await localWorkspace.patchExerciseLogSet({
      scope: TEST_SCOPE,
      planId,
      weekNumber: 1,
      exerciseId,
      totalSets: 2,
      setIndex: 1,
      patch: { weight: '25,5', reps: '8', weightUnit: 'imperial' },
    });

    const logs = await listPlanExerciseLogs(TEST_SCOPE, planId);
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
    await clearWorkspace(TEST_SCOPE);
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Save Safety Plan', 'imperial'));
    planId = plan.id;
    exerciseId = plan.weeks[0].sessions[0].exercises[0].exerciseId;
    await saveExerciseLog({
      scope: TEST_SCOPE,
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

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);
    expect(screen.getByRole('button', { name: 'Retry Save' })).toBeInTheDocument();
    expect(screen.queryByText('Saved on this device only')).not.toBeInTheDocument();

    const beforeRetry = await listPlanExerciseLogs(TEST_SCOPE, planId);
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

    putSpy.mockRestore();
    await user.click(screen.getByRole('button', { name: 'Retry Save' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByText('Saved on this device only')).toBeInTheDocument()
    );

    firstView.unmount();
    storeRef = null;
    await mountPlanReady();

    expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe('50');
    expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe(
      '25,5'
    );
    expect((screen.getByLabelText('Goblet Squat Set 2 reps') as HTMLInputElement).value).toBe('81');

    const exported = JSON.parse(await exportFreeBackupJson(TEST_SCOPE)) as {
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

    await act(async () => {
      rejectFirst(new Error('Stale write failed'));
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(set2Reps.value).toBe('82');
    const saved = await listPlanExerciseLogs(TEST_SCOPE, planId);
    expect(saved[0]?.sets[1]?.reps).toBe('82');

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByRole('heading', { name: 'Stats' })).toBeInTheDocument();
  });

  it('keeps legacy pounds when a reps-only edit fails before switching units and retrying', async () => {
    const user = userEvent.setup();
    await saveExerciseLog({
      scope: TEST_SCOPE,
      planId,
      weekNumber: 1,
      exerciseId,
      sets: [{ setNumber: 1, weight: '50', reps: '12' }],
      updatedAt: new Date().toISOString(),
    });
    const view = await mountPlanReady();
    vi.spyOn(localWorkspace, 'patchExerciseLogSet').mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError')
    );
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), { target: { value: '10' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await waitFor(() => expect(storeRef?.profile?.intake?.displayUnits).toBe('metric'));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));
    await waitFor(() => expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeEnabled());
    expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toHaveValue('22.68');
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('227/227 kg');
    await user.click(screen.getByRole('button', { name: 'Retry Save' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    view.unmount();
    await localWorkspace.closeWorkspaceDb();
    const [saved] = await listPlanExerciseLogs(TEST_SCOPE, planId);
    expect(saved.sets[0]).toMatchObject({ weight: '50', reps: '10', weightUnit: 'imperial' });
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

    failWrites = false;
    await user.click(screen.getByRole('button', { name: 'Retry Save' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    const savedAfterRetry = await listPlanExerciseLogs(TEST_SCOPE, planId);
    expect(savedAfterRetry[0]?.sets[1]).toMatchObject({
      weight: '25,5',
      reps: '81',
      weightUnit: 'imperial',
    });

    failWrites = true;
    await user.type(screen.getByLabelText('Goblet Squat Set 2 reps'), '0');
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);

    await saveAndActivatePlan(TEST_SCOPE, makePlan('New Active Plan', 'metric'));
    await act(async () => {
      await storeRef!.hydrateUserPreview();
    });
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('New Active Plan'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
