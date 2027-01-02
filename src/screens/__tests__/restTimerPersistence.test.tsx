import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { makeIntake, makeWorkoutPlan as makePlan } from '../../test/workoutFixtures.ts';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../../services/localWorkspace.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../../state/appStore.tsx';

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-timer-test',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: { id: 'u-timer-test', email: 'timer@example.com' },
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

describe('Issue #15: Rest timer persistence across close and reopen', () => {
  const origOnLine = navigator.onLine;
  const origVibrate = navigator.vibrate;
  let storeRef: AppStoreContextValue | null = null;
  let vibrateSpy: ReturnType<typeof vi.fn>;
  let planId = '';
  let fakeNow = Date.parse('2026-12-26T21:30:00.000Z');

  const StoreProbe: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    }, [store]);
    return null;
  };

  async function mountPlanReady(expectedPlanId = planId, path = '/plan') {
    window.history.pushState({}, '', path);
    const view = render(
      <AppStoreProvider>
        <StoreProbe />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(expectedPlanId));
    await waitFor(() =>
      expect(screen.getByLabelText('Goblet Squat Set 1 weight')).toBeEnabled()
    );
    return view;
  }

  function startRestByCompletingSet1() {
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 weight'), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByLabelText('Goblet Squat Set 1 reps'), {
      target: { value: '12' },
    });
  }

  beforeEach(async () => {
    fakeNow = Date.parse('2026-12-26T21:30:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    vibrateSpy = vi.fn(() => true);
    Object.defineProperty(navigator, 'vibrate', { value: vibrateSpy, configurable: true });
    storeRef = null;
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace('users/u-timer-test');
    await saveConfirmedIntake('users/u-timer-test', makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan('users/u-timer-test', makePlan('Persist Plan A'));
    planId = plan.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'onLine', { value: origOnLine, configurable: true });
    Object.defineProperty(navigator, 'vibrate', { value: origVibrate, configurable: true });
  });

  it('preserves the countdown when muted during a slow restore from the start page', async () => {
    const first = await mountPlanReady();
    startRestByCompletingSet1();
    const scope = 'users/u-timer-test';
    await waitFor(async () => expect((await localWorkspace.getRestTimerState(scope))?.running).toBe(true));
    const saved = await localWorkspace.getRestTimerState(scope);
    first.unmount();
    await localWorkspace.closeWorkspaceDb();
    fakeNow += 6000;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.spyOn(localWorkspace, 'getRestTimerState').mockImplementation(async () => {
      await delayed;
      return saved;
    });
    await mountPlanReady(planId, '/');
    expect(read).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Mute timer sound' }));
    await act(async () => { release(); await delayed; });
    read.mockRestore();
    expect(screen.getByText('1:24')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unmute timer sound' })).toBeInTheDocument();
    await waitFor(async () => expect(await localWorkspace.getRestTimerState(scope)).toMatchObject({
      muted: true, running: true, endsAt: saved?.endsAt,
    }));
  });

  it('restores a running countdown after full close and offline reopen, accounting for elapsed time', async () => {
    const first = await mountPlanReady();
    startRestByCompletingSet1();
    expect(screen.getByText('1:30')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();

    act(() => {
      fakeNow += 1000;
    });
    first.unmount();

    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    fakeNow += 5300;
    storeRef = null;
    await mountPlanReady();

    expect(await screen.findByText('1:24')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getByText(/Rest · Goblet Squat/i)).toBeInTheDocument();
  });

  it('preserves paused timer, +15s adjustment, and mute setting across reopen', async () => {
    const first = await mountPlanReady();
    startRestByCompletingSet1();

    act(() => {
      fakeNow += 1000;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(screen.getByText('1:29')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '+15s' }));
    expect(screen.getByText('1:44')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mute timer sound' }));
    expect(screen.getByRole('button', { name: 'Unmute timer sound' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );

    first.unmount();
    fakeNow += 30_000;
    storeRef = null;
    await mountPlanReady();

    expect(await screen.findByText('1:44')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unmute timer sound' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('shows completion when expired while closed and alerts at most once across multiple reopens', async () => {
    const first = await mountPlanReady();
    startRestByCompletingSet1();
    first.unmount();

    fakeNow += 120_000;
    storeRef = null;
    const second = await mountPlanReady();

    expect(await screen.findByText('0:00')).toBeInTheDocument();
    expect(screen.getByText(/Rest complete · Goblet Squat/i)).toBeInTheDocument();
    expect(vibrateSpy).toHaveBeenCalledTimes(1);

    second.unmount();
    storeRef = null;
    await mountPlanReady();

    expect(await screen.findByText('0:00')).toBeInTheDocument();
    expect(screen.getByText(/Rest complete · Goblet Squat/i)).toBeInTheDocument();
    expect(vibrateSpy).toHaveBeenCalledTimes(1);
  });

  it('respects manual Reset and does not restore a cleared timer on reopen', async () => {
    const first = await mountPlanReady();
    startRestByCompletingSet1();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
    first.unmount();

    fakeNow += 5000;
    storeRef = null;
    await mountPlanReady();

    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Rest complete/i)).not.toBeInTheDocument();
  });

  it('isolates timer state between plans and clears state on clearWorkspace', async () => {
    const first = await mountPlanReady();
    startRestByCompletingSet1();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();

    const { plan: planB } = await saveAndActivatePlan('users/u-timer-test', makePlan('Persist Plan B'));
    await act(async () => {
      await storeRef!.hydrateUserPreview();
    });
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(planB.id));
    expect(screen.getByText('1:00')).toBeInTheDocument();
    expect(screen.getByText(/Custom rest/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
    first.unmount();

    await clearWorkspace('users/u-timer-test');
    await saveConfirmedIntake('users/u-timer-test', makeIntake('imperial'));
    const { plan: planC } = await saveAndActivatePlan('users/u-timer-test', makePlan('Fresh Plan C'));
    storeRef = null;
    await mountPlanReady(planC.id);
    expect(screen.getByText('1:00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
  });

  it('keeps foreground timer working safely when storage fails', async () => {
    vi.spyOn(localWorkspace, 'getRestTimerState').mockRejectedValue(new Error('IDB read failed'));
    vi.spyOn(localWorkspace, 'saveRestTimerState').mockRejectedValue(new Error('IDB write failed'));

    await mountPlanReady();
    startRestByCompletingSet1();
    expect(screen.getByText('1:30')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.click(screen.getByRole('button', { name: '+15s' }));
    expect(screen.getByText('1:45')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
  });

  function installMemoryLocalStorage(opts?: { failTimerSet?: () => boolean }) {
    const data = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return data.size;
      },
      clear() {
        data.clear();
      },
      getItem(key: string) {
        return data.get(key) ?? null;
      },
      key(index: number) {
        return Array.from(data.keys())[index] ?? null;
      },
      removeItem(key: string) {
        data.delete(key);
      },
      setItem(key: string, value: string) {
        if (key.startsWith('block12:rest_timer:') && opts?.failTimerSet?.()) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        data.set(key, value);
      },
    };
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
    return {
      storage,
      restore: () => {
        if (origDesc) {
          Object.defineProperty(globalThis, 'localStorage', origDesc);
        } else {
          delete (globalThis as { localStorage?: Storage }).localStorage;
        }
      },
    };
  }

  it('prefers newer IndexedDB pause over stale localStorage running countdown after QuotaExceededError', async () => {
    let failLsWrite = false;
    const ls = installMemoryLocalStorage({ failTimerSet: () => failLsWrite });
    try {
      await clearWorkspace('users/u-timer-test');
      await saveConfirmedIntake('users/u-timer-test', makeIntake('imperial'));
      const { plan } = await saveAndActivatePlan('users/u-timer-test', makePlan('Short Rest Plan', 'imperial', 30));
      planId = plan.id;

      const first = await mountPlanReady(planId);
      startRestByCompletingSet1();
      expect(screen.getByText('0:30')).toBeInTheDocument();

      failLsWrite = true;
      act(() => {
        fakeNow += 1267;
      });
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
      expect(screen.getByText('0:29')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
      first.unmount();

      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
      fakeNow += 35_000;
      storeRef = null;
      await mountPlanReady(planId);

      expect(await screen.findByRole('button', { name: 'Resume' })).toBeInTheDocument();
      expect(screen.getByText('0:29')).toBeInTheDocument();
      expect(vibrateSpy).not.toHaveBeenCalled();
    } finally {
      ls.restore();
    }
  });

  it('prefers newer localStorage pause/+15s over stale IndexedDB running countdown when IDB write fails', async () => {
    const ls = installMemoryLocalStorage();
    try {
      const first = await mountPlanReady();
      startRestByCompletingSet1();
      expect(screen.getByText('1:30')).toBeInTheDocument();

      vi.spyOn(localWorkspace, 'saveRestTimerState').mockRejectedValue(new Error('IDB write failed'));
      act(() => {
        fakeNow += 1000;
      });
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
      fireEvent.click(screen.getByRole('button', { name: '+15s' }));
      expect(screen.getByText('1:44')).toBeInTheDocument();
      first.unmount();

      fakeNow += 30_000;
      storeRef = null;
      await mountPlanReady();

      expect(await screen.findByText('1:44')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
      expect(vibrateSpy).not.toHaveBeenCalled();
    } finally {
      ls.restore();
    }
  });

  it('honors Reset when either localStorage or IndexedDB write fails', async () => {
    let failLsWrite = false;
    const ls = installMemoryLocalStorage({ failTimerSet: () => failLsWrite });
    try {
      const first = await mountPlanReady();
      startRestByCompletingSet1();
      failLsWrite = true;
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
      expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
      first.unmount();

      fakeNow += 5000;
      storeRef = null;
      const second = await mountPlanReady();
      expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();

      failLsWrite = false;
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
      const saveSpy = vi
        .spyOn(localWorkspace, 'saveRestTimerState')
        .mockRejectedValue(new Error('IDB write failed'));
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
      second.unmount();

      saveSpy.mockRestore();
      fakeNow += 5000;
      storeRef = null;
      await mountPlanReady();
      expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    } finally {
      ls.restore();
    }
  });

  it('isolates persisted timer state between different accounts/scopes', async () => {
    const ls = installMemoryLocalStorage();
    try {
      const foreignRecord: localWorkspace.PersistedRestTimerRecord = {
        planId,
        exerciseName: 'Account A Squat',
        totalSeconds: 120,
        remainingMs: 110_000,
        endsAt: fakeNow + 110_000,
        running: true,
        paused: false,
        completed: false,
        muted: true,
        updatedAt: fakeNow + 5000,
      };
      ls.storage.setItem(
        `block12:rest_timer:users/u-a:${planId}`,
        JSON.stringify(foreignRecord)
      );
      await localWorkspace.saveRestTimerState('users/u-a', foreignRecord);

      await mountPlanReady();
      expect(screen.getByText('1:00')).toBeInTheDocument();
      expect(screen.getByText(/Custom rest/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
      expect(screen.queryByText(/Account A Squat/i)).not.toBeInTheDocument();
    } finally {
      ls.restore();
    }
  });
});
