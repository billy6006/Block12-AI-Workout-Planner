import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthScreen } from '../AuthScreens.tsx';

const mockResolveMerge = vi.fn();
const mockCancelMerge = vi.fn();

const mockStore = {
  userId: 'u-merge-ui',
  userEmail: 'merge@example.com',
  tierStatus: 'pro_active' as const,
  mergeState: { cloudWeekNumber: 1, source: 'local_account' as const },
  resolveMerge: mockResolveMerge,
  cancelMerge: mockCancelMerge,
  refreshProStatus: vi.fn(async () => null),
  onSignedOutReset: vi.fn(async () => undefined),
  navigate: vi.fn(),
};

vi.mock('../../state/appStore.tsx', () => ({
  useAppStore: () => mockStore,
}));

vi.mock('../../services/supabaseClient.ts', () => ({
  getSupabaseClient: () => null,
}));

describe('HC-02B: AuthScreen local-account merge errors and cancel', () => {
  beforeEach(() => {
    mockResolveMerge.mockReset();
    mockCancelMerge.mockReset();
  });

  it('shows merge error in alert and allows canceling to keep both workspaces separate', async () => {
    const user = userEvent.setup();
    mockResolveMerge.mockRejectedValueOnce(
      new Error('Merging would exceed the 20-plan limit. Delete an archived plan first; both workspaces were kept.')
    );

    render(<AuthScreen mode="auth" />);
    expect(screen.getByText('Account & device plans found')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Keep Existing Account Plan/i }));
    expect(
      await screen.findByRole('alert')
    ).toHaveTextContent(/20-plan limit/i);

    await user.click(screen.getByRole('button', { name: 'Cancel (Keep Separate)' }));
    expect(mockCancelMerge).toHaveBeenCalledTimes(1);
  });
});
