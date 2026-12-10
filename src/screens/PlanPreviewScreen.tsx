import React, { useState } from 'react';
import { formatWorkoutDescriptionUnits } from '../plans/unitFormat.ts';
import {
  submitPlanReport,
  type PlanReportReason,
} from '../services/proGenerationService.ts';
import { useAppStore } from '../state/appStore.tsx';

export interface PlanPreviewScreenProps {
  onReportProPlan?: (reasonCode: string, note?: string) => Promise<void>;
}

export const PlanPreviewScreen: React.FC<PlanPreviewScreenProps> = ({
  onReportProPlan,
}) => {
  const {
    profile,
    userId,
    tierStatus,
    pendingPreview,
    activatePendingPreview,
    discardPreview,
    navigate,
  } = useAppStore();
  const displayUnits =
    profile?.intake?.displayUnits ??
    profile?.intakeDraft?.displayUnits ??
    pendingPreview?.intake.displayUnits ??
    'imperial';
  const [flaggedNotice, setFlaggedNotice] = useState(false);
  const [reportReason, setReportReason] = useState<PlanReportReason>('other');

  if (!pendingPreview) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-8 text-center">
        <p className="text-sm text-zinc-300">No workout plan is waiting for preview.</p>
        <button
          type="button"
          onClick={() => navigate('/generate')}
          className="mt-4 rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950"
        >
          Back to Generator
        </button>
      </main>
    );
  }

  const { blueprint } = pendingPreview;

  const handleReportFlag = async () => {
    if (onReportProPlan) {
      await onReportProPlan(reportReason);
      return;
    }
    if (userId && tierStatus === 'pro_active') {
      await submitPlanReport(null, reportReason);
    }
    setFlaggedNotice(true);
    await discardPreview();
  };

  return (
    <main className="mx-auto max-w-md space-y-6 px-5 py-8">
      <header className="space-y-1">
        <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">
          Plan Preview
        </span>
        <h1 className="text-2xl font-bold text-white">{blueprint.programName}</h1>
        <p className="text-xs text-zinc-400">
          {blueprint.phases.length} training phases covering Weeks 1–12 · Not medical advice
        </p>
      </header>

      <div className="space-y-4">
        {blueprint.phases.map((phase, idx) => (
          <section
            key={idx}
            className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4"
          >
            <div className="flex items-baseline justify-between">
              <h2 className="text-base font-semibold text-white">{phase.phaseName}</h2>
              <span className="text-xs font-medium text-amber-400">
                Weeks {phase.startWeek}–{phase.endWeek}
              </span>
            </div>

            <div className="space-y-3">
              {phase.sessions.map((session) => (
                <div
                  key={session.dayNumber}
                  className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3"
                >
                  <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Day {session.dayNumber} · {session.focusLabel}
                  </p>
                  <ul className="mt-2 space-y-2 text-sm">
                    {session.exercises.map((exercise, exIdx) => (
                      <li key={exIdx} className="space-y-0.5">
                        <div className="flex justify-between font-medium text-zinc-100">
                          <span>{exercise.name}</span>
                          <span className="text-zinc-400">
                            {exercise.sets} x {exercise.repRange}
                          </span>
                        </div>
                        <p className="text-xs text-zinc-400">
                          {formatWorkoutDescriptionUnits(exercise.progressionNote, displayUnits)}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>

      {flaggedNotice && (
        <p className="text-xs text-zinc-300">Plan discarded locally.</p>
      )}

      <div className="safe-bottom-bar space-y-3 pt-2">
        <button
          type="button"
          onClick={() => void activatePendingPreview()}
          className="w-full rounded-xl bg-amber-500 px-5 py-3.5 text-base font-semibold text-zinc-950 transition hover:bg-amber-400"
        >
          Activate Plan
        </button>

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void discardPreview()}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm font-medium text-zinc-200 hover:bg-zinc-800"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={() => void handleReportFlag()}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm font-medium text-zinc-300 hover:bg-zinc-800"
          >
            Report / Flag Plan
          </button>
        </div>

        {userId && tierStatus === 'pro_active' && (
          <div className="flex items-center justify-between gap-2 text-xs text-zinc-400">
            <label htmlFor="report-reason">Report reason:</label>
            <select
              id="report-reason"
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value as PlanReportReason)}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
            >
              <option value="other">Other issue</option>
              <option value="unsafe_exercise">Unsafe exercise</option>
              <option value="broken_structure">Broken structure</option>
              <option value="wrong_equipment">Wrong equipment</option>
            </select>
          </div>
        )}
      </div>
    </main>
  );
};
