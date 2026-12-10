import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { DisplayUnits } from '@block12/plan-schema';
import { computeProgramWeek, type PlanSession } from '../plans/planDocument.ts';
import { formatWorkoutDescriptionUnits } from '../plans/unitFormat.ts';
import {
  buildWorkoutSchedule,
  fmtDate,
  parseDate,
  todayStr,
} from '../plans/workoutCalendar.ts';
import {
  exportFreeBackupJson,
  listPlanExerciseLogs,
  saveExerciseLog,
  type ExerciseLogRecord,
  type SetLogEntry,
} from '../services/localWorkspace.ts';
import { formatSupportDiagnostics } from '../services/diagnostics.ts';
import { openCustomerPortal } from '../services/stripeClient.ts';
import { isSupabaseConfigured } from '../services/supabaseClient.ts';
import { SignOutGuardModal } from './AuthScreens.tsx';
import { useAppStore, type SyncBadgeState } from '../state/appStore.tsx';

export interface PlanOverviewAndSettingsScreenProps {
  initialTab?: 'plan' | 'settings';
}

type LogMap = Record<string, ExerciseLogRecord>;

function logKey(weekNumber: number, exerciseId: string): string {
  return `${weekNumber}:${exerciseId}`;
}

function inputRefKey(
  exerciseId: string,
  setIdx: number,
  field: 'weight' | 'reps'
): string {
  return `${exerciseId}:${setIdx}:${field}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const PlanOverviewAndSettingsScreen: React.FC<
  PlanOverviewAndSettingsScreenProps
> = ({ initialTab = 'plan' }) => {
  const {
    activeScope,
    tierStatus,
    syncBadgeState,
    userId,
    userEmail,
    quotaStatus,
    lastRequestId,
    profile,
    activePlan,
    archivedPlans,
    updateDisplayUnits,
    updateProgramStartDate,
    removeArchivedPlan,
    resetLocalWorkspace,
    syncNow,
    restoreFromCloud,
    handleSignOut,
    navigate,
  } = useAppStore();

  const [tab, setTab] = useState<'plan' | 'settings'>(initialTab);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showSignOutGuard, setShowSignOutGuard] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);

  const SYNC_BADGE_LABELS: Record<SyncBadgeState, string> = {
    local_only: 'Saved on this device only',
    backed_up: 'Backed up',
    pending_sync: 'Saved on device · Waiting to back up',
    paused_pro_lapsed: 'Cloud backup paused — renew Pro to sync & restore',
    paused_needs_reauth: 'Sign in to resume backup',
  };
  const [selectedWeek, setSelectedWeek] = useState<number>(() =>
    activePlan ? computeProgramWeek(activePlan.activatedAt) : 1
  );
  const [selectedDay, setSelectedDay] = useState<number>(1);
  const [logRecords, setLogRecords] = useState<LogMap>({});

  const [calOpen, setCalOpen] = useState(false);
  const [calMonth, setCalMonth] = useState<Date>(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [calSelected, setCalSelected] = useState<string>(() => todayStr());

  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    if (!activePlan) return;
    setSelectedWeek(computeProgramWeek(activePlan.activatedAt));
    setSelectedDay(1);
    let mounted = true;
    const loadLogs = async () => {
      const saved = await listPlanExerciseLogs(activeScope, activePlan.id);
      if (!mounted) return;
      const mapped: LogMap = {};
      for (const rec of saved) {
        mapped[logKey(rec.weekNumber, rec.exerciseId)] = rec;
      }
      setLogRecords(mapped);
    };
    void loadLogs();
    return () => {
      mounted = false;
    };
  }, [activeScope, activePlan]);

  const displayUnits: DisplayUnits =
    profile?.intake?.displayUnits ??
    profile?.intakeDraft?.displayUnits ??
    activePlan?.intake.displayUnits ??
    'imperial';
  const weightUnit = displayUnits === 'metric' ? 'kg' : 'lbs';

  const schedule = useMemo(() => {
    if (!activePlan) return null;
    return buildWorkoutSchedule(
      activePlan,
      Object.values(logRecords),
      profile?.programStartDate
    );
  }, [activePlan, logRecords, profile?.programStartDate]);

  const getSessionStatus = (
    weekNumber: number,
    session: PlanSession | undefined
  ): 'empty' | 'partial' | 'complete' => {
    if (!session || session.exercises.length === 0) return 'empty';
    let filledSets = 0;
    let totalSets = 0;

    for (const ex of session.exercises) {
      totalSets += ex.sets;
      const exSets = logRecords[logKey(weekNumber, ex.exerciseId)]?.sets ?? [];
      for (let i = 0; i < ex.sets; i++) {
        const entry = exSets[i];
        if (entry?.weight.trim() && entry?.reps.trim()) {
          filledSets++;
        }
      }
    }

    if (filledSets === 0) return 'empty';
    return filledSets >= totalSets ? 'complete' : 'partial';
  };

  const focusInput = (key: string | null) => {
    if (!key) return;
    const el = inputRefs.current[key];
    if (el) {
      el.focus();
      el.select?.();
    }
  };

  const getNextWeightKey = (
    session: PlanSession,
    exIdx: number,
    setIdx: number
  ): string | null => {
    const currentEx = session.exercises[exIdx];
    if (setIdx + 1 < currentEx.sets) {
      return inputRefKey(currentEx.exerciseId, setIdx + 1, 'weight');
    }
    const nextEx = session.exercises[exIdx + 1];
    if (nextEx) {
      return inputRefKey(nextEx.exerciseId, 0, 'weight');
    }
    return null;
  };

  const updateSetEntry = (
    exerciseId: string,
    totalSets: number,
    setIdx: number,
    patch: Partial<SetLogEntry>
  ) => {
    if (!activePlan) return;
    const key = logKey(selectedWeek, exerciseId);
    const prevSets = logRecords[key]?.sets ?? [];
    const current: SetLogEntry[] = Array.from({ length: totalSets }, (_, i) => {
      return prevSets[i] ?? { setNumber: i + 1, weight: '', reps: '' };
    });

    current[setIdx] = {
      ...current[setIdx],
      ...patch,
    };

    const nextRecord: ExerciseLogRecord = {
      scope: activeScope,
      planId: activePlan.id,
      weekNumber: selectedWeek,
      exerciseId,
      sets: current,
      updatedAt: new Date().toISOString(),
    };

    setLogRecords((prev) => ({
      ...prev,
      [key]: nextRecord,
    }));

    void saveExerciseLog(nextRecord);
  };

  const openCalendar = () => {
    const now = new Date();
    setCalMonth(new Date(now.getFullYear(), now.getMonth(), 1));
    setCalSelected(todayStr(now));
    setCalOpen(true);
  };

  const handleExportJson = async () => {
    const json = await exportFreeBackupJson(activeScope);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'block12-local-backup.json';
    link.click();
    URL.revokeObjectURL(url);
  };

  const activeWeekData = activePlan?.weeks[selectedWeek - 1];
  const currentSession =
    activeWeekData?.sessions.find((s) => s.dayNumber === selectedDay) ??
    activeWeekData?.sessions[0];
  const currentDayCompleted =
    getSessionStatus(selectedWeek, currentSession) === 'complete';

  const today = todayStr();
  const calYear = calMonth.getFullYear();
  const calMonthIdx = calMonth.getMonth();
  const firstDow = new Date(calYear, calMonthIdx, 1).getDay();
  const daysInMonth = new Date(calYear, calMonthIdx + 1, 0).getDate();
  const selectedCalItems = schedule?.byDate[calSelected] ?? [];

  const nextUpText = schedule?.nextUp
    ? schedule.nextUp.date === today
      ? `Next: Day ${schedule.nextUp.programNum} today`
      : `Next: Day ${schedule.nextUp.programNum} ${parseDate(
          schedule.nextUp.date
        ).toLocaleDateString(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        })}`
    : null;

  return (
    <main className="mx-auto max-w-md space-y-6 px-5 py-8">
      <div className="flex items-center justify-between border-b border-zinc-800 pb-4">
        <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-sm">
          <button
            type="button"
            onClick={() => {
              setTab('plan');
              navigate('/plan');
            }}
            className={`rounded-md px-3 py-1.5 font-medium ${
              tab === 'plan' ? 'bg-amber-500 text-zinc-950' : 'text-zinc-300'
            }`}
          >
            My Plan
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('settings');
              navigate('/settings');
            }}
            className={`rounded-md px-3 py-1.5 font-medium ${
              tab === 'settings' ? 'bg-amber-500 text-zinc-950' : 'text-zinc-300'
            }`}
          >
            Settings
          </button>
        </div>

        <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300">
          {SYNC_BADGE_LABELS[syncBadgeState]}
        </span>
      </div>

      {tab === 'plan' ? (
        <div className="space-y-6">
          {activePlan && activeWeekData && currentSession ? (
            <section className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h1 className="text-lg font-bold text-white">
                  {activePlan.programName}
                </h1>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Open calendar"
                    onClick={openCalendar}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-950 text-amber-400 transition hover:border-amber-500/60 hover:bg-zinc-800"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-4 w-4"
                      aria-hidden="true"
                    >
                      <rect width="18" height="18" x="3" y="4" rx="2" ry="2" />
                      <line x1="16" x2="16" y1="2" y2="6" />
                      <line x1="8" x2="8" y1="2" y2="6" />
                      <line x1="3" x2="21" y1="10" y2="10" />
                    </svg>
                  </button>

                  <select
                    aria-label="Program week"
                    value={selectedWeek}
                    onChange={(e) => setSelectedWeek(Number(e.target.value))}
                    className="h-8 rounded-lg border border-zinc-700 bg-zinc-950 px-2 text-xs font-semibold text-amber-400 focus:border-amber-500 focus:outline-none"
                  >
                    {Array.from({ length: 12 }, (_, idx) => idx + 1).map((wk) => (
                      <option key={wk} value={wk}>
                        Week {wk}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Workout day"
                    value={currentSession.dayNumber}
                    onChange={(e) => setSelectedDay(Number(e.target.value))}
                    className={`h-8 rounded-lg border px-2 text-xs font-semibold focus:outline-none ${
                      currentDayCompleted
                        ? 'border-emerald-500 bg-emerald-950/60 text-emerald-300'
                        : 'border-zinc-700 bg-zinc-950 text-zinc-100 focus:border-amber-500'
                    }`}
                  >
                    {activeWeekData.sessions.map((sess) => {
                      const done =
                        getSessionStatus(selectedWeek, sess) === 'complete';
                      return (
                        <option
                          key={sess.sessionId}
                          value={sess.dayNumber}
                          className={
                            done
                              ? 'bg-zinc-900 text-emerald-400'
                              : 'bg-zinc-900 text-zinc-100'
                          }
                        >
                          {done ? `✓ Day ${sess.dayNumber}` : `Day ${sess.dayNumber}`}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>

              <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-semibold text-zinc-100">
                    Day {currentSession.dayNumber} · {currentSession.focusLabel}
                  </p>
                  {currentDayCompleted && (
                    <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-400">
                      Completed
                    </span>
                  )}
                </div>

                <div className="space-y-3.5">
                  {currentSession.exercises.map((ex, exIdx) => {
                    const key = logKey(selectedWeek, ex.exerciseId);
                    const exSets = logRecords[key]?.sets ?? [];
                    return (
                      <div
                        key={ex.exerciseId}
                        className="space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-3"
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <p className="text-sm font-semibold text-white">
                            {ex.name}
                          </p>
                          <span className="shrink-0 text-xs font-medium text-amber-400">
                            {ex.sets} x {ex.repRange}
                          </span>
                        </div>
                        <p className="text-xs text-zinc-400">
                          {formatWorkoutDescriptionUnits(ex.progressionNote, displayUnits)} · Rest {ex.restSeconds}s
                        </p>

                        <div className="space-y-2 pt-1">
                          {Array.from({ length: ex.sets }, (_, setIdx) => {
                            const entry = exSets[setIdx] ?? {
                              setNumber: setIdx + 1,
                              weight: '',
                              reps: '',
                            };
                            const isSetDone = Boolean(
                              entry.weight.trim() && entry.reps.trim()
                            );
                            const prevEntry = setIdx > 0 ? exSets[setIdx - 1] : undefined;
                            const canPastePrev = Boolean(
                              prevEntry &&
                                (prevEntry.weight.trim() || prevEntry.reps.trim())
                            );

                            return (
                              <div
                                key={setIdx}
                                data-completed={isSetDone ? 'true' : 'false'}
                                className={`space-y-1.5 rounded-lg border p-2 transition ${
                                  isSetDone
                                    ? 'border-emerald-500/50 bg-emerald-950/35'
                                    : 'border-zinc-800 bg-zinc-950/60'
                                }`}
                              >
                                <div className="flex items-center justify-between">
                                  <span
                                    className={`text-xs font-semibold ${
                                      isSetDone ? 'text-emerald-400' : 'text-zinc-400'
                                    }`}
                                  >
                                    {isSetDone ? `✓ Set ${setIdx + 1}` : `Set ${setIdx + 1}`}
                                  </span>

                                  {canPastePrev && prevEntry && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        updateSetEntry(ex.exerciseId, ex.sets, setIdx, {
                                          weight: prevEntry.weight,
                                          reps: prevEntry.reps,
                                        });
                                        focusInput(
                                          getNextWeightKey(currentSession, exIdx, setIdx)
                                        );
                                      }}
                                      className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-amber-300 hover:border-amber-500/50 hover:bg-zinc-800"
                                    >
                                      Paste prev ({prevEntry.weight || '0'} x{' '}
                                      {prevEntry.reps || '0'})
                                    </button>
                                  )}
                                </div>

                                <div className="grid grid-cols-2 gap-2">
                                  <input
                                    ref={(el) => {
                                      inputRefs.current[
                                        inputRefKey(ex.exerciseId, setIdx, 'weight')
                                      ] = el;
                                    }}
                                    aria-label={`${ex.name} Set ${setIdx + 1} weight`}
                                    type="text"
                                    inputMode="decimal"
                                    enterKeyHint="next"
                                    placeholder={`Weight (${weightUnit})`}
                                    value={entry.weight}
                                    onChange={(e) =>
                                      updateSetEntry(ex.exerciseId, ex.sets, setIdx, {
                                        weight: e.target.value,
                                      })
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        focusInput(
                                          inputRefKey(ex.exerciseId, setIdx, 'reps')
                                        );
                                      }
                                    }}
                                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-amber-500 focus:outline-none"
                                  />
                                  <input
                                    ref={(el) => {
                                      inputRefs.current[
                                        inputRefKey(ex.exerciseId, setIdx, 'reps')
                                      ] = el;
                                    }}
                                    aria-label={`${ex.name} Set ${setIdx + 1} reps`}
                                    type="text"
                                    inputMode="numeric"
                                    enterKeyHint="next"
                                    placeholder={`Reps (${ex.repRange})`}
                                    value={entry.reps}
                                    onChange={(e) =>
                                      updateSetEntry(ex.exerciseId, ex.sets, setIdx, {
                                        reps: e.target.value,
                                      })
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        focusInput(
                                          getNextWeightKey(currentSession, exIdx, setIdx)
                                        );
                                      }
                                    }}
                                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-amber-500 focus:outline-none"
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          ) : (
            <section className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center">
              <p className="text-sm text-zinc-300">No active 12-week plan yet.</p>
              <button
                type="button"
                onClick={() => navigate('/generate')}
                className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 hover:bg-amber-400"
              >
                Build New Plan
              </button>
            </section>
          )}

          {archivedPlans.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">
                Archived Plans ({archivedPlans.length})
              </h2>
              <ul className="space-y-2">
                {archivedPlans.map((plan) => (
                  <li
                    key={plan.id}
                    className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3"
                  >
                    <div>
                      <p className="text-sm font-medium text-white">{plan.programName}</p>
                      <p className="text-xs text-zinc-400">
                        Saved {new Date(plan.createdAt).toLocaleDateString()}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void removeArchivedPlan(plan.id)}
                      className="text-xs font-medium text-rose-300 hover:text-rose-200"
                    >
                      Delete archived plan
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <section className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <h2 className="text-base font-semibold text-white">Workout Program</h2>
            <p className="text-xs text-zinc-400">
              Create a new 12-week plan. Your current plan remains saved in Archived Plans.
            </p>
            <button
              type="button"
              onClick={() => navigate('/generate')}
              className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-amber-400"
            >
              Build New Plan
            </button>
          </section>

          <section className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <h2 className="text-base font-semibold text-white">Workout Weight Units</h2>
            <p className="text-xs text-zinc-400">
              Choose whether weight inputs, progression descriptions, and new AI prompts display in lbs or kg.
            </p>
            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  { value: 'imperial', label: 'Pounds (lbs)' },
                  { value: 'metric', label: 'Kilograms (kg)' },
                ] as Array<{ value: DisplayUnits; label: string }>
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={displayUnits === opt.value}
                  onClick={() => void updateDisplayUnits(opt.value)}
                  className={`rounded-xl border px-3 py-2.5 text-sm font-semibold transition ${
                    displayUnits === opt.value
                      ? 'border-amber-500 bg-amber-500/15 text-amber-300'
                      : 'border-zinc-700 bg-zinc-950 text-zinc-300 hover:bg-zinc-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <h2 className="text-base font-semibold text-white">Local Backup &amp; Data</h2>
            <p className="text-xs text-zinc-400">
              Free plans stay inside browser storage on this device. Export a backup copy before clearing browser site data.
            </p>
            <button
              type="button"
              onClick={() => void handleExportJson()}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-3 text-sm font-medium text-white hover:bg-zinc-700"
            >
              Export local backup (.json)
            </button>

            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="w-full rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm font-medium text-rose-200"
              >
                Clear local data
              </button>
            ) : (
              <div className="space-y-2 rounded-xl border border-rose-500/40 bg-rose-950/50 p-3">
                <p className="text-xs text-rose-100">
                  Remove all local Free plans and setup answers on this device?
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void resetLocalWorkspace()}
                    className="rounded-lg bg-rose-500 px-3 py-2 text-xs font-semibold text-white"
                  >
                    Confirm Clear
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-300"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </section>

          {isSupabaseConfigured() && (
            <section className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold text-white">Account &amp; Pro Cloud</h2>
                {userEmail && (
                  <span className="text-xs text-zinc-400">{userEmail}</span>
                )}
              </div>

              {settingsMsg && (
                <p className="rounded-lg border border-zinc-700 bg-zinc-950 p-2.5 text-xs text-amber-200">
                  {settingsMsg}
                </p>
              )}

              {userId ? (
                <div className="space-y-2">
                  {tierStatus === 'pro_active' && (
                    <>
                      <p className="text-xs text-emerald-300">
                        Pro Active · {quotaStatus?.remaining_plans ?? 3} of 3 AI plans remaining this cycle
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            void syncNow().then((res) =>
                              setSettingsMsg(
                                res ? `Sync status: ${res.state}` : 'Nothing pending to sync.'
                              )
                            )
                          }
                          className="rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-2.5 text-xs font-semibold text-white hover:bg-zinc-700"
                        >
                          Sync now
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void restoreFromCloud().then(() =>
                              setSettingsMsg('Restored latest plans from cloud backup.')
                            )
                          }
                          className="rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-2.5 text-xs font-semibold text-white hover:bg-zinc-700"
                        >
                          Restore from Cloud
                        </button>
                      </div>
                    </>
                  )}

                  {tierStatus === 'pro_canceled' && (
                    <button
                      type="button"
                      onClick={() => navigate('/pro')}
                      className="w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-zinc-950"
                    >
                      Renew Pro to Sync &amp; Restore
                    </button>
                  )}

                  {tierStatus === 'pro_unpaid' && (
                    <button
                      type="button"
                      onClick={() => navigate('/pro')}
                      className="w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-zinc-950"
                    >
                      Upgrade to Block12 Pro
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      void openCustomerPortal().catch((err) =>
                        setSettingsMsg(err instanceof Error ? err.message : 'Unable to open billing portal.')
                      )
                    }
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-2.5 text-xs font-medium text-white hover:bg-zinc-700"
                  >
                    Manage Subscription (Stripe Portal)
                  </button>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void handleSignOut().then((res) => {
                          if (!res.signedOut) setShowSignOutGuard(true);
                        });
                      }}
                      className="rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      Sign Out
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate('/delete-account')}
                      className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-3 py-2.5 text-xs font-medium text-rose-200"
                    >
                      Delete Account
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => navigate('/auth')}
                  className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950 hover:bg-amber-400"
                >
                  Sign In / Create Pro Account
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  const text = formatSupportDiagnostics({
                    tierStatus,
                    syncBadgeState,
                    lastRequestId,
                  });
                  void navigator.clipboard?.writeText(text);
                  setSettingsMsg('Copied non-PII support diagnostics to clipboard.');
                }}
                className="w-full rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-2 text-xs text-zinc-400 hover:text-zinc-200"
              >
                Copy Diagnostics
              </button>
            </section>
          )}
        </div>
      )}

      {showSignOutGuard && userId && (
        <SignOutGuardModal
          userId={userId}
          onClose={() => setShowSignOutGuard(false)}
          onSyncAndSignOut={async () => {
            await handleSignOut({ syncFirst: true, force: true });
            setShowSignOutGuard(false);
          }}
          onForceSignOut={async () => {
            await handleSignOut({ force: true });
            setShowSignOutGuard(false);
          }}
        />
      )}

      {calOpen && schedule && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Workout schedule calendar"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-3 sm:items-center"
        >
          <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-900 p-4 shadow-2xl">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() =>
                  setCalMonth(new Date(calYear, calMonthIdx - 1, 1))
                }
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-950 text-base text-zinc-200 hover:bg-zinc-800"
              >
                ‹
              </button>
              <h2 className="flex-1 text-center text-sm font-bold text-white">
                {calMonth.toLocaleDateString(undefined, {
                  month: 'long',
                  year: 'numeric',
                })}
              </h2>
              <button
                type="button"
                aria-label="Next month"
                onClick={() =>
                  setCalMonth(new Date(calYear, calMonthIdx + 1, 1))
                }
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-950 text-base text-zinc-200 hover:bg-zinc-800"
              >
                ›
              </button>
              <button
                type="button"
                aria-label="Close calendar"
                onClick={() => setCalOpen(false)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-950 text-xs text-zinc-300 hover:bg-zinc-800"
              >
                ✕
              </button>
            </div>

            <p className="text-center text-xs text-zinc-400">
              {schedule.completedCount} / {schedule.total} workouts completed
              {nextUpText ? ` • ${nextUpText}` : ''}
            </p>

            <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-semibold text-zinc-400">
              {WEEKDAYS.map((dow) => (
                <div key={dow}>{dow}</div>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-1">
              {Array.from({ length: firstDow }, (_, idx) => (
                <div key={`empty-${idx}`} className="h-11" />
              ))}

              {Array.from({ length: daysInMonth }, (_, idx) => {
                const dayNum = idx + 1;
                const key = fmtDate(new Date(calYear, calMonthIdx, dayNum));
                const items = schedule.byDate[key] ?? [];
                const hasDone = items.some((x) => x.status === 'done');
                const tag =
                  items.length > 0
                    ? `${hasDone ? '✓ ' : ''}D${items[0].programNum}${
                        items.length > 1 ? '+' : ''
                      }`
                    : '';
                const isToday = key === today;
                const isSelected = key === calSelected;

                return (
                  <button
                    key={key}
                    type="button"
                    aria-label={key}
                    onClick={() => setCalSelected(key)}
                    className={`flex h-11 flex-col items-center justify-between rounded-lg border p-1 text-xs transition ${
                      hasDone
                        ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300'
                        : items.length > 0
                          ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700'
                    } ${isToday ? 'ring-1 ring-inset ring-zinc-100' : ''} ${
                      isSelected ? 'outline-2 outline-offset-1 outline-amber-400' : ''
                    }`}
                  >
                    <span className="leading-none">{dayNum}</span>
                    {tag && (
                      <span className="text-[9px] font-bold leading-none whitespace-nowrap">
                        {tag}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-center gap-4 pt-1 text-[11px] text-zinc-400">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                Completed
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-amber-500" />
                Planned
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full ring-2 ring-inset ring-zinc-100" />
                Today
              </span>
            </div>

            {!schedule.hasAnyCompleted && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs">
                <label htmlFor="program-start-date" className="text-zinc-300">
                  Program start date
                </label>
                <input
                  id="program-start-date"
                  type="date"
                  value={profile?.programStartDate || today}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (!val) return;
                    const parsed = parseDate(val);
                    setCalMonth(new Date(parsed.getFullYear(), parsed.getMonth(), 1));
                    setCalSelected(val);
                    void updateProgramStartDate(val);
                  }}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                />
              </div>
            )}

            <div className="space-y-2 border-t border-zinc-800 pt-3">
              <p className="text-xs font-semibold text-white">
                {parseDate(calSelected).toLocaleDateString(undefined, {
                  weekday: 'long',
                  month: 'long',
                  day: 'numeric',
                })}
              </p>

              {selectedCalItems.length > 0 ? (
                <ul className="space-y-2">
                  {selectedCalItems.map((item) => (
                    <li
                      key={`${item.weekNumber}-${item.dayNumber}`}
                      className={`flex items-center justify-between gap-3 rounded-xl border border-l-4 border-zinc-800 bg-zinc-950 p-3 ${
                        item.status === 'done'
                          ? 'border-l-emerald-500'
                          : 'border-l-amber-500'
                      }`}
                    >
                      <div>
                        <p className="text-sm font-semibold text-white">
                          {item.status === 'done' ? '✓ ' : ''}Day {item.dayNumber} ·{' '}
                          {item.session.focusLabel}
                        </p>
                        <p className="text-xs text-zinc-400">
                          Week {item.weekNumber} •{' '}
                          {item.status === 'done' ? 'Completed' : 'Planned'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedWeek(item.weekNumber);
                          setSelectedDay(item.dayNumber);
                          setCalOpen(false);
                        }}
                        className="shrink-0 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-zinc-800"
                      >
                        Open
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-zinc-400">No workout on this day.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </main>
  );
};
