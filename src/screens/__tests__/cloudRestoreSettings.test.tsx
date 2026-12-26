import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RestoreFromCloudResult } from '../../state/appStore.tsx';
import { PlanOverviewAndSettingsScreen } from '../PlanOverviewAndSettingsScreen.tsx';

const mockRestoreFromCloud = vi.fn<
  (options?: { confirmationToken?: string }) => Promise<RestoreFromCloudResult>
>();
const mockCancelPendingRestore = vi.fn();

const mockStore = {
  activeScope: 'users/u-restore-ui' as const,
  tierStatus: 'pro_active' as const,
  syncBadgeState: 'backed_up' as const,
  userId: 'u-restore-ui',
  userEmail: 'test@example.com',
  quotaStatus: {
    status: 'active' as const,
    remaining_plans: 3,
    reserved_plans: 0,
    period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    cancel_at_period_end: false,
    has_active_cloud_data: true,
    active_plan_activated_at: new Date().toISOString(),
  },
  lastRequestId: null,
  profile: null,
  activePlan: null,
  archivedPlans: [],
  updateDisplayUnits: vi.fn(async () => undefined),
  updateProgramStartDate: vi.fn(async () => undefined),
  updateLastSelectedSession: vi.fn(async () => undefined),
  removeArchivedPlan: vi.fn(async () => undefined),
  resetLocalWorkspace: vi.fn(async () => undefined),
  syncNow: vi.fn(async () => ({ state: 'backed_up' as const })),
  restoreFromCloud: mockRestoreFromCloud,
  cancelPendingRestore: mockCancelPendingRestore,
  handleSignOut: vi.fn(async () => ({ signedOut: true })),
  navigate: vi.fn(),
};

vi.mock('../../state/appStore.tsx', () => ({
  useAppStore: () => mockStore,
}));

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  getSupabaseClient: () => null,
}));

describe('HC-02A: PlanOverviewAndSettingsScreen cloud restore confirmation & error messages', () => {
  beforeEach(() => {
    mockRestoreFromCloud.mockReset();
    mockCancelPendingRestore.mockReset();
  });

  it('requires single-use confirmation token and never shows success when blocked or canceled', async () => {
    const user = userEvent.setup();
    mockRestoreFromCloud.mockResolvedValueOnce({
      status: 'needs_confirmation',
      reason: 'empty_cloud_snapshot',
      message: 'Your cloud backup is empty. Confirm to replace your local plans and settings.',
      confirmationToken: 'tok-1',
    });

    render(<PlanOverviewAndSettingsScreen initialTab="settings" />);
    await user.click(screen.getByRole('button', { name: 'Restore from Cloud' }));

    expect(
      await screen.findByText(/Your cloud backup is empty\. Confirm to replace/i)
    ).toBeInTheDocument();
    expect(screen.queryByText('Restored latest plans from cloud backup.')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Keep Local Data' }));
    expect(mockCancelPendingRestore).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText('Restore canceled. Local data was preserved.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Restored latest plans from cloud backup.')).toBeNull();

    mockRestoreFromCloud
      .mockResolvedValueOnce({
        status: 'needs_confirmation',
        reason: 'pending_local_changes',
        message: 'You have unsaved local changes.',
        confirmationToken: 'tok-2',
      })
      .mockResolvedValueOnce({ status: 'restored' });

    await user.click(screen.getByRole('button', { name: 'Restore from Cloud' }));
    expect(await screen.findByText('You have unsaved local changes.')).toBeInTheDocument();
    expect(screen.queryByText('Restored latest plans from cloud backup.')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Overwrite Local Data' }));
    await waitFor(() => {
      expect(mockRestoreFromCloud).toHaveBeenLastCalledWith({
        confirmationToken: 'tok-2',
      });
    });
    expect(
      await screen.findByText('Restored latest plans from cloud backup.')
    ).toBeInTheDocument();
  });

  it('shows failure or concurrent-edit messages and never displays a success message', async () => {
    const user = userEvent.setup();
    mockRestoreFromCloud
      .mockResolvedValueOnce({
        status: 'blocked',
        reason: 'concurrent_local_edit',
        message: 'Your local data changed while checking the cloud backup.',
      })
      .mockResolvedValueOnce({
        status: 'failed',
        message: 'Your cloud backup could not be verified. Your local data was kept.',
      });

    render(<PlanOverviewAndSettingsScreen initialTab="settings" />);
    await user.click(screen.getByRole('button', { name: 'Restore from Cloud' }));
    expect(
      await screen.findByText('Your local data changed while checking the cloud backup.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Restored latest plans from cloud backup.')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Restore from Cloud' }));
    expect(
      await screen.findByText('Your cloud backup could not be verified. Your local data was kept.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Restored latest plans from cloud backup.')).toBeNull();
  });
});
