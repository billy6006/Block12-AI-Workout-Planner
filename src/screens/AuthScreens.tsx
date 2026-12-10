import React, { useEffect, useRef, useState } from 'react';
import {
  completePasswordRecovery,
  countPendingOutboxItems,
  deleteAccountPermanently,
  loadTurnstileScript,
  resendSignupOtp,
  sendRecoveryOtp,
  signInWithTurnstile,
  signUpWithTurnstile,
  verifyOtpCode,
} from '../services/authService.ts';
import { openCustomerPortal } from '../services/stripeClient.ts';
import { useAppStore } from '../state/appStore.tsx';

type AuthView =
  | 'sign_in'
  | 'sign_up'
  | 'verify_signup_otp'
  | 'forgot_password'
  | 'reset_otp';

export interface AuthScreenProps {
  mode?: 'auth' | 'delete-account';
}

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() || '';

export const AuthScreen: React.FC<AuthScreenProps> = ({ mode = 'auth' }) => {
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

  const [view, setView] = useState<AuthView>('sign_in');
  const [email, setEmail] = useState(userEmail ?? '');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [captchaToken, setCaptchaToken] = useState(SITE_KEY ? '' : 'dev-turnstile-token');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [confirmDeleteAck, setConfirmDeleteAck] = useState(false);
  const [reauthDone, setReauthDone] = useState(false);
  const [reauthMethod, setReauthMethod] = useState<'password' | 'otp'>('password');

  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);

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
  }, [view, mode, reauthMethod]);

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
          <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">
            Choose Your Workspace
          </span>
          <h1 className="text-2xl font-bold text-white">Cloud &amp; device plans found</h1>
          <p className="text-sm text-zinc-300">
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
            className="w-full rounded-xl bg-amber-500 px-4 py-3.5 text-left text-sm font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
          >
            <p>Keep Cloud Plan (Week {mergeState.cloudWeekNumber} of 12)</p>
            <p className="text-xs font-normal text-zinc-900">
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
            className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3.5 text-left text-sm font-semibold text-white hover:bg-zinc-800 disabled:opacity-60"
          >
            <p>Keep Local Plan on This Device</p>
            <p className="text-xs font-normal text-zinc-400">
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
        if (reauthMethod === 'password') {
          await signInWithTurnstile(email, password, captchaToken);
          setReauthDone(true);
          setInfoMsg('Identity verified. You can now permanently delete your account.');
        } else {
          await sendRecoveryOtp(email, captchaToken);
          setInfoMsg('6-digit verification code sent to your email.');
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Verification failed.');
        resetCaptcha();
      } finally {
        setLoading(false);
      }
    };

    const handleVerifyDeleteOtp = async (e: React.FormEvent) => {
      e.preventDefault();
      setErrorMsg(null);
      setLoading(true);
      try {
        await verifyOtpCode(email, otpCode, 'recovery');
        setReauthDone(true);
        setInfoMsg('Identity verified via 6-digit email code.');
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Invalid verification code.');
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
            className="text-sm font-medium text-zinc-400 hover:text-white"
          >
            Back to Settings
          </button>
          <span className="text-xs font-semibold text-rose-300">Account Deletion</span>
        </div>

        <header className="space-y-2">
          <h1 className="text-2xl font-bold text-white">Delete Account Permanently</h1>
          <p className="text-sm text-zinc-300">
            This immediately cancels any active Pro subscription in Stripe, ends Pro Cloud Backup &amp; One-Tap AI access, and permanently deletes your cloud profile and synced workout plans.
          </p>
        </header>

        {errorMsg && (
          <div role="alert" className="space-y-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
            <p>{errorMsg}</p>
            {errorMsg.toLowerCase().includes('stripe') && (
              <button
                type="button"
                onClick={() => void openCustomerPortal()}
                className="underline font-semibold text-amber-300"
              >
                Open Manage Subscription (Stripe Portal)
              </button>
            )}
          </div>
        )}

        {infoMsg && (
          <p className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-3 text-xs text-emerald-200">
            {infoMsg}
          </p>
        )}

        {!reauthDone ? (
          <div className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <p className="text-xs font-medium text-amber-300">
              Step 1: Verify your identity within the last 5 minutes before deleting.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setReauthMethod('password')}
                className={`rounded-lg border px-3 py-2 text-xs font-semibold ${
                  reauthMethod === 'password'
                    ? 'border-amber-500 bg-amber-500/15 text-amber-300'
                    : 'border-zinc-700 text-zinc-300'
                }`}
              >
                Password
              </button>
              <button
                type="button"
                onClick={() => setReauthMethod('otp')}
                className={`rounded-lg border px-3 py-2 text-xs font-semibold ${
                  reauthMethod === 'otp'
                    ? 'border-amber-500 bg-amber-500/15 text-amber-300'
                    : 'border-zinc-700 text-zinc-300'
                }`}
              >
                6-Digit Email Code
              </button>
            </div>

            <form onSubmit={(e) => void handleReauth(e)} className="space-y-3">
              <input
                type="email"
                required
                aria-label="Account email"
                placeholder="Email address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
              />
              {reauthMethod === 'password' && (
                <input
                  type="password"
                  required
                  aria-label="Password"
                  placeholder="Password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
                />
              )}
              {SITE_KEY && <div ref={turnstileRef} />}
              <button
                type="submit"
                disabled={loading || !captchaToken}
                className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 disabled:opacity-60"
              >
                {reauthMethod === 'password' ? 'Verify Password' : 'Send 6-Digit Code'}
              </button>
            </form>

            {reauthMethod === 'otp' && (
              <form onSubmit={(e) => void handleVerifyDeleteOtp(e)} className="space-y-2 border-t border-zinc-800 pt-3">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  aria-label="6-digit verification code"
                  placeholder="Enter 6-digit code"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
                />
                <button
                  type="submit"
                  disabled={loading || otpCode.trim().length < 6}
                  className="w-full rounded-xl border border-amber-500/40 bg-amber-500/15 px-4 py-2.5 text-sm font-semibold text-amber-300"
                >
                  Verify Code
                </button>
              </form>
            )}
          </div>
        ) : (
          <div className="space-y-4 rounded-2xl border border-rose-500/40 bg-rose-950/30 p-4">
            <label className="flex items-start gap-2.5 text-xs text-rose-100">
              <input
                type="checkbox"
                checked={confirmDeleteAck}
                onChange={(e) => setConfirmDeleteAck(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                I understand my account, cloud workout plans, and Pro access ({tierStatus}) will be permanently terminated.
              </span>
            </label>
            <button
              type="button"
              disabled={!confirmDeleteAck || loading}
              onClick={() => void handlePermanentDelete()}
              className="w-full rounded-xl bg-rose-600 px-4 py-3 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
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
      if (res.needsOtp) {
        setView('verify_signup_otp');
        setInfoMsg('Enter the 6-digit verification code sent to your email.');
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

  const handleVerifySignupOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      await verifyOtpCode(email, otpCode, 'signup');
      await refreshProStatus({ reconcile: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Invalid verification code.');
    } finally {
      setLoading(false);
    }
  };

  const handleResendSignup = async () => {
    setErrorMsg(null);
    setLoading(true);
    try {
      await resendSignupOtp(email, captchaToken);
      setInfoMsg('Sent a fresh 6-digit verification code.');
      resetCaptcha();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to resend code.');
    } finally {
      setLoading(false);
    }
  };

  const handleForgotSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      await sendRecoveryOtp(email, captchaToken);
      setView('reset_otp');
      setInfoMsg('Enter the 6-digit reset code sent to your email.');
      resetCaptcha();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to send reset code.');
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const handleResetComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      await completePasswordRecovery(email, otpCode, newPassword);
      await refreshProStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to verify recovery code.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="mx-auto max-w-md space-y-5 px-5 py-8">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate('/')}
          className="text-sm font-medium text-zinc-400 hover:text-white"
        >
          Back
        </button>
        <span className="text-xs font-medium text-amber-400">Block12 Account</span>
      </div>

      {errorMsg && (
        <p role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
          {errorMsg}
        </p>
      )}
      {infoMsg && (
        <p className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-3 text-xs text-emerald-200">
          {infoMsg}
        </p>
      )}

      {(view === 'sign_in' || view === 'sign_up') && (
        <section className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <div className="grid grid-cols-2 gap-2 rounded-xl bg-zinc-950 p-1 text-xs">
            <button
              type="button"
              onClick={() => {
                setView('sign_in');
                setErrorMsg(null);
              }}
              className={`rounded-lg py-2 font-semibold ${
                view === 'sign_in' ? 'bg-amber-500 text-zinc-950' : 'text-zinc-300'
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
              className={`rounded-lg py-2 font-semibold ${
                view === 'sign_up' ? 'bg-amber-500 text-zinc-950' : 'text-zinc-300'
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
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
            />
            <input
              type="password"
              required
              minLength={8}
              aria-label="Password"
              placeholder="Password (min 8 chars)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
            />
            {SITE_KEY && <div ref={turnstileRef} />}
            <button
              type="submit"
              disabled={loading || !captchaToken}
              className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
            >
              {loading
                ? 'Please wait...'
                : view === 'sign_in'
                  ? 'Sign In'
                  : 'Create Account & Send 6-Digit Code'}
            </button>
          </form>

          {view === 'sign_in' && (
            <button
              type="button"
              onClick={() => {
                setView('forgot_password');
                setErrorMsg(null);
              }}
              className="w-full text-center text-xs font-medium text-zinc-400 hover:text-amber-300"
            >
              Forgot password?
            </button>
          )}
        </section>
      )}

      {view === 'verify_signup_otp' && (
        <section className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <h1 className="text-xl font-bold text-white">Verify your email</h1>
          <p className="text-xs text-zinc-300">
            Enter the 6-digit verification code sent to <strong className="text-white">{email}</strong>.
          </p>
          <form onSubmit={(e) => void handleVerifySignupOtp(e)} className="space-y-3">
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              required
              aria-label="6-digit verification code"
              placeholder="123456"
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-3 text-center text-lg tracking-widest text-white"
            />
            <button
              type="submit"
              disabled={loading || otpCode.trim().length < 6}
              className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 disabled:opacity-60"
            >
              Verify Email
            </button>
          </form>

          {SITE_KEY && <div ref={turnstileRef} />}
          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => void handleResendSignup()}
              disabled={loading || !captchaToken}
              className="font-medium text-amber-400 hover:underline disabled:opacity-50"
            >
              Resend code
            </button>
            <button
              type="button"
              onClick={() => {
                setView('sign_up');
                setOtpCode('');
                setInfoMsg(null);
              }}
              className="text-zinc-400 hover:text-white"
            >
              Wrong email? Edit &amp; resend
            </button>
          </div>
        </section>
      )}

      {view === 'forgot_password' && (
        <section className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <h1 className="text-xl font-bold text-white">Reset password</h1>
          <form onSubmit={(e) => void handleForgotSend(e)} className="space-y-3">
            <input
              type="email"
              required
              aria-label="Account email"
              placeholder="Email address"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
            />
            {SITE_KEY && <div ref={turnstileRef} />}
            <button
              type="submit"
              disabled={loading || !captchaToken}
              className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 disabled:opacity-60"
            >
              Send 6-Digit Reset Code
            </button>
          </form>
        </section>
      )}

      {view === 'reset_otp' && (
        <section className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <h1 className="text-xl font-bold text-white">Enter recovery code</h1>
          <form onSubmit={(e) => void handleResetComplete(e)} className="space-y-3">
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              required
              aria-label="6-digit recovery code"
              placeholder="6-digit code"
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
            />
            <input
              type="password"
              required
              minLength={8}
              aria-label="New password"
              placeholder="New password (min 8 chars)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-white"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 disabled:opacity-60"
            >
              Update Password &amp; Sign In
            </button>
          </form>
        </section>
      )}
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
      <div className="w-full max-w-sm space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
        <h2 className="text-base font-bold text-white">Pending cloud backup</h2>
        <p className="text-xs text-zinc-300">
          You have {pendingCount} unsynced change(s) waiting to back up. Signing out deletes local cached plans from this device.
        </p>
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => void onSyncAndSignOut()}
            className="w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-zinc-950"
          >
            Sync now &amp; sign out
          </button>
          <button
            type="button"
            onClick={() => void onForceSignOut()}
            className="w-full rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-sm font-medium text-rose-200"
          >
            Sign out anyway
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-2.5 text-sm text-zinc-300"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};
