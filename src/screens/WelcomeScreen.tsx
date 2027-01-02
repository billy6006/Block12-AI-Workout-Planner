import React from 'react';
import { AuthScreen } from './AuthScreens.tsx';

interface WelcomeScreenProps {
  authConfigured?: boolean;
  subscriptionMode?: boolean;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  authConfigured = true,
  subscriptionMode = false,
}) => {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-5 px-5 py-8">
      <div className="flex items-center justify-between border-b border-white/[0.06] pb-3">
        <span className="text-sm font-semibold tracking-[-0.01em] text-[#f0efe9]">
          Block12
        </span>
        <span className="font-mono-tabular text-xs text-[#fbbf24]">4 Week Log</span>
      </div>

      <h1 className="text-center text-[32px] font-medium leading-[1.12] tracking-[-0.025em] text-[#f0efe9]">
        Your <span className="whitespace-nowrap">4-week</span> workout plan, built for your goals
      </h1>

      <p className="text-center text-[15px] leading-relaxed text-[#a8a59e]">
        Sign in or create an account with email and password to build and log a tailored{' '}
        <span className="whitespace-nowrap">4-week</span> training program.
      </p>

      <ol className="divide-y divide-white/[0.06] border-t border-white/[0.06] text-sm text-[#a8a59e]">
        <li className="flex items-start gap-3 py-3">
          <span className="font-semibold text-[#fbbf24]">1.</span>
          <span>{subscriptionMode
            ? 'Eligible accounts can start a 14-day trial with a card. Billing starts after the trial unless you cancel.'
            : 'Sign in once to keep your 4-week plans and logs on this device.'}</span>
        </li>
        <li className="flex items-start gap-3 py-3">
          <span className="font-semibold text-[#fbbf24]">2.</span>
          <span>Use your favorite AI app with 1-tap prompt copy and automatic validation</span>
        </li>
        <li className="flex items-start gap-3 py-3">
          <span className="font-semibold text-[#fbbf24]">3.</span>
          <span>Log weights and reps across all 4 weeks</span>
        </li>
      </ol>

      {authConfigured ? (
        <AuthScreen mode="auth" embedded />
      ) : (
        <section
          role="alert"
          className="surface-card space-y-2 rounded-[14px] border border-[#f59e0b]/35 bg-[#f59e0b]/[0.08] p-4 text-sm text-[#fbbf24]"
        >
          <h2 className="font-semibold text-[#f0efe9]">Account Sign-In Unavailable</h2>
          <p className="text-xs leading-relaxed text-[#a8a59e]">
            Authentication is not configured in this build, so account sign-in and workout access are currently unavailable.
          </p>
        </section>
      )}

      <p className="text-center text-xs text-[#78756e]">
        Not medical advice. Consult a qualified professional before starting intense exercise.
      </p>
    </main>
  );
};
