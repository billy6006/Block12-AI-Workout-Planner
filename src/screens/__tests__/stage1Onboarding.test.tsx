import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { clearWorkspace } from '../../services/localWorkspace.ts';
import { AppStoreProvider } from '../../state/appStore.tsx';

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-free-onboarding',
            user: { id: 'u-free-onboarding', email: 'free@example.com' },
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

function validReplyJson(): string {
  const sessions = [1, 2, 3, 4].map((dayNumber) => ({
    dayNumber,
    focusLabel: `Day ${dayNumber} Lift`,
    exercises: [
      {
        name: 'Dumbbell Goblet Squat',
        sets: 4,
        repRange: '8-12',
        restSeconds: 90,
        progressionNote: 'Add weight once all 4 sets reach 12 reps.',
      },
      {
        name: 'Dumbbell Bench Press',
        sets: 4,
        repRange: '8-12',
        restSeconds: 90,
        progressionNote: 'Increase dumbbell load when reps hit 12.',
      },
      {
        name: 'Chest-Supported Row',
        sets: 3,
        repRange: '10-12',
        restSeconds: 60,
        progressionNote: 'Control the eccentric for 2 full seconds.',
      },
      {
        name: 'Romanian Deadlift',
        sets: 3,
        repRange: '8-10',
        restSeconds: 90,
        progressionNote: 'Add 5 lbs per hand cleanly after all sets.',
      },
    ],
  }));

  return JSON.stringify({
    programName: 'JSDOM Hypertrophy 4',
    phases: [
      { startWeek: 1, endWeek: 2, phaseName: 'Volume', sessions },
      { startWeek: 3, endWeek: 4, phaseName: 'Strength', sessions },
    ],
  });
}

describe('Stage 1 Free account onboarding integration flow', () => {
  beforeEach(async () => {
    window.history.pushState({}, '', '/');
    await clearWorkspace('users/u-free-onboarding');
  });

  it('completes 9-step intake, Free copy-paste recovery, plan activation, and clear data', async () => {
    const user = userEvent.setup();
    render(
      <AppStoreProvider>
        <App />
      </AppStoreProvider>
    );

    await screen.findByText('Biological sex');

    for (let s = 1; s < 9; s++) {
      await user.click(screen.getByRole('button', { name: 'Continue' }));
    }
    await user.click(screen.getByRole('button', { name: 'Finish Setup' }));

    const textarea = await screen.findByLabelText('AI Workout Text');
    await user.type(textarea, 'Unrelated chat text');
    await user.click(screen.getByRole('button', { name: 'Import Text' }));
    expect(await screen.findByRole('button', { name: 'Copy Fix Prompt' })).toBeInTheDocument();

    await user.clear(textarea);
    await user.click(textarea);
    await user.paste(validReplyJson());
    await user.click(screen.getByRole('button', { name: 'Import Text' }));

    expect(await screen.findByText('JSDOM Hypertrophy 4')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Activate Plan' }));

    expect(await screen.findByLabelText('Program week')).toHaveValue('1');
    expect(screen.getByLabelText('Workout day')).toHaveValue('1');
    expect(screen.getByText('Saved on this device only')).toBeInTheDocument();
    expect(screen.queryByText(/Day 2 ·/)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Open calendar' }));
    const calendarDialog = await screen.findByRole('dialog', { name: 'Workout schedule calendar' });
    expect(calendarDialog).toHaveTextContent(/workouts completed/i);
    await user.click(screen.getByRole('button', { name: 'Close calendar' }));
    expect(screen.queryByRole('dialog', { name: 'Workout schedule calendar' })).toBeNull();

    const weightInput1 = await screen.findByLabelText('Dumbbell Goblet Squat Set 1 weight');
    const repsInput1 = await screen.findByLabelText('Dumbbell Goblet Squat Set 1 reps');
    await user.type(weightInput1, '50{Enter}');
    expect(document.activeElement).toBe(repsInput1);
    await user.type(repsInput1, '12{Enter}');

    const weightInput2 = await screen.findByLabelText('Dumbbell Goblet Squat Set 2 weight');
    expect(document.activeElement).toBe(weightInput2);

    const pastePrevBtn = await screen.findByRole('button', { name: /Paste prev \(50 x 12\)/i });
    await user.click(pastePrevBtn);
    expect(weightInput2).toHaveValue('50');
    expect(await screen.findByLabelText('Dumbbell Goblet Squat Set 2 reps')).toHaveValue('12');
    expect(await screen.findByRole('region', { name: 'Rest timer' })).toHaveTextContent('1:30');
    expect(screen.getByLabelText('Total weight lifted')).toHaveTextContent('1.2k/1.2k lbs');

    await user.selectOptions(screen.getByLabelText('Workout day'), '2');
    expect(await screen.findByText(/Day 2 ·/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Stats' }));
    expect(await screen.findByText('More Stats Coming Soon')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Kilograms (kg)' }));
    await user.click(screen.getByRole('button', { name: 'My Plan' }));
    expect(await screen.findByLabelText('Dumbbell Goblet Squat Set 1 weight')).toHaveAttribute(
      'placeholder',
      'Weight (kg)'
    );
    expect(await screen.findByText(/Add 2\.5 kg per hand/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Clear local data' }));
    await user.click(screen.getByRole('button', { name: 'Delete local data' }));

    await waitFor(() => {
      expect(screen.getByText('Biological sex')).toBeInTheDocument();
    });
  });
});
