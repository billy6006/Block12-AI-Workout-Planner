import React, { useEffect, useRef, useState } from 'react';
import { useAppStore, type CandidateEntitlementConfig } from './state/appStore.tsx';
import { isSafeStripeRedirectUrl, type CandidateAccessDecision } from './services/entitlementCandidate.ts';
import { WelcomeScreen } from './screens/WelcomeScreen.tsx';
import { IntakeWizardScreen } from './screens/IntakeWizardScreen.tsx';
import { FreeCopyPasteScreen } from './screens/FreeCopyPasteScreen.tsx';
import { PlanPreviewScreen } from './screens/PlanPreviewScreen.tsx';
import { PlanOverviewAndSettingsScreen } from './screens/PlanOverviewAndSettingsScreen.tsx';
import { AuthScreen } from './screens/AuthScreens.tsx';
import { ProGenerateScreen } from './screens/ProGenerateScreen.tsx';
import { isSupabaseConfigured } from './services/supabaseClient.ts';

const KNOWN_ROUTES = new Set([
  '/',
  '/auth',
  '/intake',
  '/generate',
  '/preview',
  '/plan',
  '/stats',
  '/settings',
  '/pro',
  '/pro/success',
  '/delete-account',
]);

const PUBLIC_ROUTES = new Set(['/', '/auth']);

