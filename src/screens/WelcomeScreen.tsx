import React from 'react';
import { useAppStore } from '../state/appStore.tsx';

export interface WelcomeScreenProps {
  onSignInClick?: () => void;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({ onSignInClick }) => {
  const { navigate } = useAppStore();

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-between px-5 py-10">
      <div className="space-y-6 pt-6">
        <div className="inline-flex items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs font-medium text-amber-400">
          Block12 · Free Offline PWA
        </div>

        <h1 className="text-3xl font-bold tracking-tight text-white">
          Your 12-week workout plan, built for your goals.
        </h1>

        <p className="text-base leading-relaxed text-zinc-300">
          Answer 9 quick questions to build a structured 12-week program tailored to your schedule, experience, and equipment. No account required to start.
        </p>

        <ul className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900/80 p-4 text-sm text-zinc-300">
          <li className="flex items-start gap-2.5">
            <span className="mt-0.5 font-semibold text-amber-400">1.</span>
            <span>Works completely offline once opened — your answers save automatically.</span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="mt-0.5 font-semibold text-amber-400">2.</span>
            <span>Use your favorite AI app with 1-tap prompt copy and automatic validation.</span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="mt-0.5 font-semibold text-amber-400">3.</span>
            <span>Log your weights and reps across all 12 weeks.</span>
          </li>
        </ul>
      </div>

      <div className="safe-bottom-bar space-y-3 pt-8">
        <button
          type="button"
          onClick={() => navigate('/intake')}
          className="w-full rounded-xl bg-amber-500 px-5 py-3.5 text-base font-semibold text-zinc-950 transition hover:bg-amber-400 active:bg-amber-600"
        >
          Start Free 12-Week Setup
        </button>

        {onSignInClick && (
          <button
            type="button"
            onClick={onSignInClick}
            className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-5 py-3 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800"
          >
            Already have an account? Sign in
          </button>
        )}

        <p className="text-center text-xs text-zinc-500">
          Not medical advice. Consult a qualified professional before starting intense exercise.
        </p>
      </div>
    </main>
  );
};
