import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { makeIntake, makeWorkoutPlan } from '../../test/workoutFixtures.ts';
import {
  clearWorkspace,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../../services/localWorkspace.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../../state/appStore.tsx';

const TEST_SCOPE = 'users/u-calendar-test' as const;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-calendar-test',
            user: { id: 'u-calendar-test', email: 'calendar@example.com' },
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

describe('B12-01: calendar and Stats consistency on out-of-order completion', () => {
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
    render(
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
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00'));
    storeRef = null;
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace(TEST_SCOPE);
    await saveConfirmedIntake(TEST_SCOPE, makeIntake('imperial'));
    const { plan } = await saveAndActivatePlan(
      TEST_SCOPE,
      makeWorkoutPlan('Out Of Order Plan', 'imperial')
    );
    planId = plan.id;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('moves unfinished workouts to today when the calendar reopens after New Year without remounting', async () => {
    await mountPlanReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open calendar' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Next: Day 1 today');
    fireEvent.click(screen.getByRole('button', { name: 'Close calendar' }));

    vi.setSystemTime(new Date('2027-01-01T00:01:00'));
    fireEvent.click(screen.getByRole('button', { name: 'Open calendar' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Next: Day 1 today');
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/Day 1.*Planned/);
    expect(dialog).toHaveTextContent('0 / 12 workouts completed');
  });

  it('reports failed diagnostics copies without claiming success', async () => {
    await mountPlanReady();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      fireEvent.click(screen.getByRole('button', { name: 'Copy Diagnostics' }));
      expect(await screen.findByText(/could not copy diagnostics/i)).toBeInTheDocument();
      expect(screen.queryByText(/copied non-pii/i)).toBeNull();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      fireEvent.click(screen.getByRole('button', { name: 'Copy Diagnostics' }));
      expect(await screen.findByText(/copied non-pii/i)).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('keeps keyboard navigation inside the calendar and returns focus on Escape', async () => {
    const user = userEvent.setup();
    await mountPlanReady();
    const opener = screen.getByRole('button', { name: 'Open calendar' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Close calendar' })).toHaveFocus();
    const buttons = within(dialog).getAllByRole('button');
    buttons[0].focus();
    await user.tab({ shift: true });
    expect(buttons[buttons.length - 1]).toHaveFocus();
    await user.tab();
    expect(buttons[0]).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('rolls the default date forward at local midnight and preserves a manually picked date', async () => {
    await mountPlanReady();
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-31T23:59:59'));
    fireEvent.click(screen.getByRole('button', { name: 'Open calendar' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: '2026-12-31' })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(within(dialog).getByRole('button', { name: '2027-01-01' })).toBeInTheDocument();
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/Day 1.*Planned/);
    fireEvent.click(within(dialog).getByRole('button', { name: '2027-01-04' }));
    vi.setSystemTime(new Date('2027-01-02T12:00:00'));
    fireEvent(window, new Event('pageshow'));
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/Day 2.*Planned/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close calendar' }));
  });

  it('refreshes the open calendar after the phone wakes on a new day', async () => {
    await mountPlanReady();
    fireEvent.click(screen.getByRole('button', { name: 'Open calendar' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/Day 1.*Planned/);
    vi.setSystemTime(new Date('2026-12-11T08:00:00'));
    fireEvent(document, new Event('visibilitychange'));
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/Day 1.*Planned/);
    fireEvent.click(within(dialog).getByRole('button', { name: '2026-12-10' }));
    expect(within(dialog).queryByRole('listitem')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '2026-12-11' }));
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/Day 1.*Planned/);
    expect(dialog).toHaveTextContent('Next: Day 1 today');
  });

  it('keeps Day 1 as nextUp in the calendar and matches Stats after completing Day 2 first and reopening it', async () => {
    const user = userEvent.setup();
    await mountPlanReady();

    await user.selectOptions(screen.getByLabelText('Workout day'), '2');
    await user.type(screen.getByLabelText('Goblet Squat Set 1 weight'), '50');
    await user.type(screen.getByLabelText('Goblet Squat Set 1 reps'), '10');
    await user.click(screen.getByRole('button', { name: /Paste prev \(50 x 10\)/i }));
    await user.type(screen.getByLabelText('Row Set 1 weight'), '40');
    await user.type(screen.getByLabelText('Row Set 1 reps'), '10');
    await user.click(screen.getByRole('button', { name: /Paste prev \(40 x 10\)/i }));

    expect(screen.getByText('4 / 4 sets')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open calendar' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('1 / 12 workouts completed');
    expect(dialog).toHaveTextContent('Next: Day 1 today');
    const todayItems = within(dialog).getAllByRole('listitem');
    expect(todayItems).toHaveLength(2);
    expect(todayItems.find((item) => item.textContent?.includes('Day 1'))).toHaveTextContent('Planned');
    expect(todayItems.find((item) => item.textContent?.includes('Day 2'))).toHaveTextContent('Completed');

    await user.click(screen.getByRole('button', { name: 'Close calendar' }));
    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('1/12')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'My Plan' }));
    fireEvent.change(screen.getByLabelText('Row Set 2 reps'), { target: { value: '' } });
    expect(screen.getByText('3 / 4 sets')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(screen.getByText('0/12')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'My Plan' }));
    await user.click(screen.getByRole('button', { name: 'Open calendar' }));
    const reopenedDialog = screen.getByRole('dialog');
    expect(reopenedDialog).toHaveTextContent('0 / 12 workouts completed');
    expect(reopenedDialog).toHaveTextContent('Next: Day 1 today');
    await user.click(within(reopenedDialog).getByRole('button', { name: '2026-12-12' }));
    expect(within(reopenedDialog).getByRole('listitem')).toHaveTextContent(/Day 2.*Planned/);
  });
});
