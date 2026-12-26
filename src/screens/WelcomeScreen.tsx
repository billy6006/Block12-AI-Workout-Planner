import React from 'react';
import { useAppStore } from '../state/appStore.tsx';
import { AuthScreen } from './AuthScreens.tsx';

export interface WelcomeScreenProps {
  showAuth?: boolean;
  onSignInClick?: () => void;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  showAuth = false,
  onSignInClick,
}) => {
  const { navigate } = useAppStore();

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center space-y-5 px-5 py-8">
      <div className="flex items-center justify-between border-b border-white/[0.06] pb-3">
        <span className="text-sm font-semibold tracking-[-0.01em] text-[#f0efe9]">
          Block12
        </span>
        <span className="font-mono-tabular text-xs text-[#fbbf24]">
          {import.meta.env.MODE === 'phone-beta' ? 'Phone Beta' : '4 Week Log'}
        </span>
      </div>

      <h1 className="text-center text-[32px] font-medium leading-[1.12] tracking-[-0.025em] text-[#f0efe9]">
        Your <span className="whitespace-nowrap">4-week</span> workout plan, built for your goals
      </h1>

      <p className="text-center text-[15px] leading-relaxed text-[#a8a59e]">
        Answer 9 quick questions to build a structured{' '}
        <span className="whitespace-nowrap">4-week</span> program tailored to your schedule, experience, and equipment.
        {import.meta.env.MODE === 'phone-beta'
          ? ' Plans and logs stay in this browser on this device.'
          : !showAuth ? ' No account required to start.' : ''}
      </p>

      <ol className="divide-y divide-white/[0.06] border-t border-white/[0.06] text-sm text-[#a8a59e]">
        <li className="flex items-start gap-3 py-3">
          <span className="font-semibold text-[#fbbf24]">1.</span>
          <span>Works completely offline once opened — your answers save automatically</span>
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

      {showAuth ? (
        <AuthScreen mode="auth" embedded />
      ) : (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => navigate('/intake')}
            className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-5 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
          >
            Start Free 4-Week Setup
          </button>

          {onSignInClick && (
            <button
              type="button"
              onClick={onSignInClick}
              className="raised-control h-11 w-full rounded-[10px] px-5 text-sm font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
            >
              Already have an account? Sign in
            </button>
          )}
        </div>
      )}

      <p className="text-center text-xs text-[#78756e]">
        Not medical advice. Consult a qualified professional before starting intense exercise.
      </p>
    </main>
  );
};
