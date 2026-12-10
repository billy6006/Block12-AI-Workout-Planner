import React, { useEffect, useState } from 'react';
import {
  generateProPlan,
  isGenerationInProgress,
  resetInFlightGeneration,
} from '../services/proGenerationService.ts';
import {
  reconcileSubscription,
  startProCheckout,
} from '../services/stripeClient.ts';
import { useAppStore } from '../state/appStore.tsx';

export interface ProGenerateScreenProps {
  mode?: 'pro' | 'success';
}

export const ProGenerateScreen: React.FC<ProGenerateScreenProps> = ({
  mode = 'pro',
}) => {
  const {
    userId,
    tierStatus,
    quotaStatus,
    profile,
    activePlan,
    refreshProStatus,
    hydrateUserPreview,
    setLastRequestId,
    navigate,
  } = useAppStore();

  const [busy, setBusy] = useState(() =>
    mode === 'pro' && userId ? isGenerationInProgress(userId) : false
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<{
    errorCode?: string;
    message: string;
    requestId: string;
  } | null>(null);

  useEffect(() => {
    if (mode !== 'pro' || !userId || !isGenerationInProgress(userId)) return;
    let active = true;
    setBusy(true);
    const joinActive = async () => {
      try {
        if (!profile?.intake) return;
        const outcome = await generateProPlan(userId, profile.intake);
        if (!active) return;
        setLastRequestId(outcome.requestId);
        if (outcome.ok) {
          await hydrateUserPreview();
          await refreshProStatus();
          navigate('/preview');
        } else {
          setErrorBanner({
            errorCode: outcome.errorCode,
            message: outcome.message,
            requestId: outcome.requestId,
          });
        }
      } finally {
        if (active) setBusy(false);
      }
    };
    void joinActive();
    return () => {
      active = false;
    };
  }, [hydrateUserPreview, mode, navigate, profile?.intake, refreshProStatus, setLastRequestId, userId]);

  useEffect(() => {
    if (mode !== 'success') return;
    let active = true;
    const runReconcile = async () => {
      setBusy(true);
      setStatusMessage('Confirming your Block12 Pro subscription with Stripe...');
      try {
        const params =
          typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search)
            : null;
        const sessionId = params?.get('session_id') ?? undefined;
        await reconcileSubscription(sessionId);
        await refreshProStatus({ reconcile: false });
        if (active) {
          navigate('/pro');
        }
      } catch (err) {
        if (active) {
          setStatusMessage(
            err instanceof Error
              ? err.message
              : 'Waiting for Stripe confirmation. You can refresh status below.'
          );
        }
      } finally {
        if (active) setBusy(false);
      }
    };
    void runReconcile();
    return () => {
      active = false;
    };
  }, [mode, navigate, refreshProStatus]);

  if (mode === 'success') {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-4 px-5 py-8 text-center">
        <h1 className="text-xl font-bold text-white">Activating Block12 Pro</h1>
        <p className="text-sm text-zinc-300">
          {statusMessage ?? 'Checking subscription status...'}
        </p>
        {!busy && (
          <button
            type="button"
            onClick={() => navigate('/pro')}
            className="rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950"
          >
            Continue to One-Tap AI
          </button>
        )}
      </main>
    );
  }

  const handleStartCheckout = async () => {
    if (!userId) {
      navigate('/auth');
      return;
    }
    setErrorBanner(null);
    setBusy(true);
    try {
      await startProCheckout();
    } catch (err) {
      setErrorBanner({
        message: err instanceof Error ? err.message : 'Unable to start Stripe Checkout.',
        requestId: 'checkout',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateOneTap = async () => {
    if (!userId) {
      navigate('/auth');
      return;
    }
    if (!profile?.intake) {
      navigate('/intake');
      return;
    }
    setErrorBanner(null);
    setBusy(true);
    try {
      const outcome = await generateProPlan(userId, profile.intake);
      setLastRequestId(outcome.requestId);
      if (outcome.ok) {
        await hydrateUserPreview();
        await refreshProStatus();
        navigate('/preview');
        return;
      }
      setErrorBanner({
        errorCode: outcome.errorCode,
        message: outcome.message,
        requestId: outcome.requestId,
      });
    } finally {
      setBusy(false);
    }
  };

  const remaining = quotaStatus?.remaining_plans ?? 0;
  const resetDateText = quotaStatus?.period_end
    ? new Date(quotaStatus.period_end).toLocaleDateString()
    : 'next billing cycle';

  return (
    <main className="mx-auto max-w-md space-y-6 px-5 py-8">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          {activePlan && (
            <button
              type="button"
              onClick={() => navigate('/plan')}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
            >
              Back to Current Plan
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate('/generate')}
            className="text-sm font-medium text-zinc-400 hover:text-white"
          >
            Back
          </button>
        </div>
        <span className="text-xs font-semibold text-amber-400">Block12 Pro</span>
      </div>

      <header className="space-y-2">
        <h1 className="text-2xl font-bold text-white">One-Tap AI Plan Generation</h1>
        <p className="text-sm text-zinc-300">
          Build your tailored 12-week program in one tap with automatic Cloud Backup across devices.
        </p>
      </header>

      {tierStatus === 'pro_active' && userId ? (
        <section className="space-y-4 rounded-2xl border border-amber-500/40 bg-zinc-900 p-5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-emerald-300">Pro Active</span>
            <span className="text-zinc-300">
              {remaining} of 3 plans left · resets {resetDateText}
            </span>
          </div>

          <p className="text-xs text-zinc-400">
            Generating a complete 12-week plan uses 1 of your 3 monthly AI credits. Failed attempts do not consume a credit.
          </p>

          <button
            type="button"
            disabled={busy || remaining <= 0}
            onClick={() => void handleGenerateOneTap()}
            className="w-full rounded-xl bg-amber-500 px-5 py-3.5 text-base font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-50"
          >
            {busy ? 'Generating your 12-week plan...' : 'Generate Plan with AI (1-Tap)'}
          </button>

          {remaining <= 0 && (
            <p className="text-xs text-amber-300">
              Monthly limit reached (3/3 used). Resets {resetDateText}, or use Free Copy-Paste anytime below.
            </p>
          )}
        </section>
      ) : (
        <section className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <h2 className="text-base font-semibold text-white">Unlock Block12 Pro Monthly</h2>
          <ul className="space-y-2 text-xs text-zinc-300">
            <li>• Up to 3 One-Tap AI 12-week plans per billing cycle</li>
            <li>• Encrypted Cloud Backup &amp; sync across phone and desktop</li>
            <li>• Cancel anytime from Settings → Manage Subscription</li>
          </ul>
          <p className="text-[11px] text-zinc-400">
            Recurring monthly subscription billed via Stripe Checkout until canceled.
          </p>

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStartCheckout()}
            className="w-full rounded-xl bg-amber-500 px-5 py-3.5 text-base font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
          >
            {!userId
              ? 'Sign In / Verify Email to Subscribe'
              : busy
                ? 'Opening Stripe Checkout...'
                : 'Subscribe Monthly via Stripe'}
          </button>
        </section>
      )}

      {errorBanner && (
        <div
          role="alert"
          className="space-y-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200"
        >
          <p className="font-medium">{errorBanner.message}</p>
          <p className="text-rose-300/80">Support Ref: {errorBanner.requestId}</p>
          {errorBanner.errorCode === 'in_flight' && userId && (
            <button
              type="button"
              onClick={() => {
                void resetInFlightGeneration(userId).then(() => setErrorBanner(null));
              }}
              className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-semibold text-amber-300 hover:bg-amber-500/25"
            >
              Start Fresh Request
            </button>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => navigate('/generate')}
        className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm font-medium text-zinc-200 hover:bg-zinc-800"
      >
        Use Free Copy-Paste Instead
      </button>
    </main>
  );
};
