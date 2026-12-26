import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockLoadTurnstileScript = vi.fn<() => Promise<boolean>>();
const mockSignInWithTurnstile = vi.fn<
  (email: string, password: string, captchaToken: string) => Promise<{ userId: string }>
>();
const mockDeleteAccountPermanently = vi.fn<
  (userId: string) => Promise<{ deleted: true } | { deleted: false; errorCode: string; message: string }>
>();
const mockOnSignedOutReset = vi.fn<(expectedUserId?: string) => Promise<void>>();
const mockNavigate = vi.fn();

const mockStoreState: {
  userId: string | null;
  userEmail: string | null;
  tierStatus: 'free' | 'active';
} = {
  userId: null,
  userEmail: null,
  tierStatus: 'free',
};

vi.mock('../../services/authService.ts', () => ({
  countPendingOutboxItems: vi.fn(async () => 0),
  deleteAccountPermanently: (userId: string) => mockDeleteAccountPermanently(userId),
  getTurnstileSiteKey: () => import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() ?? '',
  loadTurnstileScript: () => mockLoadTurnstileScript(),
  resendSignupConfirmation: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  signInWithTurnstile: (email: string, password: string, token: string) =>
    mockSignInWithTurnstile(email, password, token),
  signUpWithTurnstile: vi.fn(),
  updateAccountPassword: vi.fn(),
}));

vi.mock('../../services/supabaseClient.ts', () => ({
  getSupabaseClient: () => null,
}));

vi.mock('../../state/appStore.tsx', () => ({
  useAppStore: () => ({
    userId: mockStoreState.userId,
    userEmail: mockStoreState.userEmail,
    tierStatus: mockStoreState.tierStatus,
    mergeState: null,
    resolveMerge: vi.fn(),
    cancelMerge: vi.fn(),
    refreshProStatus: vi.fn(async () => null),
    onSignedOutReset: (expectedUserId?: string) => mockOnSignedOutReset(expectedUserId),
    navigate: mockNavigate,
  }),
}));

import { AuthScreen } from '../AuthScreens.tsx';

type TurnstileOpts = {
  sitekey: string;
  callback: (token: string) => void;
  'error-callback'?: () => void;
  'expired-callback'?: () => void;
  theme?: 'dark' | 'light';
};