const CandidatePaywallGate: React.FC<{
  userId: string;
  config: CandidateEntitlementConfig;
  decision: CandidateAccessDecision;
  navigate: (path: string) => void;
  onSignOut: () => Promise<{ signedOut: boolean }>;
}> = ({ userId, config, decision, navigate, onSignOut }) => {
  const [requestKey, setRequestKey] = useState<string | null>(null);
  const [visibleError, setStatusError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const mountedRef = useRef(true);
  React.useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const priceLabel = `${config.offer.currency.toUpperCase()} ${(config.offer.unitAmountCents / 100).toFixed(2)} / ${config.offer.billingInterval}`;
  const displayPrice =
    config.offer.currency.toLowerCase() === 'usd'
      ? `$${(config.offer.unitAmountCents / 100).toFixed(2)} / ${config.offer.billingInterval}`
      : priceLabel;
  const paidRestart = config.checkoutKind === 'reactivate';
  const isCheckoutReason = config.checkoutKind !== null && (
    decision.reason === 'trial_or_subscription_required' ||
    decision.reason === 'existing_customer_requires_consent' ||
    decision.reason === 'access_expired');

  const handleSignOut = async () => {
    setSigningOut(true);
    setStatusError(null);
    const result = await onSignOut().catch(() => ({ signedOut: false }));
    if (!mountedRef.current) return;
    setSigningOut(false);
    if (!result.signedOut) setStatusError('Unable to sign out. Please try again.');
  };

  const handleCheckout = async () => {
    if (!requestKey || submitting) return;
    setSubmitting(true);
    setStatusError(null);
    try {
      const res = await config.onStartCheckout({
        consentChecked: true,
        userId,
        offerId: config.offer.offerId,
        termsVersion: config.offer.termsVersion,
        currency: config.offer.currency.toLowerCase(),
        unitAmountCents: config.offer.unitAmountCents,
        billingInterval: config.offer.billingInterval,
        requestKey,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setRequestKey(null);
        setStatusError(res.error ?? 'Unable to start checkout right now.');
        return;
      }
      const targetUrl = res.checkoutUrl?.trim();
      if (!targetUrl) {
        setStatusError('Checkout URL was missing from the provider response.');
        return;
      }
      if (targetUrl.startsWith('/')) {
        if (targetUrl.startsWith('//') || targetUrl.startsWith('/\\')) {
          setStatusError('Invalid checkout redirect URL.');
          return;
        }
        if (config.onRedirectToCheckout) {
          config.onRedirectToCheckout(targetUrl);
        } else if (typeof window !== 'undefined') {
          const parsed = new URL(targetUrl, window.location.origin);
          if (parsed.origin !== window.location.origin) {
            setStatusError('Invalid checkout redirect URL.');
            return;
          }
          window.history.pushState({}, '', `${parsed.pathname}${parsed.search}`);
          navigate(parsed.pathname);
        }
      } else if (config.onRedirectToCheckout) {
        let parsed: URL;
        try {
          parsed = new URL(targetUrl);
        } catch {
          setStatusError('Invalid checkout redirect URL.');
          return;
        }
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
          setStatusError('Invalid checkout redirect URL.');
          return;
        }
        config.onRedirectToCheckout(targetUrl);
      } else if (typeof window !== 'undefined') {
        if (!isSafeStripeRedirectUrl(targetUrl)) {
          setStatusError('Invalid checkout redirect URL.');
          return;
        }
        window.location.assign(targetUrl);
      }
    } catch (err) {
      if (mountedRef.current) {
        setRequestKey(null);
        setStatusError(err instanceof Error ? err.message : 'Unable to start checkout right now.');
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-4 px-5 py-8">
      <section
        aria-label="Subscription required"
        className="surface-card space-y-4 rounded-[14px] border border-[#f59e0b]/30 bg-[#1a1917] p-5 text-sm text-[#f0efe9]"
      >
        <h1 className="text-lg font-medium">
          {config.checkoutKind === null ? 'Verify your subscription' : paidRestart ? 'Restart your membership' :
            decision.reason === 'offline_window_expired'
            ? 'Reconnect to verify your subscription'
            : decision.reason === 'clock_rollback_detected'
              ? 'Check your device clock'
              : decision.reason === 'access_expired'
                ? 'Your subscription has ended'
                : 'Start your 14-day trial'}
        </h1>
        <p className="text-xs leading-relaxed text-[#a8a59e]">
          {!isCheckoutReason ? 'Check your connection or billing status and retry verification.'
            : paidRestart ? <>{displayPrice} starting today. Plus applicable tax. No additional trial applies.</>
            : <>{displayPrice} after your 14-day trial. Plus applicable tax. A payment card is required upfront. Your
              subscription renews automatically unless you cancel before the trial ends.</>}
        </p>
        {isCheckoutReason && (
          <>
            <label className="flex items-start gap-2 text-xs text-[#f0efe9]">
              <input
                type="checkbox"
                checked={requestKey !== null}
                disabled={submitting}
                onChange={(e) => {
                  setStatusError(null);
                  setRequestKey(e.target.checked ? crypto.randomUUID() : null);
                }}
                className="mt-0.5"
              />
              <span>
                {paidRestart ? <>I agree to pay {displayPrice} starting today and renew automatically unless I cancel.</>
                  : <>I agree to start a 14-day trial and authorize recurring billing of {displayPrice} unless I cancel before renewal.</>}
              </span>
            </label>
            <button
              type="button"
              disabled={!requestKey || submitting || signingOut}
              onClick={() => void handleCheckout()}
              className="h-10 w-full rounded-[10px] bg-[#f59e0b] px-4 text-xs font-semibold text-[#10100f] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Starting checkout...' : paidRestart ? 'Restart paid membership' : 'Start 14-day trial'}
            </button>
          </>
        )}
        {visibleError && (
          <p role="alert" className="text-xs text-[#fb7185]">
            {visibleError}
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {config.onOpenPortal && (
            <button
              type="button"
              onClick={() => void config.onOpenPortal?.().catch(() => setStatusError('Unable to open billing.'))}
              className="raised-control h-9 rounded-[10px] px-3 text-xs font-medium text-[#f0efe9]"
            >
              Manage Billing
            </button>
          )}
          {config.onReconcile && (
            <button
              type="button"
              onClick={() => void config.onReconcile?.()}
              className="raised-control h-9 rounded-[10px] px-3 text-xs font-medium text-[#f0efe9]"
            >
              Retry Verification
            </button>
          )}
          <button
            type="button"
            disabled={signingOut}
            onClick={() => void handleSignOut()}
            className="raised-control h-9 rounded-[10px] px-3 text-xs font-medium text-[#f0efe9]"
          >
            Sign Out
          </button>
        </div>
      </section>
    </main>
  );
};

export const App: React.FC = () => {
  const {
    ready,
    currentPath,
    navigate,
    userId,
    workspaceEpoch,
    workspaceStatus,
    workspaceError,
    retryWorkspaceLoad,
    handleSignOut,
    candidateEntitlement,
  } = useAppStore();
  const configured = isSupabaseConfigured();

  useEffect(() => {
    if (!ready) return;
    if (!KNOWN_ROUTES.has(currentPath)) {
      navigate('/');
      return;
    }
    if ((!configured || !userId) && !PUBLIC_ROUTES.has(currentPath)) {
      navigate('/');
    }
  }, [ready, currentPath, navigate, configured, userId]);

  if (!ready || !KNOWN_ROUTES.has(currentPath)) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4 text-[#a8a59e]">
        <p className="text-sm font-medium">Loading your workspace...</p>
      </main>
    );
  }

  if (!configured) {
    return <WelcomeScreen authConfigured={false} />;
  }

  if (configured && currentPath !== '/auth' && workspaceStatus === 'error') {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-4 px-5 py-8">
        <section
          role="alert"
          className="surface-card space-y-3 rounded-[14px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-5 text-sm text-[#f0efe9]"
        >
          <h1 className="text-lg font-medium">Unable to load your workspace</h1>
          <p className="text-xs leading-relaxed text-[#a8a59e]">
            {workspaceError ??
              'We could not load your workspace right now. Check your connection and try again. Your saved data is safe.'}
          </p>
          <div className={userId ? 'grid grid-cols-2 gap-2 pt-1' : 'pt-1'}>
            <button
              type="button"
              onClick={() => void retryWorkspaceLoad()}
              className="h-10 w-full rounded-[10px] bg-[#f59e0b] px-4 text-xs font-semibold text-[#10100f] hover:bg-[#fbbf24]"
            >
              Retry
            </button>
            {userId && (
              <button
                type="button"
                onClick={() => void handleSignOut({ force: true })}
                className="raised-control h-10 rounded-[10px] px-4 text-xs font-medium text-[#f0efe9]"
              >
                Sign Out
              </button>
            )}
          </div>
        </section>
      </main>
    );
  }

  if (!userId) {
    if (currentPath === '/auth') {
      return <AuthScreen mode="auth" />;
    }
    return <WelcomeScreen authConfigured subscriptionMode={Boolean(candidateEntitlement)} />;
  }

  if (currentPath === '/auth') {
    return <AuthScreen mode="auth" />;
  }

  if (workspaceStatus === 'loading' || workspaceStatus === 'idle') {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4 text-[#a8a59e]">
        <p className="text-sm font-medium">Loading your workspace...</p>
      </main>
    );
  }

  const workspaceKey = `${userId}:${workspaceEpoch}`;

  if (
    candidateEntitlement &&
    !candidateEntitlement.decision.allowed &&
    currentPath !== '/' &&
    currentPath !== '/auth' &&
    currentPath !== '/delete-account' &&
    currentPath !== '/pro/success'
  ) {
    const { offer, snapshot } = candidateEntitlement.config;
    const intent = JSON.stringify([
      workspaceKey, candidateEntitlement.config.checkoutKind, snapshot.userId, snapshot.phase, offer.offerId, offer.termsVersion,
      offer.currency, offer.unitAmountCents, offer.billingInterval,
      offer.trialAiAllowance, offer.paidAiAllowance, offer.offlineMaxValidityMs,
    ]);
    return (
      <CandidatePaywallGate
        key={intent}
        userId={userId}
        config={candidateEntitlement.config}
        decision={candidateEntitlement.decision}
        navigate={navigate}
        onSignOut={() => handleSignOut({ force: true })}
      />
    );
  }

  switch (currentPath) {
    case '/intake':
      return <IntakeWizardScreen key={workspaceKey} />;
    case '/generate':
      return <FreeCopyPasteScreen key={workspaceKey} onUseProClick={() => navigate('/pro')} />;
    case '/preview':
      return <PlanPreviewScreen key={workspaceKey} />;
    case '/plan':
      return <PlanOverviewAndSettingsScreen key={workspaceKey} initialTab="plan" />;
    case '/stats':
      return <PlanOverviewAndSettingsScreen key={workspaceKey} initialTab="stats" />;
    case '/settings':
      return <PlanOverviewAndSettingsScreen key={workspaceKey} initialTab="settings" />;
    case '/pro':
      return <ProGenerateScreen key={workspaceKey} mode="pro" />;
    case '/pro/success':
      return <ProGenerateScreen key={workspaceKey} mode="success" />;
    case '/delete-account':
      return <AuthScreen key={workspaceKey} mode="delete-account" />;
    case '/':
    default:
      return <WelcomeScreen authConfigured subscriptionMode={Boolean(candidateEntitlement)} />;
  }
};
