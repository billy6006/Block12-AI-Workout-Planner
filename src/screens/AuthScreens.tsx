import React, { useEffect, useRef, useState } from 'react';
import {
  countPendingOutboxItems,
  deleteAccountPermanently,
  getTurnstileSiteKey,
  loadTurnstileScript,
  resendSignupConfirmation,
  sendPasswordResetEmail,
  signInWithTurnstile,
  signUpWithTurnstile,
  updateAccountPassword,
  verifyAccountCode,
} from '../services/authService.ts';
import { openCustomerPortal } from '../services/stripeClient.ts';
import { getSupabaseClient } from '../services/supabaseClient.ts';
import { useAppStore } from '../state/appStore.tsx';

type AuthView =
  | 'sign_in'
  | 'sign_up'
  | 'check_email'
  | 'check_recovery'
  | 'forgot_password'
  | 'set_new_password';

interface AuthScreenProps {
  mode?: 'auth' | 'delete-account';
  embedded?: boolean;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  mode = 'auth',
  embedded = false,
}) => {
  const siteKey = getTurnstileSiteKey();
  const {
    userId,
    userEmail,
    tierStatus,
    mergeState,
    resolveMerge,
    cancelMerge,
    refreshProStatus,
    onSignedOutReset,
    navigate,
    candidateEntitlement,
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
  const [code, setCode] = useState('');
  const [captchaToken, setCaptchaToken] = useState('');
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  const [captchaRetryNonce, setCaptchaRetryNonce] = useState(0);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [confirmDeleteAck, setConfirmDeleteAck] = useState(false);
  const [reauthUserId, setReauthUserId] = useState<string | null>(null);

  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);
  const userIdRef = useRef<string | null>(userId);
  userIdRef.current = userId;
  const reauthEpochRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const isReauthedForCurrentUser = Boolean(userId && reauthUserId === userId);

  useEffect(() => {
    reauthEpochRef.current += 1;
    setReauthUserId(null);
    setConfirmDeleteAck(false);
    if (mode === 'delete-account') {
      setEmail(userEmail ?? '');
      setPassword('');
      setErrorMsg(null);
      setInfoMsg(null);
      setLoading(false);
    }
  }, [userId, userEmail, mode]);

  useEffect(() => {
    const client = getSupabaseClient();
    if (!client) return;
    const { data: sub } = client.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') {
        setCode('');
        setInfoMsg(null);
        setView('set_new_password');
      } else if (event === 'SIGNED_IN') {
        const params =
          typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
        if (params?.get('type') !== 'recovery') {
          void refreshProStatus().catch(() => undefined);
        }
      }
    });
    return () => {
      sub.subscription.unsubscribe();
    };
  }, [refreshProStatus]);

  useEffect(() => {
    setCaptchaToken('');
    setCaptchaError(null);
    const needsWidget =
      mode === 'delete-account' ? !isReauthedForCurrentUser : view !== 'set_new_password';
    if (!needsWidget || !siteKey) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setCaptchaError(
        'You appear to be offline. Connect to the internet to load human verification.'
      );
      return;
    }

    let mounted = true;
    const setup = async () => {
      try {
        const ready = await loadTurnstileScript();
        if (!mounted) return;
        if (!ready || !window.turnstile) {
          setCaptchaError(
            'Human verification failed to load. Check your connection and try again.'
          );
          return;
        }
        if (!turnstileRef.current) return;
        widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
          sitekey: siteKey,
          theme: 'dark',
          callback: (token) => {
            if (!mounted) return;
            setCaptchaToken(token);
            setCaptchaError(null);
          },
          'expired-callback': () => {
            if (!mounted) return;
            setCaptchaToken('');
            setCaptchaError('Human verification expired. Please complete the check again.');
          },
          'error-callback': () => {
            if (!mounted) return;
            setCaptchaToken('');
            setCaptchaError('Human verification failed. Please retry the check.');
          },
        });
      } catch (err) {
        if (mounted) {
          setCaptchaToken('');
          setCaptchaError(
            err instanceof Error ? err.message : 'Unable to load human verification.'
          );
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
  }, [siteKey, view, mode, isReauthedForCurrentUser, captchaRetryNonce]);

  const resetCaptcha = () => {
    setCaptchaToken('');
    if (widgetIdRef.current && window.turnstile) {
      window.turnstile.reset(widgetIdRef.current);
    }
  };

  const turnstileBlock = !siteKey ? (
    <p
      role="alert"
      className="rounded-[10px] border border-[#f59e0b]/35 bg-[#f59e0b]/[0.08] p-3 text-xs text-[#fbbf24]"
    >
      Human verification is not configured in this build, so account sign-in and registration are currently unavailable.
    </p>
  ) : (
    <div className="space-y-2">
      <div className="flex justify-center">
        <div ref={turnstileRef} />
      </div>
      {captchaError && (
        <div
          role="alert"
          className="space-y-2 rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3 text-xs text-[#fb7185]"
        >
          <p>{captchaError}</p>
          <button
            type="button"
            onClick={() => setCaptchaRetryNonce((n) => n + 1)}
            className="font-semibold text-[#fbbf24] underline"
          >
            Retry Verification
          </button>
        </div>
      )}
    </div>
  );

  if (mergeState && userId) {
    const isLocalConflict = mergeState.source === 'local_account';
    const runMerge = (choice: 'keep_cloud' | 'keep_local') => {
      setErrorMsg(null);
      setLoading(true);
      void resolveMerge(choice)
        .catch((err) => {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Unable to merge plans right now. Both workspaces were kept.'
          );
        })
        .finally(() => setLoading(false));
    };

    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-5 px-5 py-8">
        <div className="space-y-2">
          <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">
            Choose Your Workspace
          </span>
          <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
            {isLocalConflict ? 'Account & device plans found' : 'Cloud & device plans found'}
          </h1>
          <p className="text-sm text-[#a8a59e]">
            {isLocalConflict
              ? 'This account already has saved local data on this device, and there are also guest plans. Choose which active plan to keep:'
              : 'This account already has an active cloud plan, and this device also has local plans. Choose which active plan to use:'}
          </p>
        </div>

        {errorMsg && (
          <p
            role="alert"
            className="rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3 text-xs text-[#fb7185]"
          >
            {errorMsg}
          </p>
        )}

        <div className="space-y-3">
          <button
            type="button"
            disabled={loading}
            onClick={() => runMerge('keep_cloud')}
            className="w-full rounded-[10px] bg-[#f59e0b] px-4 py-3 text-left text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24] disabled:opacity-60"
          >
            <p>
              {isLocalConflict
                ? 'Keep Existing Account Plan'
                : `Keep Cloud Plan (Week ${mergeState.cloudWeekNumber})`}
            </p>
            <p className="text-xs font-normal text-[#10100f]/80">
              Your guest plan will still be saved in Archived Plans.
            </p>
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => runMerge('keep_local')}
            className="raised-control w-full rounded-[10px] px-4 py-3 text-left text-sm font-semibold text-[#f0efe9] hover:border-white/20 disabled:opacity-60"
          >
            <p>Keep Local Plan on This Device</p>
            <p className="text-xs font-normal text-[#a8a59e]">
              {isLocalConflict
                ? 'Activates the guest plan and keeps your existing account plan archived.'
                : "Activates this device's plan and archives your older cloud plan."}
            </p>
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setErrorMsg(null);
              cancelMerge();
            }}
            className="raised-control h-10 w-full rounded-[10px] px-4 text-xs font-medium text-[#a8a59e] hover:text-[#f0efe9] disabled:opacity-60"
          >
            Cancel (Keep Separate)
          </button>
        </div>
      </main>
    );
  }

  if (mode === 'delete-account') {
    const handleReauth = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!userId) {
        setErrorMsg('Please sign in first to delete your account.');
        return;
      }
      const expectedUserId = userId;
      const epoch = reauthEpochRef.current;
      setErrorMsg(null);
      setLoading(true);
      try {
        const res = await signInWithTurnstile(email, password, captchaToken);
        if (userIdRef.current !== expectedUserId || reauthEpochRef.current !== epoch) {
          setErrorMsg('Signed-in account changed during verification. Please verify again.');
          resetCaptcha();
          return;
        }
        if (res.userId !== expectedUserId) {
          setConfirmDeleteAck(false);
          setErrorMsg('Verified credentials do not match the currently signed-in account.');
          resetCaptcha();
          return;
        }
        setReauthUserId(expectedUserId);
        setConfirmDeleteAck(false);
        setInfoMsg('Password verified. You can now permanently delete your account.');
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Password verification failed.');
        resetCaptcha();
      } finally {
        setLoading(false);
      }
    };

    const handlePermanentDelete = async () => {
      if (!userId || reauthUserId !== userId || !confirmDeleteAck) {
        setReauthUserId(null);
        setConfirmDeleteAck(false);
        setInfoMsg(null);
        setErrorMsg('Please verify your password for the signed-in account before deleting.');
        return;
      }
      const targetUserId = userId;
      const epoch = reauthEpochRef.current;
      setErrorMsg(null);
      setLoading(true);
      try {
        const res = await deleteAccountPermanently(targetUserId);
        if (res.deleted) {
          if (
            !isMountedRef.current ||
            (userIdRef.current === targetUserId && reauthEpochRef.current === epoch)
          ) {
            await onSignedOutReset(targetUserId);
          }
          return;
        }
        if (
          !isMountedRef.current ||
          userIdRef.current !== targetUserId ||
          reauthEpochRef.current !== epoch
        ) {
          return;
        }
        if (res.errorCode === 'account_mismatch') {
          setReauthUserId(null);
          setConfirmDeleteAck(false);
          setInfoMsg(null);
        }
        setErrorMsg(res.message);
      } catch (err) {
        if (
          !isMountedRef.current ||
          userIdRef.current !== targetUserId ||
          reauthEpochRef.current !== epoch
        ) {
          return;
        }
        setErrorMsg(err instanceof Error ? err.message : 'Account deletion failed.');
      } finally {
        if (
          isMountedRef.current &&
          userIdRef.current === targetUserId &&
          reauthEpochRef.current === epoch
        ) {
          setLoading(false);
        }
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
            {errorMsg.toLowerCase().includes('stripe') &&
              (!candidateEntitlement || Boolean(candidateEntitlement.config.onOpenPortal)) && (
              <button
                type="button"
                onClick={() =>
                  void (candidateEntitlement
                    ? candidateEntitlement.config.onOpenPortal?.()
                    : openCustomerPortal())?.catch((err) =>
                    setErrorMsg(err instanceof Error ? err.message : 'Unable to open billing portal.')
                  )
                }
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

        {!isReauthedForCurrentUser ? (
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
              {turnstileBlock}
              <button
                type="submit"
                disabled={loading || !captchaToken || !userId}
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
        setPassword('');
        setCode('');
        setView('check_email');
        setInfoMsg(null);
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

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || !captchaToken || !/^\d{6}$/.test(code)) return;
    const recovery = view === 'check_recovery';
    setErrorMsg(null);
    setInfoMsg(null);
    setLoading(true);
    try {
      await verifyAccountCode(email, code, recovery ? 'recovery' : 'email', captchaToken);
      if (!isMountedRef.current) return;
      setCode('');
      if (recovery) {
        window.history.replaceState({}, '', '/auth?type=recovery');
        setView('set_new_password');
        navigate('/auth');
      } else {
        await refreshProStatus();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to verify the code.');
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const handleResendConfirmation = async () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setLoading(true);
    try {
      if (view === 'check_recovery') await sendPasswordResetEmail(email, captchaToken);
      else await resendSignupConfirmation(email, captchaToken);
      setCode('');
      setInfoMsg('We sent a new code. Check your latest email.');
      resetCaptcha();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to resend confirmation email.');
      resetCaptcha();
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
      setPassword('');
      setCode('');
      setInfoMsg(null);
      setView('check_recovery');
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
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        if (params.get('type') === 'recovery') {
          window.history.replaceState({}, '', '/auth');
        }
      }
      await refreshProStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setLoading(false);
    }
  };

  const resumeCode = (
    <button
      type="button"
      disabled={loading}
      onClick={() => {
        if (!email.trim()) {
          setErrorMsg('Enter the email address that received the code.');
          return;
        }
        setErrorMsg(null);
        setInfoMsg(null);
        setPassword('');
        setCode('');
        setView(view === 'forgot_password' ? 'check_recovery' : 'check_email');
      }}
      className="w-full text-center text-xs font-medium text-[#fbbf24] hover:underline"
    >
      {view === 'forgot_password' ? 'Enter an existing reset code' : 'Enter a signup code'}
    </button>
  );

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
              disabled={loading}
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
            {turnstileBlock}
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

          {view === 'sign_in' && resumeCode}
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

      {(view === 'check_email' || view === 'check_recovery') && (
        <section className="surface-card space-y-4 rounded-[14px] p-5">
          <h1 className="text-xl font-medium text-[#f0efe9]">
            {view === 'check_recovery' ? 'Enter your password reset code' : 'Confirm your email'}
          </h1>
          <p className="text-xs leading-relaxed text-[#a8a59e]">
            Enter the six-digit code sent to <strong className="text-[#f0efe9]">{email}</strong>.
          </p>
          <form onSubmit={(e) => void handleVerifyCode(e)} className="space-y-3">
            <input
              type="text"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label="6-digit code"
              placeholder="6-digit code"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              disabled={loading}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-center font-mono text-lg tracking-widest text-[#f0efe9]"
            />
            {turnstileBlock}
            <button
              type="submit"
              disabled={loading || !captchaToken || code.length !== 6}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24] disabled:opacity-60"
            >
              Verify code
            </button>
          </form>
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
                setView(view === 'check_recovery' ? 'forgot_password' : 'sign_up');
                setCode('');
                setErrorMsg(null);
                setInfoMsg(null);
              }}
              disabled={loading}
              className="text-[#a8a59e] hover:text-[#f0efe9]"
            >
              Wrong email? Edit &amp; resend
            </button>
          </div>
          <button type="button" disabled={loading} onClick={() => {
            setView('sign_in');
            setCode('');
            setErrorMsg(null);
            setInfoMsg(null);
          }} className="w-full text-center text-xs text-[#a8a59e] hover:text-[#f0efe9]">
            Back to Sign In
          </button>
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
              disabled={loading}
              placeholder="Email address"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-11 w-full rounded-[10px] border border-white/[0.08] bg-[#121110] px-3 text-sm text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none"
            />
            {turnstileBlock}
            <button
              type="submit"
              disabled={loading || !captchaToken}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24] disabled:opacity-60"
            >
              Send Password Reset Code
            </button>
          </form>
          {resumeCode}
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

interface SignOutGuardModalProps {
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
          You have {pendingCount} unsynced change(s) waiting to back up. Signing out hides your account data while keeping your saved workout history on this device for when you sign back in.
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