describe('Issue #7: AuthScreen Turnstile configuration and error handling', () => {
  const origOnLine = navigator.onLine;
  let capturedOpts: TurnstileOpts | null = null;
  let renderedWidgets: Array<{ id: string; opts: TurnstileOpts }> = [];
  let resetSpy: ReturnType<typeof vi.fn>;
  let removeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockLoadTurnstileScript.mockReset();
    mockSignInWithTurnstile.mockReset();
    mockDeleteAccountPermanently.mockReset();
    mockOnSignedOutReset.mockReset().mockResolvedValue(undefined);
    mockNavigate.mockReset();
    mockStoreState.userId = null;
    mockStoreState.userEmail = null;
    mockStoreState.tierStatus = 'free';
    capturedOpts = null;
    renderedWidgets = [];
    resetSpy = vi.fn();
    removeSpy = vi.fn();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    window.turnstile = {
      render: (_container, opts) => {
        const id = `widget-${renderedWidgets.length + 1}`;
        capturedOpts = opts;
        renderedWidgets.push({ id, opts });
        return id;
      },
      reset: resetSpy,
      remove: removeSpy,
    };
  });

  afterEach(() => {
    delete window.turnstile;
    Object.defineProperty(navigator, 'onLine', { value: origOnLine, configurable: true });
    vi.unstubAllEnvs();
  });

  it('shows missing-configuration notice, disables submit without dummy token, and preserves guest Back navigation', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', '');
    const user = userEvent.setup();
    render(<AuthScreen mode="auth" />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Human verification is not configured/i
    );
    expect(screen.getAllByRole('button', { name: 'Sign In' })[1]).toBeDisabled();
    expect(mockLoadTurnstileScript).not.toHaveBeenCalled();
    expect(mockSignInWithTurnstile).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('handles failed load, retry, successful verification, expiration, error-callback, and submit retry', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript
      .mockRejectedValueOnce(
        new Error('Unable to load human verification. Check your connection and try again.')
      )
      .mockResolvedValueOnce(true);
    mockSignInWithTurnstile
      .mockRejectedValueOnce(new Error('Invalid login credentials.'))
      .mockResolvedValueOnce({ userId: 'u-1' });

    const user = userEvent.setup();
    render(<AuthScreen mode="auth" />);

    // Failed load shows alert + Retry Verification; submit remains disabled
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to load human verification/i);
    const submitBtn = screen.getAllByRole('button', { name: 'Sign In' })[1];
    expect(submitBtn).toBeDisabled();

    // Retry loads widget and verifies successfully
    await user.click(screen.getByRole('button', { name: 'Retry Verification' }));
    await waitFor(() => expect(capturedOpts).not.toBeNull());
    expect(submitBtn).toBeDisabled();

    act(() => capturedOpts!.callback('tok-initial'));
    expect(submitBtn).toBeEnabled();

    // Expiration clears token and disables submit until re-verified
    act(() => capturedOpts!['expired-callback']?.());
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/i);
    expect(submitBtn).toBeDisabled();

    // Verification error callback clears token and shows error
    act(() => capturedOpts!.callback('tok-before-err'));
    expect(submitBtn).toBeEnabled();
    act(() => capturedOpts!['error-callback']?.());
    expect(await screen.findByRole('alert')).toHaveTextContent(/verification failed/i);
    expect(submitBtn).toBeDisabled();

    // Failed auth submission resets Turnstile and disables submit until re-verified
    await user.type(screen.getByLabelText('Email address'), 'user@example.com');
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => capturedOpts!.callback('tok-attempt-1'));
    await user.click(submitBtn);
    await waitFor(() => expect(mockSignInWithTurnstile).toHaveBeenCalledTimes(1));
    expect(mockSignInWithTurnstile).toHaveBeenCalledWith(
      'user@example.com',
      'Password123!',
      'tok-attempt-1'
    );
    expect(resetSpy).toHaveBeenCalledWith('widget-1');
    expect(submitBtn).toBeDisabled();

    // Re-verification allows successful retry
    act(() => capturedOpts!.callback('tok-attempt-2'));
    await user.click(submitBtn);
    await waitFor(() => expect(mockSignInWithTurnstile).toHaveBeenCalledTimes(2));
    expect(mockSignInWithTurnstile).toHaveBeenLastCalledWith(
      'user@example.com',
      'Password123!',
      'tok-attempt-2'
    );
  });

  it('shows offline verification message when offline and keeps submit disabled', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    render(<AuthScreen mode="auth" />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/offline/i);
    expect(screen.getByRole('button', { name: 'Retry Verification' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Sign In' })[1]).toBeDisabled();
    expect(mockLoadTurnstileScript).not.toHaveBeenCalled();
  });

  it('ignores callbacks from retired Turnstile widgets after retry or view switch', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockSignInWithTurnstile.mockResolvedValue({ userId: 'u-1' });

    const user = userEvent.setup();
    render(<AuthScreen mode="auth" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    const widgetA = renderedWidgets[0].opts;

    // Trigger error on widget A, then click Retry Verification to mount widget B
    act(() => widgetA['error-callback']?.());
    expect(await screen.findByRole('alert')).toHaveTextContent(/verification failed/i);
    await user.click(screen.getByRole('button', { name: 'Retry Verification' }));
    await waitFor(() => expect(renderedWidgets).toHaveLength(2));
    const widgetB = renderedWidgets[1].opts;

    const submitBtn = screen.getAllByRole('button', { name: 'Sign In' })[1];
    expect(submitBtn).toBeDisabled();

    // Retired widget A callback must not enable submit
    act(() => widgetA.callback('stale-tok'));
    expect(submitBtn).toBeDisabled();

    // Current widget B callback enables submit
    act(() => widgetB.callback('fresh-tok'));
    expect(submitBtn).toBeEnabled();

    // Retired widget A expired/error callbacks must not clear widget B token or show an alert
    act(() => {
      widgetA['expired-callback']?.();
      widgetA['error-callback']?.();
    });
    expect(submitBtn).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Email address'), 'user@example.com');
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    await user.click(submitBtn);
    await waitFor(() => expect(mockSignInWithTurnstile).toHaveBeenCalledTimes(1));
    expect(mockSignInWithTurnstile).toHaveBeenCalledWith(
      'user@example.com',
      'Password123!',
      'fresh-tok'
    );
  });

  it('rejects account deletion reauth for a mismatched user ID', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockStoreState.userId = 'u-a';
    mockStoreState.userEmail = 'a@example.com';
    mockSignInWithTurnstile.mockResolvedValue({ userId: 'u-other' });

    const user = userEvent.setup();
    render(<AuthScreen mode="delete-account" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => renderedWidgets[0].opts.callback('tok-del'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /do not match the currently signed-in account/i
    );
    expect(screen.getByRole('button', { name: 'Verify Password' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Delete My Account Permanently' })
    ).not.toBeInTheDocument();
    expect(resetSpy).toHaveBeenCalled();
    expect(mockDeleteAccountPermanently).not.toHaveBeenCalled();
  });

  it('resets deletion authorization and consent when the signed-in user changes or signs out', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockStoreState.userId = 'u-a';
    mockStoreState.userEmail = 'a@example.com';
    mockSignInWithTurnstile.mockResolvedValue({ userId: 'u-a' });

    const user = userEvent.setup();
    const { rerender } = render(<AuthScreen mode="delete-account" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => renderedWidgets[0].opts.callback('tok-a'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));

    const ackCheckbox = await screen.findByRole('checkbox');
    await user.click(ackCheckbox);
    expect(screen.getByRole('button', { name: 'Delete My Account Permanently' })).toBeEnabled();

    // Switch account to u-b: must reset back to Step 1
    mockStoreState.userId = 'u-b';
    mockStoreState.userEmail = 'b@example.com';
    rerender(<AuthScreen mode="delete-account" />);

    expect(await screen.findByRole('button', { name: 'Verify Password' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Delete My Account Permanently' })
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText('Account email')).toHaveValue('b@example.com');
    expect(mockDeleteAccountPermanently).not.toHaveBeenCalled();

    // Sign out (userId -> null): Verify Password remains disabled
    mockStoreState.userId = null;
    mockStoreState.userEmail = null;
    rerender(<AuthScreen mode="delete-account" />);
    expect(screen.getByRole('button', { name: 'Verify Password' })).toBeDisabled();
  });

  it('ignores a late reauth response resolving after an account switch', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockStoreState.userId = 'u-a';
    mockStoreState.userEmail = 'a@example.com';

    let resolveReauth!: (value: { userId: string }) => void;
    mockSignInWithTurnstile.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReauth = resolve;
        })
    );

    const user = userEvent.setup();
    const { rerender } = render(<AuthScreen mode="delete-account" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => renderedWidgets[0].opts.callback('tok-a'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));
    await waitFor(() => expect(mockSignInWithTurnstile).toHaveBeenCalledTimes(1));

    // Switch account while reauth is in flight
    mockStoreState.userId = 'u-b';
    mockStoreState.userEmail = 'b@example.com';
    rerender(<AuthScreen mode="delete-account" />);

    await act(async () => {
      resolveReauth({ userId: 'u-a' });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /account changed during verification/i
    );
    expect(
      screen.queryByRole('button', { name: 'Delete My Account Permanently' })
    ).not.toBeInTheDocument();
    expect(mockDeleteAccountPermanently).not.toHaveBeenCalled();
  });

  it('completes account deletion for the same verified account', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockStoreState.userId = 'u-a';
    mockStoreState.userEmail = 'a@example.com';
    mockSignInWithTurnstile.mockResolvedValue({ userId: 'u-a' });
    mockDeleteAccountPermanently.mockResolvedValue({ deleted: true });

    const user = userEvent.setup();
    render(<AuthScreen mode="delete-account" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => renderedWidgets[0].opts.callback('tok-a'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));

    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Delete My Account Permanently' }));

    await waitFor(() => expect(mockDeleteAccountPermanently).toHaveBeenCalledWith('u-a'));
    expect(mockOnSignedOutReset).toHaveBeenCalledWith('u-a');
  });

  it('ignores late confirmed deletion response after switching to a new account', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockStoreState.userId = 'u-a';
    mockStoreState.userEmail = 'a@example.com';
    mockSignInWithTurnstile.mockResolvedValue({ userId: 'u-a' });

    let resolveDelete!: (
      value: { deleted: true } | { deleted: false; errorCode: string; message: string }
    ) => void;
    mockDeleteAccountPermanently.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        })
    );

    const user = userEvent.setup();
    const { rerender } = render(<AuthScreen mode="delete-account" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => renderedWidgets[0].opts.callback('tok-a'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Delete My Account Permanently' }));
    await waitFor(() => expect(mockDeleteAccountPermanently).toHaveBeenCalledWith('u-a'));

    // Switch session to account B while A's delete request is still in flight
    mockStoreState.userId = 'u-b';
    mockStoreState.userEmail = 'b@example.com';
    rerender(<AuthScreen mode="delete-account" />);

    await act(async () => {
      resolveDelete({ deleted: true });
    });

    expect(mockOnSignedOutReset).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Account email')).toHaveValue('b@example.com');
    expect(screen.getByRole('button', { name: 'Verify Password' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores late deletion errors and rejections after switching to a new account', async () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'real-site-key');
    mockLoadTurnstileScript.mockResolvedValue(true);
    mockStoreState.userId = 'u-a';
    mockStoreState.userEmail = 'a@example.com';
    mockSignInWithTurnstile.mockResolvedValue({ userId: 'u-a' });

    let resolveDelete!: (
      value: { deleted: true } | { deleted: false; errorCode: string; message: string }
    ) => void;
    mockDeleteAccountPermanently.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        })
    );

    const user = userEvent.setup();
    const { rerender } = render(<AuthScreen mode="delete-account" />);

    await waitFor(() => expect(renderedWidgets).toHaveLength(1));
    await user.type(screen.getByLabelText('Password'), 'Password123!');
    act(() => renderedWidgets[0].opts.callback('tok-a'));
    await user.click(screen.getByRole('button', { name: 'Verify Password' }));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Delete My Account Permanently' }));
    await waitFor(() => expect(mockDeleteAccountPermanently).toHaveBeenCalledWith('u-a'));

    mockStoreState.userId = 'u-b';
    mockStoreState.userEmail = 'b@example.com';
    rerender(<AuthScreen mode="delete-account" />);

    await act(async () => {
      resolveDelete({
        deleted: false,
        errorCode: 'delete_failed',
        message: 'Stale error from account A',
      });
    });

    expect(mockOnSignedOutReset).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Account email')).toHaveValue('b@example.com');
    expect(screen.getByRole('button', { name: 'Verify Password' })).toBeInTheDocument();
  });
});
