import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { makeIntake, makeWorkoutPlan as makePlan } from '../../test/workoutFixtures.ts';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  listPlanExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  type ExerciseLogRecord,
} from '../../services/localWorkspace.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../../state/appStore.tsx';

const TEST_SCOPE = 'users/u-validation-test' as const;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-validation-test',
            user: { id: 'u-validation-test', email: 'validation@example.com' },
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

describe('Issue #13: Invalid workout entries cannot mark sets complete', () => {
  let storeRef: AppStoreContextValue | null = null;
  let planId = '';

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
    const { plan } = await saveAndActivatePlan(TEST_SCOPE, makePlan('Validation Plan', 'imperial'));
    planId = plan.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps oversized reps and weights editable without completing the set or starting rest', async () => {
    await mountPlanReady();
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), { target: { value: '50' } });
    const reps = screen.getByLabelText('Goblet Squat Set 1 reps');
    for (const value of ['9007199254740993', '9'.repeat(310)]) {
      fireEvent.change(reps, { target: { value } });
      expect(reps).toHaveValue(value);
      expect(reps).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText('0 / 4 sets')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Paste prev/i })).not.toBeInTheDocument();
    }
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '9'.repeat(308) },
    });
    fireEvent.change(reps, { target: { value: '8' } });
    expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('0 / 4 sets')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), { target: { value: '50' } });
    expect(screen.getByText('1 / 4 sets')).toBeInTheDocument();
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('400/400 lbs');
  });

  it('rejects 25abc x 8 from completion, progress, Prev fill, Stats, and rest timer until corrected to 25,5 x 8', async () => {
    const user = userEvent.setup();
    await mountPlanReady();

    const set1Weight = screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement;
    const set1Reps = screen.getByLabelText('Goblet Squat Set 1 reps') as HTMLInputElement;
    const set1Row = set1Weight.closest('[data-completed]')!;

    await user.type(set1Weight, '25abc');
    await user.type(set1Reps, '8');

    expect(set1Weight.value).toBe('25abc');
    expect(set1Weight).toHaveAttribute('aria-invalid', 'true');
    expect(set1Row).toHaveAttribute('data-completed', 'false');
    expect(screen.getByText('0 / 4 sets')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Paste prev/i })).not.toBeInTheDocument();
    expect(screen.getByText(/enter a valid weight/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('0/12')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '25,5' },
    });
    expect(screen.getByLabelText('Goblet Squat Set 1 weight')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByLabelText('Goblet Squat Set 1 weight').closest('[data-completed]')).toHaveAttribute(
      'data-completed',
      'true'
    );
    expect(screen.getByText('1 / 4 sets')).toBeInTheDocument();
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('204/204 lbs');
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getByText(/Rest · Goblet Squat/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '25.5' },
    });
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.getByText('1 / 4 sets')).toBeInTheDocument();
  });

  it('reverts completion, progress, and Stats when a completed set is edited back to invalid across reload', async () => {
    const user = userEvent.setup();
    const firstView = await mountPlanReady();

    await user.type(screen.getByLabelText('Goblet Squat Set 1 weight'), '50');
    await user.type(screen.getByLabelText('Goblet Squat Set 1 reps'), '12');
    await user.click(screen.getByRole('button', { name: /Paste prev \(50 x 12\)/i }));
    await user.type(screen.getByLabelText('Row Set 1 weight'), '40');
    await user.type(screen.getByLabelText('Row Set 1 reps'), '10');
    await user.click(screen.getByRole('button', { name: /Paste prev \(40 x 10\)/i }));

    expect(screen.getByText('4 / 4 sets')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('1/12')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    fireEvent.change(screen.getByLabelText('Row Set 2 reps'), { target: { value: '0' } });
    expect(screen.getByLabelText('Row Set 2 reps')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Row Set 2 reps').closest('[data-completed]')).toHaveAttribute(
      'data-completed',
      'false'
    );
    expect(screen.getByText('3 / 4 sets')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('0/12')).toBeInTheDocument();

    firstView.unmount();
    storeRef = null;
    await mountPlanReady();

    expect((screen.getByLabelText('Row Set 2 reps') as HTMLInputElement).value).toBe('0');
    expect(screen.getByLabelText('Row Set 2 reps')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('3 / 4 sets')).toBeInTheDocument();
    expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe('50');
  });

  it('accepts bodyweight (BW) and zero-load (0) entries as valid completions and preserves them across unit changes', async () => {
    const user = userEvent.setup();
    await mountPlanReady();

    await user.type(screen.getByLabelText('Goblet Squat Set 1 weight'), 'BW');
    await user.type(screen.getByLabelText('Goblet Squat Set 1 reps'), '12');
    await user.type(screen.getByLabelText('Goblet Squat Set 2 weight'), '0');
    await user.type(screen.getByLabelText('Goblet Squat Set 2 reps'), '15');

    expect(screen.getByLabelText('Goblet Squat Set 1 weight').closest('[data-completed]')).toHaveAttribute(
      'data-completed',
      'true'
    );
    expect(screen.getByLabelText('Goblet Squat Set 2 weight').closest('[data-completed]')).toHaveAttribute(
      'data-completed',
      'true'
    );
    expect(screen.getByText('2 / 4 sets')).toBeInTheDocument();
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('0/0 lbs');
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));

    await waitFor(() =>
      expect((screen.getByLabelText('Goblet Squat Set 1 weight') as HTMLInputElement).value).toBe(
        'BW'
      )
    );
    expect((screen.getByLabelText('Goblet Squat Set 2 weight') as HTMLInputElement).value).toBe('0');
    expect(screen.getByText('2 / 4 sets')).toBeInTheDocument();
  });

  it('preserves Issue #14 save warning and Retry Save when correcting an invalid entry to valid', async () => {
    const realPatch = localWorkspace.patchExerciseLogSet;
    let failWrites = true;
    vi.spyOn(localWorkspace, 'patchExerciseLogSet').mockImplementation((params) => {
      if (failWrites) {
        return Promise.reject(new DOMException('Write aborted', 'AbortError'));
      }
      return realPatch(params);
    });

    await mountPlanReady();

    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '25abc' },
    });
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), {
      target: { value: '8' },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't save/i);
    expect(screen.getByText('0 / 4 sets')).toBeInTheDocument();

    failWrites = false;
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '25,5' },
    });
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText('1 / 4 sets')).toBeInTheDocument();

    const saved: ExerciseLogRecord[] = await listPlanExerciseLogs(TEST_SCOPE, planId);
    expect(saved[0]?.sets[0]).toMatchObject({
      weight: '25,5',
      reps: '8',
      weightUnit: 'imperial',
    });

    await act(async () => Promise.resolve());
  });
});
