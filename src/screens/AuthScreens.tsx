import React, { useEffect, useRef, useState } from 'react';
import {
  countPendingOutboxItems,
  deleteAccountPermanently,
  loadTurnstileScript,
  resendSignupConfirmation,
  sendPasswordResetEmail,
  signInWithTurnstile,
  signUpWithTurnstile,
  updateAccountPassword,
} from '../services/authService.ts';
import { openCustomerPortal } from '../services/stripeClient.ts';
import { getSupabaseClient } from '../services/supabaseClient.ts';
import { useAppStore } from '../state/appStore.tsx';

type AuthView =
  | 'sign_in'
  | 'sign_up'
  | 'check_email'
  | 'forgot_password'
  | 'set_new_password';

export interface AuthScreenProps {
  mode?: 'auth' | 'delete-account';
  embedded?: boolean;
}

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() || '';

export const AuthScreen: React.FC<AuthScreenProps> = ({
  mode = 'auth',
  embedded = false,
}) => {
  const {
    userId,
    userEmail,
    tierStatus,
    mergeState,
    resolveMerge,
    refreshProStatus,
    onSignedOutReset,
    navigate,
  } = useAppStore();

  const [view, setView] = useState<AuthView>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('type') === 'recovery') return 'set_new_password';
    }
    return 'sign_in';
  });
  const [email, setEmail] = useState(userEmail ?? '');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [captchaToken, setCaptchaToken] = useState(SITE_KEY ? '' : 'dev-turnstile-token');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [confirmDeleteAck, setConfirmDeleteAck] = useState(false);
  const [reauthDone, setReauthDone] = useState(false);

  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const client = getSupabaseClient();
    if (!client) return;
    const { data: sub } = client.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') {
        setView('set_new_password');
      } else if (event === 'SIGNED_IN') {
        const params =
          typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
        if (params?.get('type') !== 'recovery') {
          void refreshProStatus();
        }
      }
    });
    return () => {
      sub.subscription.unsubscribe();
    };
  }, [refreshProStatus]);

  useEffect(() => {
    if (!SITE_KEY) return;
    let mounted = true;
    const setup = async () => {
      try {
        const ready = await loadTurnstileScript();
        if (!mounted || !ready || !turnstileRef.current || !window.turnstile) return;
        widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
          sitekey: SITE_KEY,
          theme: 'dark',
          callback: (token) => setCaptchaToken(token),
          'expired-callback': () => setCaptchaToken(''),
          'error-callback': () =>
            setErrorMsg('Human verification failed to load. Please refresh or check your connection.'),
        });
      } catch (err) {
        if (mounted) {
          setErrorMsg(err instanceof Error ? err.message : 'Unable to load Turnstile verification.');
        }
      }
    };
    void setup();
    return () => {
      mounted = false;
      if (widgetIdRef.current && window.turnstile?.remove) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = undefined;
      }
    };
  }, [view, mode, reauthDone]);

  const resetCaptcha = () => {
    if (SITE_KEY && widgetIdRef.current && window.turnstile) {
      window.turnstile.reset(widgetIdRef.current);
      setCaptchaToken('');
    }
  };

  if (mergeState && userId) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-5 px-5 py-8">
        <div className="space-y-2">
          <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">
            Choose Your Workspace
          </span>
          <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
            Cloud &amp; device plans found
          </h1>
          <p className="text-sm text-[#a8a59e]">
            This account already has an active cloud plan, and this device also has local plans. Choose which active plan to use:
          </p>
        </div>

        <div className="space-y-3">
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              void resolveMerge('keep_cloud').finally(() => setLoading(false));
            }}
            className="w-full rounded-[10px] bg-[#f59e0b] px-4 py-3 text-left text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24] disabled:opacity-60"
          >
            <p>Keep Cloud Plan (Week {mergeState.cloudWeekNumber})</p>
            <p className="text-xs font-normal text-[#10100f]/80">
              Your local plan will still be saved in Archived Plans.
            </p>
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              void resolveMerge('keep_local').finally(() => setLoading(false));
            }}
            className="raised-control w-full rounded-[10px] px-4 py-3 text-left text-sm font-semibold text-[#f0efe9] hover:border-white/20 disabled:opacity-60"
          >
            <p>Keep Local Plan on This Device</p>
            <p className="text-xs font-normal text-[#a8a59e]">
              Activates this device&apos;s plan and archives your older cloud plan.
            </p>
          </button>
        </div>
      </main>
    );
  }

  if (mode === 'delete-account') {
    const handleReauth = async (e: React.FormEvent) => {
      e.preventDefault();
      setErrorMsg(null);
      setLoading(true);
      try {
        await signInWithTurnstile(email, password, captchaToken);
        setReauthDone(true);
        setInfoMsg('Password verified. You can now permanently delete your account.');
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Password verification failed.');
        resetCaptcha();
      } finally {
        setLoading(false);
      }
    };

    const handlePermanentDelete = async () => {
      if (!userId) {
        setErrorMsg('Please sign in first to delete your account.');
        return;
      }
      setErrorMsg(null);
      setLoading(true);
      try {
        const res = await deleteAccountPermanently(userId);
        if (!res.deleted) {
          setErrorMsg(res.message);
          return;
        }
        await onSignedOutReset();
      } finally {
        setLoading(false);
      }
    };

    return (
      <main className="mx-auto max-w-md space-y-5 px-5 py-8">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => navigate('/settings')}
            className="text-sm font-medium text-[#a8a59e] hover:text-[#f0efe9]"
          >
            Back to Settings
          </button>
          <span className="font-mono-tabular text-xs font-medium text-[#fb7185]">Account Deletion</span>
        </div>

        <header className="space-y-2">
          <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
            Delete Account Permanently
          </h1>
          <p className="text-sm text-[#a8a59e]">
            This immediately cancels any active Pro subscription in Stripe, ends Pro Cloud Backup &amp; One-Tap AI access, and permanently deletes your cloud profile and synced workout plans.
          </p>
        </header>

        {errorMsg && (
          <div role="alert" className="space-y-2 rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3 text-xs text-[#fb7185]">
            <p>{errorMsg}</p>
            {errorMsg.toLowerCase().includes('stripe') && (
              <button
                type="button"
                onClick={() => void openCustomerPortal()}
                className="font-semibold text-[#fbbf24] underline"
              >
                Open Manage Subscription (Stripe Portal)
              </button>
            )}
          </div>
        )}

        {infoMsg && (
          <p className="rounded-[10px] border border-[#34d399]/35 bg-[#10b981]/[0.14] p-3 text-xs text-[#34d399]">
            {infoMsg}
          </p>
        )}

        {!reauthDone ? (
          <div className="surface-card space-y-4 rounded-[14px] p-4">
            <p className="text-xs font-medium text-[#fbbf24]">
              Step 1: Confirm your password before deleting your account.
            </p>
            <form onSubmit={(e) => void handleReauth(e)} className="space-y-3">
              <input
                type="email"
                required
                aria-label="Account email"
                placeholder="Email address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
              />
              <input
                type="password"
                required
                aria-label="Password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
              />
              {SITE_KEY && (
                <div className="flex justify-center">
                  <div ref={turnstileRef} />
                </div>
              )}
              <button
                type="submit"
                disabled={loading || !captchaToken}
                className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24] disabled:opacity-60"
              >
                {loading ? 'Verifying...' : 'Verify Password'}
              </button>
            </form>
          </div>
        ) : (
          <div className="space-y-4 rounded-[14px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-4">
            <label className="flex items-start gap-2 text-xs text-[#f0efe9]">
              <input
                type="checkbox"
                checked={confirmDeleteAck}
                onChange={(e) => setConfirmDeleteAck(e.target.checked)}
                className="mt-1"
              />
              <span>
                I understand my account, cloud workout plans, and Pro access ({tierStatus}) will be permanently terminated.
              </span>
            </label>
            <button
              type="button"
              disabled={!confirmDeleteAck || loading}
              onClick={() => void handlePermanentDelete()}
              className="h-11 w-full rounded-[10px] bg-[#fb7185] px-4 text-sm font-semibold text-[#10100f] disabled:opacity-50"
            >
              {loading ? 'Deleting Account...' : 'Delete My Account Permanently'}
            </button>
          </div>
        )}
      </main>
    );
  }

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      await signInWithTurnstile(email, password, captchaToken);
      await refreshProStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to sign in.');
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      const res = await signUpWithTurnstile(email, password, captchaToken);
      if (res.needsConfirmation) {
        setView('check_email');
        setInfoMsg('Check your email and click the confirmation link to activate your account.');
        resetCaptcha();
      } else {
        await refreshProStatus();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create account.');
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const handleResendConfirmation = async () => {
    setErrorMsg(null);
    setLoading(true);
    try {
      await resendSignupConfirmation(email, captchaToken);
      setInfoMsg('Sent a fresh confirmation link to your email.');
      resetCaptcha();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to resend confirmation email.');
    } finally {
      setLoading(false);
    }
  };

  const handleForgotSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      await sendPasswordResetEmail(email, captchaToken);
      setInfoMsg('Check your email for the password reset link.');
      resetCaptcha();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to send reset email.');
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      await updateAccountPassword(newPassword);
      setInfoMsg('Password updated.');
      await refreshProStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setLoading(false);
    }
  };

  const authBody = (
    <>
      {errorMsg && (
        <p role="alert" className="rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3 text-xs text-[#fb7185]">
          {errorMsg}
        </p>
      )}
      {infoMsg && (
        <p className="rounded-[10px] border border-[#34d399]/35 bg-[#10b981]/[0.14] p-3 text-xs text-[#34d399]">
          {infoMsg}
        </p>
      )}

      {(view === 'sign_in' || view === 'sign_up') && (
        <section className="surface-card space-y-4 rounded-[14px] p-5">
          <div className="grid grid-cols-2 gap-1 rounded-[10px] border border-white/[0.08] bg-[#121110] p-1 text-xs">
            <button
              type="button"
              onClick={() => {
                setView('sign_in');
                setErrorMsg(null);
              }}
              className={`rounded-[7px] py-2 font-medium transition-colors duration-150 ${
                view === 'sign_in' ? 'raised-control text-[#f0efe9]' : 'text-[#a8a59e]'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setView('sign_up');
                setErrorMsg(null);
              }}
              className={`rounded-[7px] py-2 font-medium transition-colors duration-150 ${
                view === 'sign_up' ? 'raised-control text-[#f0efe9]' : 'text-[#a8a59e]'
              }`}
            >
              Create Account
            </button>
          </div>

          <form
            onSubmit={(e) => void (view === 'sign_in' ? handleSignIn(e) : handleSignUp(e))}
            className="space-y-3"
          >
            <input
              type="email"
              required
              aria-label="Email address"
              placeholder="Email address"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
            />
            <input
              type="password"
              required
              minLength={8}
              aria-label="Password"
              placeholder="Password (min 8 chars)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
            />
            {SITE_KEY && (
              <div className="flex justify-center">
                <div ref={turnstileRef} />
              </div>
            )}
            <button
              type="submit"
              disabled={loading || !captchaToken}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24] disabled:opacity-60"
            >
              {loading
                ? 'Please wait...'
                : view === 'sign_in'
                  ? 'Sign In'
                  : 'Create Account'}
            </button>
          </form>

          {view === 'sign_in' && (
            <button
              type="button"
              onClick={() => {
                setView('forgot_password');
                setErrorMsg(null);
              }}
              className="w-full text-center text-xs font-medium text-[#a8a59e] hover:text-[#fbbf24]"
            >
              Forgot password?
            </button>
          )}
        </section>
      )}

      {view === 'check_email' && (
        <section className="surface-card space-y-4 rounded-[14px] p-5">
          <h1 className="text-xl font-medium text-[#f0efe9]">Confirm your email</h1>
          <p className="text-xs leading-relaxed text-[#a8a59e]">
            We sent a confirmation link to <strong className="text-[#f0efe9]">{email}</strong>. Click the link in your inbox (or spam folder), then tap Sign In below.
          </p>

          <button
            type="button"
            onClick={() => {
              setView('sign_in');
              setErrorMsg(null);
              setInfoMsg(null);
            }}
            className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
          >
            I Confirmed — Go to Sign In
          </button>

          {SITE_KEY && (
            <div className="flex justify-center">
              <div ref={turnstileRef} />
            </div>
          )}
          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => void handleResendConfirmation()}
              disabled={loading || !captchaToken}
              className="font-medium text-[#fbbf24] hover:underline disabled:opacity-50"
            >
              Resend email
            </button>
            <button
              type="button"
              onClick={() => {
                setView('sign_up');
                setInfoMsg(null);
              }}
              className="text-[#a8a59e] hover:text-[#f0efe9]"
            >
              Wrong email? Edit &amp; resend
            </button>
          </div>
        </section>
      )}

      {view === 'forgot_password' && (
        <section className="surface-card space-y-4 rounded-[14px] p-5">
          <h1 className="text-xl font-medium text-[#f0efe9]">Reset password</h1>
          <form onSubmit={(e) => void handleForgotSend(e)} className="space-y-3">
            <input
              type="email"
              required
              aria-label="Account email"
              placeholder="Email address"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
            />
            {SITE_KEY && (
              <div className="flex justify-center">
                <div ref={turnstileRef} />
              </div>
            )}
            <button
              type="submit"
              disabled={loading || !captchaToken}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24] disabled:opacity-60"
            >
              Send Password Reset Link
            </button>
          </form>
          <button
            type="button"
            onClick={() => {
              setView('sign_in');
              setErrorMsg(null);
            }}
            className="w-full text-center text-xs text-[#a8a59e] hover:text-[#f0efe9]"
          >
            Back to Sign In
          </button>
        </section>
      )}

      {view === 'set_new_password' && (
        <section className="surface-card space-y-4 rounded-[14px] p-5">
          <h1 className="text-xl font-medium text-[#f0efe9]">Set a new password</h1>
          <form onSubmit={(e) => void handleUpdatePassword(e)} className="space-y-3">
            <input
              type="password"
              required
              minLength={8}
              aria-label="New password"
              placeholder="New password (min 8 chars)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
            />
            <button
              type="submit"
              disabled={loading}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24] disabled:opacity-60"
            >
              {loading ? 'Updating...' : 'Save New Password'}
            </button>
          </form>
        </section>
      )}
    </>
  );

  if (embedded) {
    return <div className="space-y-4">{authBody}</div>;
  }

  return (
    <main className="mx-auto max-w-md space-y-5 px-5 py-8">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate('/')}
          className="text-sm font-medium text-[#a8a59e] hover:text-[#f0efe9]"
        >
          Back
        </button>
        <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">Block12 Account</span>
      </div>

      {authBody}
    </main>
  );
};

export interface SignOutGuardModalProps {
  userId: string;
  onClose: () => void;
  onSyncAndSignOut: () => Promise<void>;
  onForceSignOut: () => Promise<void>;
}

export const SignOutGuardModal: React.FC<SignOutGuardModalProps> = ({
  userId,
  onClose,
  onSyncAndSignOut,
  onForceSignOut,
}) => {
  const [pendingCount, setPendingCount] = useState<number>(1);
  useEffect(() => {
    void countPendingOutboxItems(userId).then(setPendingCount);
  }, [userId]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Unsynced changes before sign out"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="surface-card w-full max-w-sm space-y-4 rounded-[14px] p-5">
        <h2 className="text-base font-semibold text-[#f0efe9]">Pending cloud backup</h2>
        <p className="text-xs text-[#a8a59e]">
          You have {pendingCount} unsynced change(s) waiting to back up. Signing out deletes local cached plans from this device.
        </p>
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => void onSyncAndSignOut()}
            className="h-10 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
          >
            Sync now &amp; sign out
          </button>
          <button
            type="button"
            onClick={() => void onForceSignOut()}
            className="h-10 w-full rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] px-4 text-sm font-medium text-[#fb7185]"
          >
            Sign out anyway
          </button>
          <button
            type="button"
            onClick={onClose}
            className="raised-control h-10 w-full rounded-[10px] px-4 text-sm text-[#a8a59e]"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};
