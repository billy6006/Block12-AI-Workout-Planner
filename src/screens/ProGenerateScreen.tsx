import React, { useEffect, useState } from 'react';
import {
  generateProPlan,
  isGenerationInProgress,
  observeActiveGeneration,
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
    if (mode !== 'pro') return;
    if (!userId) {
      setBusy(false);
      return;
    }
    const activePromise = observeActiveGeneration(userId);
    if (!activePromise) {
      setBusy(false);
      return;
    }
    let active = true;
    setBusy(true);
    void activePromise
      .then(async (outcome) => {
        if (!active || !outcome) return;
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
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [hydrateUserPreview, mode, navigate, refreshProStatus, setLastRequestId, userId]);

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
      <main className="mx-auto flex min-h-screen max-w-md sm:max-w-lg flex-col justify-center space-y-4 px-5 py-8 text-center">
        <h1 className="text-xl font-medium text-[#f0efe9]">Activating Block12 Pro</h1>
        <p className="text-sm text-[#a8a59e]">
          {statusMessage ?? 'Checking subscription status...'}
        </p>
        {!busy && (
          <button
            type="button"
            onClick={() => navigate('/pro')}
            className="h-11 rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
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
    <main className="mx-auto max-w-md sm:max-w-lg sm:py-12 space-y-6 px-5 py-8">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {activePlan && (
            <button
              type="button"
              onClick={() => navigate('/plan')}
              className="raised-control h-8 rounded-lg px-3 text-xs font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
            >
              Back to Current Plan
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate('/generate')}
            className="h-8 px-2 text-[13px] font-medium text-[#a8a59e] hover:text-[#f0efe9]"
          >
            Back
          </button>
        </div>
        <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">Block12 Pro</span>
      </div>

      <header className="space-y-2">
        <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
          One-Tap AI Plan Generation
        </h1>
        <p className="text-sm text-[#a8a59e]">
          Generate a tailored 4-week program in one tap with automatic Cloud Backup
        </p>
      </header>

      {tierStatus === 'pro_active' && userId ? (
        <section className="surface-card space-y-4 rounded-[14px] p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-mono-tabular inline-flex items-center gap-2 font-medium text-[#34d399]">
              <span className="h-2 w-2 rounded-full bg-[#34d399]" aria-hidden="true" />
              Pro Active
            </span>
            <span className="font-mono-tabular text-[#a8a59e]">
              {remaining} / 3 plans · resets {resetDateText}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2" aria-hidden="true">
            {[0, 1, 2].map((idx) => (
              <span
                key={idx}
                className={`h-1 rounded-full ${
                  idx < remaining ? 'bg-[#f59e0b]' : 'bg-[#21201d]'
                }`}
              />
            ))}
          </div>

          <p className="text-xs text-[#78756e]">
            Uses 1 of 3 monthly AI credits per completed 4-week plan. Failed attempts never count.
          </p>

          <button
            type="button"
            disabled={busy || remaining <= 0}
            onClick={() => void handleGenerateOneTap()}
            className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-5 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24] disabled:opacity-50"
          >
            {busy ? 'Generating your 4-week plan...' : 'Generate Plan with AI (1-Tap)'}
          </button>

          {remaining <= 0 && (
            <p className="text-xs text-[#fbbf24]">
              Monthly limit reached (3/3 used). Resets {resetDateText}, or use Free Copy-Paste anytime below.
            </p>
          )}
        </section>
      ) : (
        <section className="surface-card overflow-hidden rounded-[14px]">
          <div className="space-y-3 border-b border-white/[0.06] p-4">
            <h2 className="text-base font-semibold text-[#f0efe9]">Block12 Pro</h2>
            <ul className="space-y-2 text-[13px] text-[#a8a59e]">
              <li>Up to 3 One-Tap AI 4-week plans per month</li>
              <li>Cloud Backup &amp; sync across phone and desktop</li>
              <li>Cancel anytime in Settings → Manage Subscription</li>
            </ul>
          </div>
          <div className="space-y-3 p-4">
            <p className="text-xs text-[#78756e]">
              Recurring monthly subscription billed via Stripe Checkout until canceled
            </p>

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStartCheckout()}
              className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-5 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24] disabled:opacity-60"
            >
              {!userId
                ? 'Sign In / Verify Email to Subscribe'
                : busy
                  ? 'Opening Stripe Checkout...'
                  : 'Subscribe Monthly via Stripe'}
            </button>
          </div>
        </section>
      )}

      {errorBanner && (
        <div
          role="alert"
          className="space-y-2 rounded-[14px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3 text-xs text-[#fb7185]"
        >
          <p className="font-medium text-[#f0efe9]">{errorBanner.message}</p>
          <p className="font-mono-tabular text-[#fb7185]">Support Ref: {errorBanner.requestId}</p>
          {errorBanner.errorCode === 'in_flight' && userId && (
            <button
              type="button"
              onClick={() => {
                void resetInFlightGeneration(userId).then(() => setErrorBanner(null));
              }}
              className="rounded-lg border border-[#f59e0b]/35 bg-[#f59e0b]/[0.14] px-3 py-1 font-semibold text-[#fbbf24] hover:bg-[#f59e0b]/25"
            >
              Start Fresh Request
            </button>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => navigate('/generate')}
        className="raised-control h-11 w-full rounded-[10px] px-4 text-sm font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
      >
        Use Free Copy-Paste Instead
      </button>
    </main>
  );
};
