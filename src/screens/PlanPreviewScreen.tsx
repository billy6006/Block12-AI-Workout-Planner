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
        <p className="text-sm text-[#a8a59e]">No workout plan is waiting for preview.</p>
        <button
          type="button"
          onClick={() => navigate('/generate')}
          className="mt-4 h-11 rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
        >
          Back to Generator
        </button>
      </main>
    );
  }

  const { blueprint } = pendingPreview;
  const finalWeek = blueprint.phases.at(-1)?.endWeek ?? 4;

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
        <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">
          Plan Preview
        </span>
        <h1 className="text-2xl font-medium tracking-[-0.02em] text-[#f0efe9]">
          {blueprint.programName}
        </h1>
        <p className="font-mono-tabular text-xs text-[#78756e]">
          {blueprint.phases.length} training phases covering Weeks 1–{finalWeek} · Not medical advice
        </p>
      </header>

      <div className="space-y-4">
        {blueprint.phases.map((phase, idx) => (
          <section
            key={idx}
            className="surface-card overflow-hidden rounded-[14px]"
          >
            <div className="flex items-baseline justify-between border-b border-white/[0.06] px-4 py-3">
              <h2 className="text-base font-semibold text-[#f0efe9]">{phase.phaseName}</h2>
              <span className="font-mono-tabular text-xs font-medium text-[#fbbf24]">
                Weeks {phase.startWeek}–{phase.endWeek}
              </span>
            </div>

            <div className="divide-y divide-white/[0.06]">
              {phase.sessions.map((session) => (
                <div key={session.dayNumber} className="px-4 py-3">
                  <p className="text-xs font-semibold text-[#a8a59e]">
                    Day {session.dayNumber} · {session.focusLabel}
                  </p>
                  <ul className="mt-2 space-y-2 text-sm">
                    {session.exercises.map((exercise, exIdx) => (
                      <li key={exIdx} className="space-y-1">
                        <div className="flex justify-between gap-2 font-medium text-[#f0efe9]">
                          <span>{exercise.name}</span>
                          <span className="font-mono-tabular shrink-0 text-xs text-[#a8a59e]">
                            {exercise.sets} x {exercise.repRange}
                          </span>
                        </div>
                        <p className="text-xs text-[#78756e]">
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
        <p className="text-xs text-[#a8a59e]">Plan discarded locally.</p>
      )}

      <div className="safe-bottom-bar space-y-3 pt-2">
        <button
          type="button"
          onClick={() => void activatePendingPreview()}
          className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-5 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
        >
          Activate Plan
        </button>

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void discardPreview()}
            className="raised-control h-11 rounded-[10px] px-4 text-sm font-medium text-[#f0efe9] hover:border-white/20"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={() => void handleReportFlag()}
            className="raised-control h-11 rounded-[10px] px-4 text-sm font-medium text-[#a8a59e] hover:text-[#f0efe9]"
          >
            Report / Flag Plan
          </button>
        </div>

        {userId && tierStatus === 'pro_active' && (
          <div className="flex items-center justify-between gap-2 text-xs text-[#a8a59e]">
            <label htmlFor="report-reason">Report reason:</label>
            <select
              id="report-reason"
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value as PlanReportReason)}
              className="raised-control h-8 rounded-lg px-2 text-xs text-[#f0efe9]"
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
