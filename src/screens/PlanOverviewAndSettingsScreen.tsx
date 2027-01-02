import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { DisplayUnits } from '@block12/plan-schema';
import {
  computeProgramWeek,
  type PlanDocument,
  type PlanSession,
} from '../plans/planDocument.ts';
import {
  computeSetVolume,
  formatCompactVolume,
  formatDisplayWeight,
  formatWorkoutDescriptionUnits,
  isSetEntryComplete,
  isValidRepsInput,
  isValidWeightInput,
} from '../plans/unitFormat.ts';
import {
  buildWorkoutSchedule,
  fmtDate,
  parseDate,
  todayStr,
} from '../plans/workoutCalendar.ts';
import {
  exportFreeBackupJson,
  getRestTimerState,
  listPlanExerciseLogs,
  listScopeExerciseLogs,
  patchExerciseLogSet,
  saveRestTimerState,
  type ExerciseLogRecord,
  type PersistedRestTimerRecord,
  type ProfileRecord,
  type SetLogEntry,
  type WorkspaceScope,
} from '../services/localWorkspace.ts';
import { formatSupportDiagnostics } from '../services/diagnostics.ts';
import { openCustomerPortal } from '../services/stripeClient.ts';
import { isSupabaseConfigured } from '../services/supabaseClient.ts';
import { SignOutGuardModal } from './AuthScreens.tsx';
import { useAppStore, type SyncBadgeState } from '../state/appStore.tsx';

interface PlanOverviewAndSettingsScreenProps {
  initialTab?: 'plan' | 'stats' | 'settings';
}

type LogMap = Record<string, ExerciseLogRecord>;

interface PendingSetSave {
  target: string;
  scope: WorkspaceScope;
  planId: string;
  weekNumber: number;
  exerciseId: string;
  totalSets: number;
  setIndex: number;
  entry: SetLogEntry;
  version: number;
  epoch: number;
  status: 'saving' | 'failed';
}

interface RestTimerState {
  exerciseName: string;
  totalSeconds: number;
  remainingMs: number;
  endsAt: number | null;
  running: boolean;
  paused: boolean;
  completed: boolean;
  completionId: number;
}

const DEFAULT_REST_TIMER: RestTimerState = {
  exerciseName: 'Custom rest',
  totalSeconds: 60,
  remainingMs: 60_000,
  endsAt: null,
  running: false,
  paused: false,
  completed: false,
  completionId: 0,
};

function getRemainingMs(timer: RestTimerState, now: number): number {
  if (!timer.running || timer.endsAt === null) {
    return timer.remainingMs;
  }
  return Math.max(0, timer.endsAt - now);
}

function syncRunningTimer(prev: RestTimerState, now: number): RestTimerState {
  if (!prev.running || prev.endsAt === null) return prev;
  const remainingMs = Math.max(0, prev.endsAt - now);
  if (remainingMs <= 0) {
    return {
      ...prev,
      remainingMs: 0,
      endsAt: null,
      running: false,
      paused: false,
      completed: true,
      completionId: prev.completionId + 1,
    };
  }
  if (remainingMs === prev.remainingMs) return prev;
  return { ...prev, remainingMs };
}

function restTimerStorageKey(scope: WorkspaceScope, planId: string): string {
  return `block12:rest_timer:${scope}:${planId}`;
}

function isValidPersistedTimer(
  value: unknown,
  expectedPlanId: string
): value is PersistedRestTimerRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<PersistedRestTimerRecord>;
  return (
    r.planId === expectedPlanId &&
    typeof r.exerciseName === 'string' &&
    typeof r.totalSeconds === 'number' &&
    Number.isFinite(r.totalSeconds) &&
    r.totalSeconds > 0 &&
    typeof r.remainingMs === 'number' &&
    Number.isFinite(r.remainingMs) &&
    r.remainingMs >= 0 &&
    (r.endsAt === null || (typeof r.endsAt === 'number' && Number.isFinite(r.endsAt))) &&
    typeof r.running === 'boolean' &&
    typeof r.paused === 'boolean' &&
    typeof r.completed === 'boolean' &&
    typeof r.muted === 'boolean' &&
    typeof r.updatedAt === 'number'
  );
}

function readLocalTimerMirror(
  scope: WorkspaceScope,
  planId: string
): PersistedRestTimerRecord | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(restTimerStorageKey(scope, planId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidPersistedTimer(parsed, planId) ? parsed : null;
  } catch {
    return null;
  }
}

function saveLocalRecord(key: string, record: object): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(record));
    }
  } catch {
    return;
  }
}

function pickNewestTimerRecord(
  a: PersistedRestTimerRecord | null,
  b: PersistedRestTimerRecord | null
): PersistedRestTimerRecord | null {
  if (!a) return b;
  if (!b) return a;
  return b.updatedAt > a.updatedAt ? b : a;
}

function hydrateRestTimer(
  record: PersistedRestTimerRecord,
  now: number
): { state: RestTimerState; expiredWhileClosed: boolean } {
  if (record.running && record.endsAt !== null) {
    const remainingMs = Math.max(0, record.endsAt - now);
    if (remainingMs <= 0) {
      return {
        state: {
          exerciseName: record.exerciseName,
          totalSeconds: record.totalSeconds,
          remainingMs: 0,
          endsAt: null,
          running: false,
          paused: false,
          completed: true,
          completionId: 1,
        },
        expiredWhileClosed: true,
      };
    }
    return {
      state: {
        exerciseName: record.exerciseName,
        totalSeconds: record.totalSeconds,
        remainingMs,
        endsAt: record.endsAt,
        running: true,
        paused: false,
        completed: false,
        completionId: 0,
      },
      expiredWhileClosed: false,
    };
  }
  if (record.completed) {
    return {
      state: {
        exerciseName: record.exerciseName,
        totalSeconds: record.totalSeconds,
        remainingMs: 0,
        endsAt: null,
        running: false,
        paused: false,
        completed: true,
        completionId: 0,
      },
      expiredWhileClosed: false,
    };
  }
  if (record.paused) {
    return {
      state: {
        exerciseName: record.exerciseName,
        totalSeconds: record.totalSeconds,
        remainingMs: record.remainingMs,
        endsAt: null,
        running: false,
        paused: true,
        completed: false,
        completionId: 0,
      },
      expiredWhileClosed: false,
    };
  }
  return {
    state: {
      exerciseName: record.exerciseName,
      totalSeconds: record.totalSeconds,
      remainingMs: record.totalSeconds * 1000,
      endsAt: null,
      running: false,
      paused: false,
      completed: false,
      completionId: 0,
    },
    expiredWhileClosed: false,
  };
}

let sharedAudioCtx: AudioContext | null = null;

function getTimerAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

function unlockTimerAudio(): void {
  try {
    const ctx = getTimerAudioContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume();
    }
  } catch {
    return;
  }
}

function playRestCompleteTone(): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate([120, 80, 120]);
    }
    const ctx = getTimerAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }
    const now = ctx.currentTime;
    const notes = [
      { freq: 880, start: 0, dur: 0.16 },
      { freq: 1174.66, start: 0.18, dur: 0.24 },
    ];
    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, now + note.start);
      gain.gain.setValueAtTime(0.001, now + note.start);
      gain.gain.exponentialRampToValueAtTime(0.18, now + note.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.start);
      osc.stop(now + note.start + note.dur + 0.02);
    }
  } catch {
    return;
  }
}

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

function formatTimerSeconds(totalSec: number): string {
  const clamped = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function readStoredSession(
  planId: string,
  profile: ProfileRecord | null,
  scope?: WorkspaceScope | null
): { week: number; day: number } | null {
  if (
    profile?.lastSelectedPlanId === planId &&
    typeof profile.lastSelectedWeek === 'number' &&
    typeof profile.lastSelectedDay === 'number'
  ) {
    return { week: profile.lastSelectedWeek, day: profile.lastSelectedDay };
  }
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw =
      (scope ? localStorage.getItem(`block12:last_session:${scope}:${planId}`) : null) ??
      localStorage.getItem(`block12:last_session:${planId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { week?: unknown; day?: unknown };
    if (typeof parsed.week === 'number' && typeof parsed.day === 'number') {
      return { week: parsed.week, day: parsed.day };
    }
    return null;
  } catch {
    return null;
  }
}

function resolveInitialWeekAndDay(
  plan: PlanDocument | null | undefined,
  profile: ProfileRecord | null,
  scope?: WorkspaceScope | null
): { week: number; day: number } {
  if (!plan) return { week: 1, day: 1 };
  const stored = readStoredSession(plan.id, profile, scope);
  if (stored) {
    const week = Math.min(plan.weeks.length, Math.max(1, Math.floor(stored.week)));
    const sessionCount = plan.weeks[week - 1]?.sessions.length ?? 1;
    const day = Math.min(sessionCount, Math.max(1, Math.floor(stored.day)));
    return { week, day };
  }
  return {
    week: computeProgramWeek(plan.activatedAt),
    day: 1,
  };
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
    updateLastSelectedSession,
    removeArchivedPlan,
    resetLocalWorkspace,
    syncNow,
    restoreFromCloud,
    cancelPendingRestore,
    handleSignOut,
    navigate,
    isWorkspaceMutationAllowed,
    candidateEntitlement,
  } = useAppStore();

  const [tab, setTab] = useState<'plan' | 'stats' | 'settings'>(initialTab);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showSignOutGuard, setShowSignOutGuard] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [pendingRestoreConfirm, setPendingRestoreConfirm] = useState<{
    reason: 'empty_cloud_snapshot' | 'pending_local_changes' | 'local_cloud_conflict';
    message: string;
    confirmationToken: string;
  } | null>(null);

  useEffect(() => {
    setPendingRestoreConfirm(null);
    setConfirmClear(false);
  }, [userId]);

  const SYNC_BADGE_LABELS: Record<SyncBadgeState, string> = {
    local_only: 'Saved on this device only',
    backed_up: 'Backed up',
    pending_sync: 'Saved on device · Waiting to back up',
    sync_failed: 'Cloud backup failed — saved on device',
    conflict_local_cloud: 'Device & cloud differ — local kept',
    paused_pro_lapsed: 'Cloud backup paused — renew Pro to sync & restore',
    paused_needs_reauth: 'Sign in to resume backup',
  };
  const [selectedWeek, setSelectedWeek] = useState<number>(
    () => resolveInitialWeekAndDay(activePlan, profile, activeScope).week
  );
  const [selectedDay, setSelectedDay] = useState<number>(
    () => resolveInitialWeekAndDay(activePlan, profile, activeScope).day
  );
  const [logRecords, setLogRecords] = useState<LogMap>({});
  const [otherPlanLogs, setOtherPlanLogs] = useState<ExerciseLogRecord[]>([]);
  const [logsState, setLogsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [logsLoadedFor, setLogsLoadedFor] = useState<string | null>(null);
  const [logsReloadNonce, setLogsReloadNonce] = useState(0);
  const logRecordsRef = useRef<LogMap>({});
  logRecordsRef.current = logRecords;
  const pendingSavesRef = useRef<Map<string, PendingSetSave>>(new Map());
  const saveEpochRef = useRef(0);
  const saveVersionRef = useRef(0);
  const isMountedRef = useRef(true);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'failed'>('saved');
  const [restTimer, setRestTimer] = useState<RestTimerState>(DEFAULT_REST_TIMER);
  const [timerMuted, setTimerMuted] = useState<boolean>(false);
  const restTimerRef = useRef<RestTimerState>(DEFAULT_REST_TIMER);
  const timerMutedRef = useRef<boolean>(false);
  const restoringTimerRef = useRef<{ muted?: boolean } | null>(null);
  const timerActionEpochRef = useRef(0);
  const lastTimerUpdatedAtRef = useRef(0);
  const lastAlertedCompletionIdRef = useRef(0);
  restTimerRef.current = restTimer;
  timerMutedRef.current = timerMuted;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const calendarOpener = useRef<HTMLButtonElement>(null);
  const calendarClose = useRef<HTMLButtonElement>(null);
  const [calOpen, setCalOpen] = useState(false);
  const [today, setToday] = useState(() => todayStr());
  const [browsedMonth, setCalMonth] = useState<Date | null>(null);
  const [pickedDate, setCalSelected] = useState<string | null>(null);
  const calSelected = pickedDate ?? today;
  const calMonth = browsedMonth ?? parseDate(calSelected);

  useEffect(() => {
    if (!calOpen) return;
    const opener = calendarOpener.current;
    calendarClose.current?.focus();
    let timer: number;
    const refreshDate = () => {
      const now = new Date();
      setToday(todayStr(now));
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      window.clearTimeout(timer);
      timer = window.setTimeout(refreshDate, midnight.getTime() - now.getTime());
    };
    refreshDate();
    document.addEventListener('visibilitychange', refreshDate);
    window.addEventListener('pageshow', refreshDate);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshDate);
      window.removeEventListener('pageshow', refreshDate);
      opener?.focus();
    };
  }, [calOpen]);

  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const displayUnits: DisplayUnits =
    profile?.intake?.displayUnits ??
    profile?.intakeDraft?.displayUnits ??
    activePlan?.intake.displayUnits ??
    'imperial';
  const weightUnit = displayUnits === 'metric' ? 'kg' : 'lbs';

  const currentLogTarget = activePlan && activeScope ? `${activeScope}::${activePlan.id}` : null;
  const logsReady = Boolean(
    activePlan && logsState === 'ready' && logsLoadedFor === currentLogTarget
  );

  const syncSaveStatus = (target: string | null) => {
    let hasFailed = false;
    let hasSaving = false;
    if (target) {
      for (const save of pendingSavesRef.current.values()) {
        if (save.target !== target) continue;
        if (save.status === 'failed') {
          hasFailed = true;
          break;
        }
        hasSaving = true;
      }
    }
    setSaveStatus(hasFailed ? 'failed' : hasSaving ? 'saving' : 'saved');
  };

  useEffect(() => {
    saveEpochRef.current += 1;
    pendingSavesRef.current.clear();
    setSaveStatus('saved');
    logRecordsRef.current = {};
    setLogRecords({});
    setOtherPlanLogs([]);
    setLogsLoadedFor(null);
    setLogsState(activePlan ? 'loading' : 'ready');
    if (!activePlan || !activeScope) return;
    const resolved = resolveInitialWeekAndDay(activePlan, profile, activeScope);
    setSelectedWeek(resolved.week);
    setSelectedDay(resolved.day);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeScope, activePlan?.id]);

  useEffect(() => {
    if (!activePlan || !currentLogTarget || !activeScope) return;
    let mounted = true;
    setLogsState('loading');
    const loadLogs = async () => {
      try {
        const [saved, allScopeLogs] = await Promise.all([
          listPlanExerciseLogs(activeScope, activePlan.id),
          listScopeExerciseLogs(activeScope),
        ]);
        if (!mounted) return;
        const mapped: LogMap = {};
        for (const rec of saved) {
          mapped[logKey(rec.weekNumber, rec.exerciseId)] = rec;
        }
        for (const save of pendingSavesRef.current.values()) {
          if (save.target !== currentLogTarget) continue;
          const key = logKey(save.weekNumber, save.exerciseId);
          const existing = mapped[key];
          const baseSets = existing?.sets ?? [];
          const len = Math.max(save.totalSets, baseSets.length, save.setIndex + 1);
          const nextSets: SetLogEntry[] = Array.from({ length: len }, (_, i) => {
            return baseSets[i] ?? { setNumber: i + 1, weight: '', reps: '' };
          });
          nextSets[save.setIndex] = save.entry;
          mapped[key] = {
            scope: save.scope,
            planId: save.planId,
            weekNumber: save.weekNumber,
            exerciseId: save.exerciseId,
            sets: nextSets,
            updatedAt: existing?.updatedAt ?? new Date().toISOString(),
          };
        }
        logRecordsRef.current = mapped;
        setLogRecords(mapped);
        setOtherPlanLogs(allScopeLogs.filter((rec) => rec.planId !== activePlan.id));
        setLogsLoadedFor(currentLogTarget);
        setLogsState('ready');
        syncSaveStatus(currentLogTarget);
      } catch {
        if (!mounted) return;
        setLogsLoadedFor(null);
        setLogsState('error');
      }
    };
    void loadLogs();
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeScope, activePlan?.id, displayUnits, logsReloadNonce]);

  const persistTimerRecord = (
    scope: WorkspaceScope,
    planId: string,
    nextTimer: RestTimerState,
    nextMuted: boolean
  ) => {
    const updatedAt = Math.max(Date.now(), lastTimerUpdatedAtRef.current + 1);
    lastTimerUpdatedAtRef.current = updatedAt;
    const record: PersistedRestTimerRecord = {
      planId,
      exerciseName: nextTimer.exerciseName,
      totalSeconds: nextTimer.totalSeconds,
      remainingMs: nextTimer.remainingMs,
      endsAt: nextTimer.endsAt,
      running: nextTimer.running,
      paused: nextTimer.paused,
      completed: nextTimer.completed,
      muted: nextMuted,
      updatedAt,
    };
    saveLocalRecord(restTimerStorageKey(scope, planId), record);
    if (!isWorkspaceMutationAllowed(scope)) return;
    void saveRestTimerState(scope, record).catch(() => undefined);
  };

  const applyTimerState = (
    updater: (prev: RestTimerState) => RestTimerState,
    nextMuted = timerMutedRef.current
  ) => {
    timerActionEpochRef.current += 1;
    restoringTimerRef.current = null;
    const next = updater(restTimerRef.current);
    restTimerRef.current = next;
    setRestTimer(next);
    if (activePlan && activeScope) {
      persistTimerRecord(activeScope, activePlan.id, next, nextMuted);
    }
  };

  useEffect(() => {
    timerActionEpochRef.current += 1;
    const restoreEpoch = timerActionEpochRef.current;
    lastAlertedCompletionIdRef.current = 0;
    restTimerRef.current = DEFAULT_REST_TIMER;
    timerMutedRef.current = false;
    setRestTimer(DEFAULT_REST_TIMER);
    setTimerMuted(false);

    if (!activePlan || !activeScope) return;
    const planId = activePlan.id;
    let mounted = true;

    const restore: { muted?: boolean } = {};
    restoringTimerRef.current = restore;

    const applyRecord = (record: PersistedRestTimerRecord) => {
      if (record.updatedAt > lastTimerUpdatedAtRef.current) {
        lastTimerUpdatedAtRef.current = record.updatedAt;
      }
      const { state, expiredWhileClosed } = hydrateRestTimer(record, Date.now());
      restTimerRef.current = state;
      const muted = restore.muted ?? record.muted;
      timerMutedRef.current = muted;
      setRestTimer(state);
      setTimerMuted(muted);
      if (expiredWhileClosed || muted !== record.muted) {
        persistTimerRecord(activeScope, planId, state, muted);
      }
    };

    const mirrored = readLocalTimerMirror(activeScope, planId);

    void getRestTimerState(activeScope)
      .catch(() => undefined)
      .then((stored) => {
        if (!mounted || timerActionEpochRef.current !== restoreEpoch) return;
        restoringTimerRef.current = null;
        const validIdb = stored && isValidPersistedTimer(stored, planId) ? stored : null;
        const winner = pickNewestTimerRecord(mirrored, validIdb);
        if (winner) {
          applyRecord(winner);
        } else if (restore.muted !== undefined) {
          persistTimerRecord(activeScope, planId, DEFAULT_REST_TIMER, restore.muted);
        }
      });

    return () => {
      mounted = false;
      restoringTimerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeScope, activePlan?.id]);

  useEffect(() => {
    if (!restTimer.running) return;
    const sync = () => {
      const prev = restTimerRef.current;
      const next = syncRunningTimer(prev, Date.now());
      if (next !== prev) {
        restTimerRef.current = next;
        setRestTimer(next);
        if (next.completed && activePlan && activeScope) {
          persistTimerRecord(activeScope, activePlan.id, next, timerMutedRef.current);
        }
      }
    };
    const handleVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        sync();
      }
    };
    const timerId = setInterval(sync, 250);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', sync);
      window.addEventListener('pageshow', sync);
    }
    return () => {
      clearInterval(timerId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', sync);
        window.removeEventListener('pageshow', sync);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restTimer.running, activeScope, activePlan?.id]);

  useEffect(() => {
    if (
      restTimer.completed &&
      restTimer.completionId > lastAlertedCompletionIdRef.current
    ) {
      lastAlertedCompletionIdRef.current = restTimer.completionId;
      if (!timerMuted) {
        playRestCompleteTone();
      }
    }
  }, [restTimer.completed, restTimer.completionId, timerMuted]);

  const persistSession = (planId: string, week: number, day: number) => {
    const key = activeScope
      ? `block12:last_session:${activeScope}:${planId}`
      : `block12:last_session:${planId}`;
    saveLocalRecord(key, { week, day });
    void updateLastSelectedSession(planId, week, day);
  };

  const schedule = useMemo(() => {
    if (!activePlan) return null;
    return buildWorkoutSchedule(
      activePlan,
      Object.values(logRecords),
      profile?.programStartDate,
      today
    );
  }, [activePlan, logRecords, profile?.programStartDate, today]);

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
        if (isSetEntryComplete(entry)) {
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

  const persistSlotSave = (slotKey: string, save: PendingSetSave) => {
    if (!isWorkspaceMutationAllowed(save.scope)) return;
    void patchExerciseLogSet({
      scope: save.scope,
      planId: save.planId,
      weekNumber: save.weekNumber,
      exerciseId: save.exerciseId,
      totalSets: save.totalSets,
      setIndex: save.setIndex,
      patch: {
        weight: save.entry.weight,
        reps: save.entry.reps,
        weightUnit: save.entry.weightUnit,
      },
      updatedAt: new Date().toISOString(),
    })
      .then(() => {
        if (!isMountedRef.current || saveEpochRef.current !== save.epoch) return;
        if (pendingSavesRef.current.get(slotKey)?.version !== save.version) return;
        pendingSavesRef.current.delete(slotKey);
        syncSaveStatus(save.target);
      })
      .catch(() => {
        if (!isMountedRef.current || saveEpochRef.current !== save.epoch) return;
        const current = pendingSavesRef.current.get(slotKey);
        if (!current || current.version !== save.version) return;
        pendingSavesRef.current.set(slotKey, { ...current, status: 'failed' });
        syncSaveStatus(save.target);
      });
  };

  const retryFailedSaves = () => {
    if (!currentLogTarget) return;
    const toRetry: Array<[string, PendingSetSave]> = [];
    for (const [slotKey, save] of pendingSavesRef.current.entries()) {
      if (save.target === currentLogTarget && save.status === 'failed') {
        const updated: PendingSetSave = { ...save, status: 'saving' };
        pendingSavesRef.current.set(slotKey, updated);
        toRetry.push([slotKey, updated]);
      }
    }
    if (toRetry.length === 0) return;
    syncSaveStatus(currentLogTarget);
    for (const [slotKey, save] of toRetry) {
      persistSlotSave(slotKey, save);
    }
  };

  const updateSetEntry = (
    exerciseId: string,
    totalSets: number,
    setIdx: number,
    patch: Partial<SetLogEntry>,
    restMeta?: { exerciseName: string; restSeconds: number }
  ) => {
    if (
      !activePlan ||
      !logsReady ||
      !currentLogTarget ||
      !activeScope ||
      !isWorkspaceMutationAllowed(activeScope)
    ) {
      return;
    }
    const key = logKey(selectedWeek, exerciseId);
    const prevSets = logRecordsRef.current[key]?.sets ?? [];
    const current: SetLogEntry[] = Array.from({ length: totalSets }, (_, i) => {
      return prevSets[i] ?? { setNumber: i + 1, weight: '', reps: '' };
    });

    const prevEntry = current[setIdx];
    const wasDone = isSetEntryComplete(prevEntry);
    const nextEntry = {
      ...prevEntry,
      ...patch,
    };
    // A pending edit can outlive a unit change, including for logs saved before weightUnit existed.
    if (nextEntry.weight.trim() && !nextEntry.weightUnit) {
      nextEntry.weightUnit = displayUnits;
    }
    const isNowDone = isSetEntryComplete(nextEntry);
    current[setIdx] = nextEntry;

    const updatedAt = new Date().toISOString();
    const nextRecord: ExerciseLogRecord = {
      scope: activeScope,
      planId: activePlan.id,
      weekNumber: selectedWeek,
      exerciseId,
      sets: current,
      updatedAt,
    };

    logRecordsRef.current = {
      ...logRecordsRef.current,
      [key]: nextRecord,
    };
    setLogRecords(logRecordsRef.current);

    if (!wasDone && isNowDone && restMeta && restMeta.restSeconds > 0) {
      unlockTimerAudio();
      const durationMs = restMeta.restSeconds * 1000;
      const now = Date.now();
      applyTimerState((prev) => ({
        exerciseName: restMeta.exerciseName,
        totalSeconds: restMeta.restSeconds,
        remainingMs: durationMs,
        endsAt: now + durationMs,
        running: true,
        paused: false,
        completed: false,
        completionId: prev.completionId,
      }));
    }

    const slotKey = `${currentLogTarget}::${selectedWeek}::${exerciseId}::${setIdx}`;
    const version = ++saveVersionRef.current;
    const pendingSave: PendingSetSave = {
      target: currentLogTarget,
      scope: activeScope,
      planId: activePlan.id,
      weekNumber: selectedWeek,
      exerciseId,
      totalSets,
      setIndex: setIdx,
      entry: nextEntry,
      version,
      epoch: saveEpochRef.current,
      status: 'saving',
    };
    pendingSavesRef.current.set(slotKey, pendingSave);
    syncSaveStatus(currentLogTarget);
    persistSlotSave(slotKey, pendingSave);
  };

  const openCalendar = () => {
    setToday(todayStr());
    setCalMonth(null);
    setCalSelected(null);
    setCalOpen(true);
  };

  const handleExportJson = async () => {
    if (!activeScope) return;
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

  const totalSetsInSession = currentSession
    ? currentSession.exercises.reduce((sum, ex) => sum + ex.sets, 0)
    : 0;
  const completedSetsInSession = currentSession
    ? currentSession.exercises.reduce((sum, ex) => {
        const exSets = logRecords[logKey(selectedWeek, ex.exerciseId)]?.sets ?? [];
        let done = 0;
        for (let i = 0; i < ex.sets; i++) {
          if (isSetEntryComplete(exSets[i])) {
            done++;
          }
        }
        return sum + done;
      }, 0)
    : 0;
  const sessionProgressPct =
    totalSetsInSession > 0
      ? Math.round((completedSetsInSession / totalSetsInSession) * 100)
      : 0;

  const otherPlansVolume = useMemo(() => {
    let priorVolume = 0;
    for (const rec of otherPlanLogs) {
      for (const s of rec.sets) {
        priorVolume += computeSetVolume(
          s.weight,
          s.reps,
          s.weightUnit ?? displayUnits,
          displayUnits
        );
      }
    }
    return priorVolume;
  }, [otherPlanLogs, displayUnits]);

  const dayVolume = currentSession
    ? currentSession.exercises.reduce((sum, ex) => {
        const exSets = logRecords[logKey(selectedWeek, ex.exerciseId)]?.sets ?? [];
        let exVol = 0;
        for (let i = 0; i < ex.sets; i++) {
          const entry = exSets[i];
          if (entry) {
            exVol += computeSetVolume(
              entry.weight,
              entry.reps,
              entry.weightUnit ?? displayUnits,
              displayUnits
            );
          }
        }
        return sum + exVol;
      }, 0)
    : 0;

  const activePlanVolume = Object.values(logRecords).reduce((sum, rec) => {
    let recVol = 0;
    for (const s of rec.sets) {
      recVol += computeSetVolume(
        s.weight,
        s.reps,
        s.weightUnit ?? displayUnits,
        displayUnits
      );
    }
    return sum + recVol;
  }, 0);

  const allTimeVolume = otherPlansVolume + activePlanVolume;
  const displayRemainingSeconds = Math.ceil(restTimer.remainingMs / 1000);

  const syncDotColor =
    saveStatus === 'failed'
      ? 'bg-[#fb7185]'
      : saveStatus === 'saving'
        ? 'bg-[#f59e0b]'
        : syncBadgeState === 'backed_up'
          ? 'bg-[#34d399]'
          : syncBadgeState === 'pending_sync' || syncBadgeState === 'conflict_local_cloud'
            ? 'bg-[#f59e0b]'
            : syncBadgeState === 'local_only'
              ? 'bg-[#78756e]'
              : 'bg-[#fb7185]';

  const syncStatusLabel =
    saveStatus === 'failed'
      ? 'Unsaved workout edits'
      : saveStatus === 'saving'
        ? 'Saving workout edits…'
        : SYNC_BADGE_LABELS[syncBadgeState];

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

  const showTimerBar = tab === 'plan' && Boolean(activePlan && currentSession);

  return (
    <main
      className={`mx-auto max-w-md space-y-6 px-5 py-8 ${
        showTimerBar ? 'pb-28 max-[380px]:pb-40' : ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-4">
        <div className="inline-flex rounded-[10px] border border-white/[0.08] bg-[#171614] p-1 text-[13px]">
          <button
            type="button"
            onClick={() => {
              setTab('plan');
              navigate('/plan');
            }}
            className={`rounded-[7px] px-3 py-1 font-medium transition-colors duration-150 ${
              tab === 'plan'
                ? 'raised-control text-[#f0efe9]'
                : 'text-[#a8a59e] hover:text-[#f0efe9]'
            }`}
          >
            My Plan
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('stats');
              navigate('/stats');
            }}
            className={`rounded-[7px] px-3 py-1 font-medium transition-colors duration-150 ${
              tab === 'stats'
                ? 'raised-control text-[#f0efe9]'
                : 'text-[#a8a59e] hover:text-[#f0efe9]'
            }`}
          >
            Stats
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('settings');
              navigate('/settings');
            }}
            className={`rounded-[7px] px-3 py-1 font-medium transition-colors duration-150 ${
              tab === 'settings'
                ? 'raised-control text-[#f0efe9]'
                : 'text-[#a8a59e] hover:text-[#f0efe9]'
            }`}
          >
            Settings
          </button>
        </div>

        <span className="font-mono-tabular inline-flex items-center gap-2 text-[11px] text-[#a8a59e]">
          <span className={`h-2 w-2 shrink-0 rounded-full ${syncDotColor}`} aria-hidden="true" />
          <span>{syncStatusLabel}</span>
        </span>
      </div>

      {tab === 'plan' ? (
        <div className="space-y-6">
          {activePlan && activeWeekData && currentSession ? (
            <div className="space-y-4">
              <header className="space-y-3">
                <div className="flex items-baseline justify-between gap-2">
                  <h1 className="text-[20px] font-medium leading-snug tracking-[-0.02em] text-[#f0efe9]">
                    {activePlan.programName}
                  </h1>
                  <span className="font-mono-tabular shrink-0 text-xs text-[#a8a59e]">
                    {completedSetsInSession} / {totalSetsInSession} sets
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-start gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      ref={calendarOpener}
                      aria-label="Open calendar"
                      onClick={openCalendar}
                      className="raised-control inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#fbbf24] transition-colors duration-150 hover:border-amber-500/40"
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
                      onChange={(e) => {
                        const wk = Number(e.target.value);
                        const maxDay = activePlan.weeks[wk - 1]?.sessions.length ?? 1;
                        const nextDay = Math.min(selectedDay, maxDay);
                        setSelectedWeek(wk);
                        setSelectedDay(nextDay);
                        persistSession(activePlan.id, wk, nextDay);
                      }}
                      className="raised-control font-mono-tabular h-8 rounded-lg px-2 text-xs font-medium text-[#fbbf24] focus:border-[#f59e0b] focus:outline-none"
                    >
                      {Array.from(
                        { length: activePlan.weeks.length },
                        (_, idx) => idx + 1
                      ).map((wk) => (
                        <option key={wk} value={wk} className="bg-[#171614] text-[#f0efe9]">
                          Week {wk}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="Workout day"
                      value={currentSession.dayNumber}
                      onChange={(e) => {
                        const day = Number(e.target.value);
                        setSelectedDay(day);
                        persistSession(activePlan.id, selectedWeek, day);
                      }}
                      className={`font-mono-tabular h-8 rounded-lg border px-2 text-xs font-medium transition-colors duration-150 focus:outline-none ${
                        currentDayCompleted
                          ? 'border-[#34d399]/40 bg-[#10b981]/[0.14] text-[#34d399]'
                          : 'raised-control text-[#f0efe9] focus:border-[#f59e0b]'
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
                                ? 'bg-[#171614] text-[#34d399]'
                                : 'bg-[#171614] text-[#f0efe9]'
                            }
                          >
                            {done ? `✓ Day ${sess.dayNumber}` : `Day ${sess.dayNumber}`}
                          </option>
                        );
                      })}
                    </select>

                    <span
                      className="font-mono-tabular text-xs font-medium text-[#fbbf24]"
                      aria-label="Total weight lifted"
                    >
                      {formatCompactVolume(dayVolume)}/{formatCompactVolume(allTimeVolume)}{' '}
                      {weightUnit}
                    </span>
                  </div>

                  <span className="text-[13px] font-medium text-[#a8a59e]">
                    Day {currentSession.dayNumber} · {currentSession.focusLabel}
                  </span>

                  {currentDayCompleted && (
                    <span className="font-mono-tabular text-[11px] font-medium text-[#34d399]">
                      Done
                    </span>
                  )}
                </div>

                <div className="h-[3px] w-full overflow-hidden rounded-full bg-[#21201d]">
                  <div
                    className={`h-full rounded-full transition-[width,background-color] duration-200 ${
                      currentDayCompleted ? 'bg-[#34d399]' : 'bg-[#f59e0b]'
                    }`}
                    style={{ width: `${sessionProgressPct}%` }}
                  />
                </div>
              </header>

              {logsState === 'error' && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] px-3 py-2 text-xs text-[#fb7185]"
                >
                  <span>Unable to load saved workout logs. Editing is paused to protect your history.</span>
                  <button
                    type="button"
                    onClick={() => setLogsReloadNonce((n) => n + 1)}
                    className="shrink-0 font-semibold text-[#fbbf24] underline"
                  >
                    Retry
                  </button>
                </div>
              )}

              {saveStatus === 'failed' && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] px-3 py-2 text-xs text-[#fb7185]"
                >
                  <span>
                    Couldn&apos;t save your latest workout edit on this device. Your edit is kept here so you can retry.
                  </span>
                  <button
                    type="button"
                    onClick={retryFailedSaves}
                    className="shrink-0 font-semibold text-[#fbbf24] underline"
                  >
                    Retry Save
                  </button>
                </div>
              )}

              <div className="space-y-3">
                {currentSession.exercises.map((ex, exIdx) => {
                  const key = logKey(selectedWeek, ex.exerciseId);
                  const exSets = logRecords[key]?.sets ?? [];
                  let completedExSets = 0;
                  for (let i = 0; i < ex.sets; i++) {
                    if (isSetEntryComplete(exSets[i])) {
                      completedExSets++;
                    }
                  }
                  const isExerciseComplete = ex.sets > 0 && completedExSets >= ex.sets;

                  return (
                    <section
                      key={ex.exerciseId}
                      data-exercise-completed={isExerciseComplete ? 'true' : 'false'}
                      className={`overflow-hidden rounded-[14px] transition-colors duration-150 ${
                        isExerciseComplete
                          ? 'border border-[#34d399]/40 bg-[#10b981]/[0.12]'
                          : 'surface-card'
                      }`}
                    >
                      <div
                        className={`border-b px-4 pt-3 pb-3 ${
                          isExerciseComplete
                            ? 'border-[#34d399]/20'
                            : 'border-white/[0.06]'
                        }`}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <h2
                            className={`text-[15px] font-semibold tracking-[-0.01em] ${
                              isExerciseComplete ? 'text-[#34d399]' : 'text-[#f0efe9]'
                            }`}
                          >
                            {isExerciseComplete ? '✓ ' : ''}
                            {ex.name}
                          </h2>
                          <span
                            className={`font-mono-tabular shrink-0 text-xs font-medium ${
                              isExerciseComplete ? 'text-[#34d399]' : 'text-[#fbbf24]'
                            }`}
                          >
                            {ex.sets} x {ex.repRange} · {ex.restSeconds}s
                          </span>
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-[#78756e]">
                          {formatWorkoutDescriptionUnits(ex.progressionNote, displayUnits)}
                        </p>
                      </div>

                      <div className="font-mono-tabular grid grid-cols-[32px_1fr_1fr_52px] gap-2 px-4 pt-2 pb-1 text-[10px] text-[#78756e]">
                        <span>Set</span>
                        <span>Weight ({weightUnit})</span>
                        <span>Reps</span>
                        <span className="text-right">Fill</span>
                      </div>

                      <div>
                        {Array.from({ length: ex.sets }, (_, setIdx) => {
                          const entry = exSets[setIdx] ?? {
                            setNumber: setIdx + 1,
                            weight: '',
                            reps: '',
                          };
                          const isSetDone = isSetEntryComplete(entry);
                          const weightInvalid =
                            Boolean(entry.weight.trim()) && !isValidWeightInput(entry.weight);
                          const repsInvalid =
                            Boolean(entry.reps.trim()) && !isValidRepsInput(entry.reps);
                          const prevEntry = setIdx > 0 ? exSets[setIdx - 1] : undefined;
                          const canPastePrev = Boolean(
                            prevEntry &&
                              (prevEntry.weight.trim() || prevEntry.reps.trim()) &&
                              (!prevEntry.weight.trim() ||
                                isValidWeightInput(prevEntry.weight)) &&
                              (!prevEntry.reps.trim() || isValidRepsInput(prevEntry.reps))
                          );
                          const restMeta = {
                            exerciseName: ex.name,
                            restSeconds: ex.restSeconds,
                          };

                          return (
                            <div
                              key={setIdx}
                              data-completed={isSetDone ? 'true' : 'false'}
                              className={`grid grid-cols-[32px_1fr_1fr_52px] items-center gap-2 border-t border-l-2 border-white/[0.06] px-4 py-2 transition-[background-color,border-color] duration-150 ${
                                isSetDone
                                  ? 'border-l-[#34d399] bg-[#10b981]/[0.08]'
                                  : weightInvalid || repsInvalid
                                    ? 'border-l-[#fb7185] bg-[#f43f5e]/[0.06]'
                                    : 'border-l-transparent'
                              }`}
                            >
                              <span
                                className={`font-mono-tabular text-xs font-medium ${
                                  isSetDone ? 'text-[#34d399]' : 'text-[#78756e]'
                                }`}
                              >
                                {isSetDone ? `✓ ${setIdx + 1}` : setIdx + 1}
                              </span>

                              <input
                                ref={(el) => {
                                  inputRefs.current[
                                    inputRefKey(ex.exerciseId, setIdx, 'weight')
                                  ] = el;
                                }}
                                aria-label={`${ex.name} Set ${setIdx + 1} weight`}
                                aria-invalid={weightInvalid || undefined}
                                type="text"
                                inputMode="decimal"
                                enterKeyHint="next"
                                disabled={!logsReady}
                                placeholder={`Weight (${weightUnit})`}
                                value={formatDisplayWeight(
                                  entry.weight,
                                  entry.weightUnit,
                                  displayUnits
                                )}
                                onChange={(e) =>
                                  updateSetEntry(
                                    ex.exerciseId,
                                    ex.sets,
                                    setIdx,
                                    {
                                      weight: e.target.value,
                                      weightUnit: e.target.value.trim()
                                        ? displayUnits
                                        : undefined,
                                    },
                                    restMeta
                                  )
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    focusInput(
                                      inputRefKey(ex.exerciseId, setIdx, 'reps')
                                    );
                                  }
                                }}
                                className={`font-mono-tabular h-9 w-full rounded-lg border bg-[#121110] px-2 text-[13px] text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none ${
                                  weightInvalid
                                    ? 'border-[#fb7185]/60'
                                    : isSetDone
                                      ? 'border-[#34d399]/30'
                                      : 'border-white/[0.08]'
                                }`}
                              />

                              <input
                                ref={(el) => {
                                  inputRefs.current[
                                    inputRefKey(ex.exerciseId, setIdx, 'reps')
                                  ] = el;
                                }}
                                aria-label={`${ex.name} Set ${setIdx + 1} reps`}
                                aria-invalid={repsInvalid || undefined}
                                type="text"
                                inputMode="numeric"
                                enterKeyHint="next"
                                disabled={!logsReady}
                                placeholder={ex.repRange}
                                value={entry.reps}
                                onChange={(e) =>
                                  updateSetEntry(
                                    ex.exerciseId,
                                    ex.sets,
                                    setIdx,
                                    { reps: e.target.value },
                                    restMeta
                                  )
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    focusInput(
                                      getNextWeightKey(currentSession, exIdx, setIdx)
                                    );
                                  }
                                }}
                                className={`font-mono-tabular h-9 w-full rounded-lg border bg-[#121110] px-2 text-[13px] text-[#f0efe9] placeholder:text-[#78756e] focus:border-[#f59e0b] focus:outline-none ${
                                  repsInvalid
                                    ? 'border-[#fb7185]/60'
                                    : isSetDone
                                      ? 'border-[#34d399]/30'
                                      : 'border-white/[0.08]'
                                }`}
                              />

                              {isSetDone ? (
                                <span className="font-mono-tabular text-right text-[11px] text-[#34d399]">
                                  Done
                                </span>
                              ) : canPastePrev && prevEntry ? (
                                <button
                                  type="button"
                                  disabled={!logsReady}
                                  aria-label={`Paste prev (${
                                    formatDisplayWeight(
                                      prevEntry.weight,
                                      prevEntry.weightUnit,
                                      displayUnits
                                    ) || '0'
                                  } x ${prevEntry.reps || '0'})`}
                                  title={`Paste prev (${
                                    formatDisplayWeight(
                                      prevEntry.weight,
                                      prevEntry.weightUnit,
                                      displayUnits
                                    ) || '0'
                                  } x ${prevEntry.reps || '0'})`}
                                  onClick={() => {
                                    updateSetEntry(
                                      ex.exerciseId,
                                      ex.sets,
                                      setIdx,
                                      {
                                        weight: prevEntry.weight,
                                        weightUnit:
                                          prevEntry.weightUnit ??
                                          (prevEntry.weight.trim() ? displayUnits : undefined),
                                        reps: prevEntry.reps,
                                      },
                                      restMeta
                                    );
                                    focusInput(
                                      getNextWeightKey(currentSession, exIdx, setIdx)
                                    );
                                  }}
                                  className="raised-control font-mono-tabular h-7 rounded-md px-1 text-[11px] font-medium text-[#fbbf24] hover:border-amber-500/35"
                                >
                                  Prev
                                </button>
                              ) : (
                                <span className="font-mono-tabular text-right text-[11px] text-[#78756e]">
                                  —
                                </span>
                              )}

                              {(weightInvalid || repsInvalid) && (
                                <p className="col-span-4 text-[11px] text-[#fb7185]">
                                  {weightInvalid && repsInvalid
                                    ? 'Enter a valid weight (number or BW) and whole-number reps.'
                                    : weightInvalid
                                      ? 'Enter a valid weight (number or BW).'
                                      : 'Enter positive whole-number reps.'}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>
            </div>
          ) : (
            <section className="surface-card space-y-3 rounded-[14px] p-6 text-center">
              <p className="text-sm text-[#a8a59e]">No active 4-week plan yet.</p>
              <button
                type="button"
                onClick={() => navigate('/generate')}
                className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
              >
                Build New Plan
              </button>
            </section>
          )}

          {archivedPlans.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-medium text-[#a8a59e]">
                Archived Plans ({archivedPlans.length})
              </h2>
              <ul className="space-y-2">
                {archivedPlans.map((plan) => (
                  <li
                    key={plan.id}
                    className="surface-card flex items-center justify-between rounded-[14px] px-4 py-3"
                  >
                    <div>
                      <p className="text-sm font-medium text-[#f0efe9]">{plan.programName}</p>
                      <p className="text-xs text-[#78756e]">
                        Saved {new Date(plan.createdAt).toLocaleDateString()}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void removeArchivedPlan(plan.id)}
                      className="text-xs font-medium text-[#fb7185] hover:underline"
                    >
                      Delete archived plan
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : tab === 'stats' ? (
        <div className="space-y-4">
          <section className="surface-card overflow-hidden rounded-[14px]">
            <div className="border-b border-white/[0.06] px-4 py-4">
              <h1 className="text-[20px] font-medium tracking-[-0.02em] text-[#f0efe9]">
                Stats
              </h1>
              <p className="mt-1 text-xs text-[#78756e]">
                Volume and workout completion summary across your training logs.
              </p>
            </div>
            <div className="grid grid-cols-3 divide-x divide-white/[0.06]">
              <div className="px-4 py-4">
                <p className="text-[11px] text-[#78756e]">Selected Day</p>
                <p className="font-mono-tabular mt-1 text-base font-medium text-[#fbbf24]">
                  {formatCompactVolume(dayVolume)} {weightUnit}
                </p>
              </div>
              <div className="px-4 py-4">
                <p className="text-[11px] text-[#78756e]">All-Time</p>
                <p className="font-mono-tabular mt-1 text-base font-medium text-[#f0efe9]">
                  {formatCompactVolume(allTimeVolume)} {weightUnit}
                </p>
              </div>
              <div className="px-4 py-4">
                <p className="text-[11px] text-[#78756e]">Workouts</p>
                <p className="font-mono-tabular mt-1 text-base font-medium text-[#34d399]">
                  {schedule ? `${schedule.completedCount}/${schedule.total}` : '0/0'}
                </p>
              </div>
            </div>
          </section>

          <section className="surface-card rounded-[14px] p-4">
            <h2 className="text-sm font-semibold text-[#f0efe9]">More Stats Coming Soon</h2>
            <p className="mt-1 text-xs leading-relaxed text-[#78756e]">
              Exercise PRs, weekly volume trends, and muscle-group breakdowns will live here.
            </p>
          </section>
        </div>
      ) : (
        <div className="space-y-4">
          <section className="surface-card overflow-hidden rounded-[14px]">
            <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-4">
              <div>
                <h2 className="text-sm font-semibold text-[#f0efe9]">Workout Program</h2>
                <p className="mt-1 text-xs text-[#78756e]">
                  Create a new 4-week plan. Current moves to Archived Plans.
                </p>
              </div>
              <button
                type="button"
                onClick={() => navigate('/generate')}
                className="raised-control h-8 shrink-0 rounded-lg px-3 text-xs font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
              >
                Build New Plan
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 px-4 py-4">
              <div>
                <h2 className="text-sm font-semibold text-[#f0efe9]">Weight Units</h2>
                <p className="mt-1 text-xs text-[#78756e]">
                  Inputs, cues &amp; AI prompts
                </p>
              </div>
              <div className="inline-flex rounded-[10px] border border-white/[0.08] bg-[#121110] p-1">
                {(
                  [
                    { value: 'imperial', short: 'lbs', label: 'Pounds (lbs)' },
                    { value: 'metric', short: 'kg', label: 'Kilograms (kg)' },
                  ] as Array<{ value: DisplayUnits; short: string; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-label={opt.label}
                    aria-pressed={displayUnits === opt.value}
                    onClick={() => void updateDisplayUnits(opt.value)}
                    className={`rounded-[7px] px-3 py-1 text-xs font-medium transition-colors duration-150 ${
                      displayUnits === opt.value
                        ? 'raised-control text-[#f0efe9]'
                        : 'text-[#a8a59e] hover:text-[#f0efe9]'
                    }`}
                  >
                    {opt.short}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section className="surface-card space-y-3 rounded-[14px] p-4">
            <div>
              <h2 className="text-sm font-semibold text-[#f0efe9]">Local Backup &amp; Data</h2>
              <p className="mt-1 text-xs text-[#78756e]">
                {tierStatus === 'pro_active'
                  ? 'Workout history, including your sets, weights and reps, is saved in this browser on this device and is not included in cloud sync. Pro cloud backup currently covers eligible plans and profile data. Clearing local data can permanently remove workout history and unsynced changes.'
                  : tierStatus === 'pro_canceled'
                    ? 'Workout history, including your sets, weights and reps, is saved in this browser on this device and is not included in cloud sync. Cloud backup is paused while Pro is inactive, so clearing local data can permanently remove workout history and unsynced changes.'
                    : 'Your plans, setup answers, and workout history, including sets, weights and reps, are saved in this browser on this device and are not synced to the cloud. Clearing local data can permanently remove workout history and unsynced changes.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleExportJson()}
              className="raised-control h-11 w-full rounded-[10px] px-4 text-sm font-medium text-[#f0efe9] transition-colors duration-150 hover:border-white/20"
            >
              Export local backup (.json)
            </button>
            <p className="text-xs text-[#78756e]">
              JSON export downloads a copy of your profile, setup answers, saved workout plans, and exercise logs. Importing an account backup back into the app is not available yet, so keep this file as a personal record before clearing local data or changing devices.
            </p>

            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="h-11 w-full rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] px-4 text-sm font-medium text-[#fb7185] transition-colors duration-150 hover:bg-[#f43f5e]/20"
              >
                Clear local data
              </button>
            ) : (
              <div
                role="alertdialog"
                aria-label="Confirm clearing local data"
                className="space-y-3 rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-3"
              >
                <div className="space-y-1.5">
                  <p className="text-xs font-semibold text-[#f0efe9]">
                    Clear this account&apos;s local data?
                  </p>
                  {userEmail && (
                    <p className="font-mono-tabular text-[11px] text-[#a8a59e]">
                      Account: {userEmail}
                    </p>
                  )}
                  <p className="text-xs text-[#f0efe9]">
                    This removes only this account&apos;s active and archived plans, setup answers, workout history, recorded sets, weights, reps, and pending or failed sync changes from this browser on this device.
                  </p>
                  <p className="text-xs text-[#fbbf24]">
                    Device-only workout history and unsynced changes may be permanently lost.
                  </p>
                  <p className="text-xs text-[#a8a59e]">
                    Your account and existing cloud records will not be deleted.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void resetLocalWorkspace()}
                    className="h-9 rounded-lg bg-[#fb7185] px-3 text-xs font-semibold text-[#10100f]"
                  >
                    Delete local data
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="raised-control h-9 rounded-lg px-3 text-xs text-[#a8a59e]"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </section>

          {isSupabaseConfigured() && (
            <section className="surface-card space-y-3 rounded-[14px] p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[#f0efe9]">Account &amp; Pro Cloud</h2>
                {userEmail && (
                  <span className="font-mono-tabular text-xs text-[#78756e]">{userEmail}</span>
                )}
              </div>

              {settingsMsg && (
                <p className="rounded-lg border border-white/[0.08] bg-[#121110] p-3 text-xs text-[#fbbf24]">
                  {settingsMsg}
                </p>
              )}

              {pendingRestoreConfirm && (
                <div
                  role="alert"
                  className="space-y-2 rounded-lg border border-[#f59e0b]/35 bg-[#f59e0b]/[0.08] p-3 text-xs text-[#f0efe9]"
                >
                  <p>{pendingRestoreConfirm.message}</p>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={restoreBusy}
                      onClick={() => {
                        cancelPendingRestore();
                        setPendingRestoreConfirm(null);
                        setSettingsMsg('Restore canceled. Local data was preserved.');
                      }}
                      className="raised-control h-9 rounded-[10px] px-3 text-xs font-medium text-[#f0efe9] disabled:opacity-50"
                    >
                      Keep Local Data
                    </button>
                    <button
                      type="button"
                      disabled={restoreBusy}
                      onClick={() => {
                        const token = pendingRestoreConfirm.confirmationToken;
                        setRestoreBusy(true);
                        void restoreFromCloud({ confirmationToken: token })
                          .then((res) => {
                            if (res.status === 'committed_account_changed') return;
                            if (res.status === 'restored') {
                              setPendingRestoreConfirm(null);
                              setSettingsMsg('Restored latest plans from cloud backup.');
                            } else if (res.status === 'needs_confirmation') {
                              setPendingRestoreConfirm({
                                reason: res.reason,
                                message: res.message,
                                confirmationToken: res.confirmationToken,
                              });
                              setSettingsMsg(null);
                            } else {
                              setPendingRestoreConfirm(null);
                              setSettingsMsg(res.message);
                            }
                          })
                          .finally(() => setRestoreBusy(false));
                      }}
                      className="h-9 rounded-[10px] border border-[#fb7185]/40 bg-[#f43f5e]/[0.16] px-3 text-xs font-semibold text-[#fb7185] disabled:opacity-50"
                    >
                      Overwrite Local Data
                    </button>
                  </div>
                </div>
              )}

              {userId ? (
                <div className="space-y-2">
                  {tierStatus === 'pro_active' && (
                    <>
                      <p className="font-mono-tabular text-xs text-[#34d399]">
                        {candidateEntitlement
                          ? `${candidateEntitlement.remainingPlans} AI plan${candidateEntitlement.remainingPlans === 1 ? '' : 's'} remaining`
                          : <>Pro Active · {quotaStatus?.remaining_plans ?? 3} of 3 AI plans remaining this cycle</>}
                      </p>
                      {syncBadgeState === 'conflict_local_cloud' && (
                        <p
                          role="status"
                          className="rounded-lg border border-[#f59e0b]/35 bg-[#f59e0b]/[0.08] p-3 text-xs leading-relaxed text-[#fbbf24]"
                        >
                          This device and your cloud backup contain different workout data. Your local plans and logs were kept. Continue using this device or tap Restore from Cloud to review and confirm replacing local data.
                        </p>
                      )}
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={syncBadgeState === 'conflict_local_cloud'}
                          onClick={() =>
                            void syncNow().then((res) => {
                              if (!res) {
                                setSettingsMsg('No pending plan changes to sync.');
                              } else if (res.state === 'canceled') {
                                return;
                              } else if (res.state === 'backed_up') {
                                setSettingsMsg('Your plans and profile are backed up. Exercise logs remain on this device.');
                              } else if (res.state === 'local_only' || res.state === 'nothing_to_sync') {
                                setSettingsMsg('Saved on this device only. No cloud backup was uploaded.');
                              } else if (res.state === 'sync_failed') {
                                setSettingsMsg('Some cloud updates failed. Your local plans and logs were kept on this device.');
                              } else if (res.state === 'pending_sync') {
                                setSettingsMsg('Changes are saved on this device and waiting to back up.');
                              } else if (res.state === 'conflict_local_cloud') {
                                setSettingsMsg('Your device and cloud backup differ. Review Restore from Cloud before syncing.');
                              } else if (res.state === 'restored_from_cloud') {
                                setSettingsMsg('Restored latest plans from cloud backup.');
                              } else if (res.state === 'paused_needs_reauth') {
                                setSettingsMsg('Please sign in again to resume cloud backup.');
                              } else if (res.state === 'paused_pro_lapsed') {
                                setSettingsMsg('Cloud backup is paused. Renew Pro to sync and restore.');
                              }
                            })
                          }
                          className="raised-control h-10 rounded-[10px] px-3 text-xs font-medium text-[#f0efe9] hover:border-white/20 disabled:opacity-50"
                        >
                          Sync now
                        </button>
                        <button
                          type="button"
                          disabled={restoreBusy}
                          onClick={() => {
                            setRestoreBusy(true);
                            void restoreFromCloud()
                              .then((res) => {
                                if (res.status === 'committed_account_changed') return;
                                if (res.status === 'restored') {
                                  setPendingRestoreConfirm(null);
                                  setSettingsMsg('Restored latest plans from cloud backup.');
                                } else if (res.status === 'needs_confirmation') {
                                  setPendingRestoreConfirm({
                                    reason: res.reason,
                                    message: res.message,
                                    confirmationToken: res.confirmationToken,
                                  });
                                  setSettingsMsg(null);
                                } else {
                                  setPendingRestoreConfirm(null);
                                  setSettingsMsg(res.message);
                                }
                              })
                              .finally(() => setRestoreBusy(false));
                          }}
                          className="raised-control h-10 rounded-[10px] px-3 text-xs font-medium text-[#f0efe9] hover:border-white/20 disabled:opacity-50"
                        >
                          Restore from Cloud
                        </button>
                      </div>
                    </>
                  )}

                  {!candidateEntitlement && tierStatus === 'pro_canceled' && (
                    <button
                      type="button"
                      onClick={() => navigate('/pro')}
                      className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
                    >
                      Renew Pro to Sync &amp; Restore
                    </button>
                  )}

                  {!candidateEntitlement && (tierStatus === 'free' || tierStatus === 'pro_unpaid') && (
                    <button
                      type="button"
                      onClick={() => navigate('/pro')}
                      className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] hover:bg-[#fbbf24]"
                    >
                      Upgrade to Block12 Pro
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={Boolean(candidateEntitlement && (!candidateEntitlement.config.onOpenPortal ||
                      candidateEntitlement.config.isOffline?.() || !navigator.onLine))}
                    onClick={() =>
                      void (candidateEntitlement
                        ? candidateEntitlement.config.onOpenPortal?.()
                        : openCustomerPortal())?.catch((err) =>
                        setSettingsMsg(err instanceof Error ? err.message : 'Unable to open billing portal.')
                      )
                    }
                    className="raised-control h-10 w-full rounded-[10px] px-4 text-xs font-medium text-[#f0efe9] hover:border-white/20"
                  >
                    Manage Subscription (Stripe Portal)
                  </button>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSignOutError(null);
                        void handleSignOut()
                          .then((res) => {
                            if (res.signedOut) return;
                            if (res.error) {
                              setSignOutError(res.error);
                            } else if ((res.pendingCount ?? 0) > 0) {
                              setShowSignOutGuard(true);
                            } else {
                              setSignOutError('Unable to sign out right now. Please try again.');
                            }
                          })
                          .catch((err) => {
                            setSignOutError(
                              err instanceof Error
                                ? err.message
                                : 'Unable to sign out right now. Please try again.'
                            );
                          });
                      }}
                      className="raised-control h-10 rounded-[10px] px-3 text-xs font-medium text-[#a8a59e] hover:text-[#f0efe9]"
                    >
                      Sign Out
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate('/delete-account')}
                      className="h-10 rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] px-3 text-xs font-medium text-[#fb7185]"
                    >
                      Delete Account
                    </button>
                  </div>
                  {signOutError && (
                    <p
                      role="alert"
                      className="rounded-[10px] border border-[#fb7185]/30 bg-[#f43f5e]/[0.12] p-2.5 text-xs text-[#fb7185]"
                    >
                      {signOutError}
                    </p>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => navigate('/auth')}
                  className="h-11 w-full rounded-[10px] bg-[#f59e0b] px-4 text-sm font-semibold text-[#10100f] transition-colors duration-150 hover:bg-[#fbbf24]"
                >
                  Sign In / Create Account
                </button>
              )}

              <button
                type="button"
                onClick={async () => {
                  const text = formatSupportDiagnostics({
                    tierStatus,
                    syncBadgeState,
                    lastRequestId,
                  });
                  try {
                    await navigator.clipboard.writeText(text);
                    setSettingsMsg('Copied non-PII support diagnostics to clipboard.');
                  } catch {
                    setSettingsMsg('Could not copy diagnostics. Check clipboard permissions and try again.');
                  }
                }}
                className="h-9 w-full rounded-lg border border-white/[0.06] bg-[#121110] px-4 text-xs text-[#78756e] hover:text-[#a8a59e]"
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
            setSignOutError(null);
            try {
              const res = await handleSignOut({ syncFirst: true, force: true });
              if (res.signedOut) {
                setShowSignOutGuard(false);
                return;
              }
              setSignOutError(
                res.error ?? 'Unable to sign out right now. Your local data was kept.'
              );
            } catch (err) {
              setSignOutError(
                err instanceof Error
                  ? err.message
                  : 'Unable to sign out right now. Your local data was kept.'
              );
            }
            setShowSignOutGuard(false);
          }}
          onForceSignOut={async () => {
            setSignOutError(null);
            try {
              const res = await handleSignOut({ force: true });
              if (res.signedOut) {
                setShowSignOutGuard(false);
                return;
              }
              setSignOutError(
                res.error ?? 'Unable to sign out right now. Your local data was kept.'
              );
            } catch (err) {
              setSignOutError(
                err instanceof Error
                  ? err.message
                  : 'Unable to sign out right now. Your local data was kept.'
              );
            }
            setShowSignOutGuard(false);
          }}
        />
      )}

      {calOpen && schedule && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Workout schedule calendar"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setCalOpen(false);
              return;
            }
            if (event.key !== 'Tab') return;
            const controls = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled');
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (event.target === (event.shiftKey ? first : last)) {
              event.preventDefault();
              (event.shiftKey ? last : first).focus();
            }
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setCalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-3 sm:items-center"
        >
          <div className="surface-card max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-[14px] p-4 shadow-2xl">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() =>
                  setCalMonth(new Date(calYear, calMonthIdx - 1, 1))
                }
                className="raised-control inline-flex h-8 w-8 items-center justify-center rounded-lg text-base text-[#a8a59e] hover:text-[#f0efe9]"
              >
                ‹
              </button>
              <h2 className="flex-1 text-center text-sm font-semibold text-[#f0efe9]">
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
                className="raised-control inline-flex h-8 w-8 items-center justify-center rounded-lg text-base text-[#a8a59e] hover:text-[#f0efe9]"
              >
                ›
              </button>
              <button
                type="button"
                ref={calendarClose}
                aria-label="Close calendar"
                onClick={() => setCalOpen(false)}
                className="raised-control inline-flex h-8 w-8 items-center justify-center rounded-lg text-xs text-[#a8a59e] hover:text-[#f0efe9]"
              >
                ✕
              </button>
            </div>

            <p className="font-mono-tabular text-center text-xs text-[#78756e]">
              {schedule.completedCount} / {schedule.total} workouts completed
              {nextUpText ? ` · ${nextUpText}` : ''}
            </p>

            <div className="font-mono-tabular grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-[#78756e]">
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
                    className={`font-mono-tabular flex h-11 flex-col items-center justify-between rounded-lg border p-1 text-xs transition-colors duration-150 ${
                      hasDone
                        ? 'border-[#34d399]/40 bg-[#10b981]/[0.14] text-[#34d399]'
                        : items.length > 0
                          ? 'border-[#f59e0b]/35 bg-[#f59e0b]/[0.14] text-[#fbbf24]'
                          : 'border-white/[0.06] bg-[#121110] text-[#a8a59e] hover:border-white/15'
                    } ${isToday ? 'ring-1 ring-inset ring-[#f0efe9]' : ''} ${
                      isSelected ? 'outline-2 outline-offset-1 outline-[#fbbf24]' : ''
                    }`}
                  >
                    <span className="leading-none">{dayNum}</span>
                    {tag && (
                      <span className="text-[10px] font-medium leading-none whitespace-nowrap">
                        {tag}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-center gap-4 pt-1 text-[11px] text-[#78756e]">
              <span className="inline-flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[#34d399]" />
                Completed
              </span>
              <span className="inline-flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[#f59e0b]" />
                Planned
              </span>
              <span className="inline-flex items-center gap-2">
                <span className="h-2 w-2 rounded-full ring-2 ring-inset ring-[#f0efe9]" />
                Today
              </span>
            </div>

            {!schedule.hasAnyCompleted && (
              <div className="flex items-center justify-between gap-2 rounded-[10px] border border-white/[0.06] bg-[#121110] px-3 py-2 text-xs">
                <label htmlFor="program-start-date" className="text-[#a8a59e]">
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
                  className="font-mono-tabular rounded-lg border border-white/[0.08] bg-[#21201d] px-2 py-1 text-xs text-[#f0efe9]"
                />
              </div>
            )}

            <div className="space-y-2 border-t border-white/[0.06] pt-3">
              <p className="text-xs font-semibold text-[#f0efe9]">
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
                      className={`flex items-center justify-between gap-3 rounded-[10px] border border-l-4 border-white/[0.06] bg-[#121110] p-3 ${
                        item.status === 'done'
                          ? 'border-l-[#34d399]'
                          : 'border-l-[#f59e0b]'
                      }`}
                    >
                      <div>
                        <p className="text-sm font-medium text-[#f0efe9]">
                          {item.status === 'done' ? '✓ ' : ''}Day {item.dayNumber} ·{' '}
                          {item.session.focusLabel}
                        </p>
                        <p className="font-mono-tabular text-xs text-[#78756e]">
                          Week {item.weekNumber} ·{' '}
                          {item.status === 'done' ? 'Completed' : 'Planned'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedWeek(item.weekNumber);
                          setSelectedDay(item.dayNumber);
                          if (activePlan) {
                            persistSession(
                              activePlan.id,
                              item.weekNumber,
                              item.dayNumber
                            );
                          }
                          setCalOpen(false);
                        }}
                        className="raised-control shrink-0 rounded-lg px-3 py-1 text-xs font-medium text-[#fbbf24] hover:border-amber-500/35"
                      >
                        Open
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-[#78756e]">No workout on this day.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {showTimerBar && (
        <div
          role="region"
          aria-label="Rest timer"
          className="safe-bottom-bar fixed inset-x-0 bottom-0 z-40 border-t border-white/[0.08] bg-[#171614]/95 backdrop-blur-md"
        >
          <div className="mx-auto max-w-md space-y-2 px-5 pt-3">
            <div className="h-[3px] w-full overflow-hidden rounded-full bg-[#21201d]">
              <div
                className={`h-full rounded-full transition-[width,background-color] duration-300 ${
                  restTimer.completed
                    ? 'bg-[#34d399]'
                    : restTimer.running
                      ? 'bg-[#f59e0b]'
                      : 'bg-[#78756e]'
                }`}
                style={{
                  width: `${
                    restTimer.totalSeconds > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (displayRemainingSeconds / restTimer.totalSeconds) * 100
                          )
                        )
                      : 0
                  }%`,
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 max-[380px]:flex-col">
              <div className="min-w-0 max-[380px]:flex max-[380px]:w-full max-[380px]:items-center max-[380px]:gap-2">
                <p
                  className={`font-mono-tabular text-lg font-semibold leading-none ${
                    restTimer.completed
                      ? 'text-[#34d399]'
                      : restTimer.running
                        ? 'text-[#fbbf24]'
                        : 'text-[#f0efe9]'
                  }`}
                >
                  {formatTimerSeconds(displayRemainingSeconds)}
                </p>
                <p className="mt-1 truncate text-xs text-[#a8a59e]">
                  {restTimer.completed
                    ? `Rest complete · ${restTimer.exerciseName}`
                    : restTimer.running
                      ? `Rest · ${restTimer.exerciseName}`
                      : `Rest timer · ${restTimer.exerciseName}`}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1 max-[380px]:w-full max-[380px]:justify-between">
                <button
                  type="button"
                  aria-label={timerMuted ? 'Unmute timer sound' : 'Mute timer sound'}
                  aria-pressed={timerMuted}
                  title={timerMuted ? 'Sound off' : 'Sound on'}
                  onClick={() => {
                    if (timerMuted) unlockTimerAudio();
                    const nextMuted = !timerMutedRef.current;
                    timerMutedRef.current = nextMuted;
                    setTimerMuted(nextMuted);
                    if (restoringTimerRef.current) {
                      restoringTimerRef.current.muted = nextMuted;
                      return;
                    }
                    if (activePlan && activeScope) {
                      persistTimerRecord(
                        activeScope,
                        activePlan.id,
                        restTimerRef.current,
                        nextMuted
                      );
                    }
                  }}
                  className={`raised-control inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors duration-150 ${
                    timerMuted ? 'text-[#78756e]' : 'text-[#fbbf24]'
                  }`}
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
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    {timerMuted ? (
                      <>
                        <line x1="22" x2="16" y1="9" y2="15" />
                        <line x1="16" x2="22" y1="9" y2="15" />
                      </>
                    ) : (
                      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    )}
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    unlockTimerAudio();
                    const now = Date.now();
                    applyTimerState((prev) => {
                      const currentRemMs = getRemainingMs(prev, now);
                      if (!prev.running && !prev.paused) {
                        const nextTotal = Math.max(15, prev.totalSeconds - 15);
                        return {
                          ...prev,
                          totalSeconds: nextTotal,
                          remainingMs: nextTotal * 1000,
                          endsAt: null,
                          completed: false,
                        };
                      }
                      const nextRemMs = Math.max(0, currentRemMs - 15_000);
                      if (nextRemMs === 0) {
                        return {
                          ...prev,
                          remainingMs: 0,
                          endsAt: null,
                          running: false,
                          paused: false,
                          completed: true,
                          completionId: prev.completionId + 1,
                        };
                      }
                      return {
                        ...prev,
                        remainingMs: nextRemMs,
                        endsAt: prev.running ? now + nextRemMs : null,
                        completed: false,
                      };
                    });
                  }}
                  className="raised-control font-mono-tabular h-8 rounded-lg px-2 text-xs font-medium text-[#a8a59e] hover:text-[#f0efe9]"
                >
                  -15s
                </button>
                <button
                  type="button"
                  onClick={() => {
                    unlockTimerAudio();
                    const now = Date.now();
                    applyTimerState((prev) => {
                      const currentRemMs = getRemainingMs(prev, now);
                      if (!prev.running && !prev.paused) {
                        const nextTotal = prev.totalSeconds + 15;
                        return {
                          ...prev,
                          totalSeconds: nextTotal,
                          remainingMs: nextTotal * 1000,
                          endsAt: null,
                          completed: false,
                        };
                      }
                      const nextRemMs = currentRemMs + 15_000;
                      return {
                        ...prev,
                        remainingMs: nextRemMs,
                        endsAt: prev.running ? now + nextRemMs : null,
                        completed: false,
                      };
                    });
                  }}
                  className="raised-control font-mono-tabular h-8 rounded-lg px-2 text-xs font-medium text-[#a8a59e] hover:text-[#f0efe9]"
                >
                  +15s
                </button>
                <button
                  type="button"
                  onClick={() => {
                    unlockTimerAudio();
                    const now = Date.now();
                    applyTimerState((prev) => {
                      if (prev.running) {
                        const remainingMs = getRemainingMs(prev, now);
                        return {
                          ...prev,
                          remainingMs,
                          endsAt: null,
                          running: false,
                          paused: remainingMs > 0,
                          completed: remainingMs === 0,
                          completionId:
                            remainingMs === 0 ? prev.completionId + 1 : prev.completionId,
                        };
                      }
                      if (prev.completed || prev.remainingMs <= 0) {
                        const durationMs = prev.totalSeconds * 1000;
                        return {
                          ...prev,
                          remainingMs: durationMs,
                          endsAt: now + durationMs,
                          running: true,
                          paused: false,
                          completed: false,
                        };
                      }
                      return {
                        ...prev,
                        endsAt: now + prev.remainingMs,
                        running: true,
                        paused: false,
                        completed: false,
                      };
                    });
                  }}
                  className="h-8 rounded-lg bg-[#f59e0b] px-3 text-xs font-semibold text-[#10100f] hover:bg-[#fbbf24]"
                >
                  {restTimer.running
                    ? 'Pause'
                    : restTimer.paused
                      ? 'Resume'
                      : 'Start'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    applyTimerState((prev) => ({
                      ...prev,
                      remainingMs: prev.totalSeconds * 1000,
                      endsAt: null,
                      running: false,
                      paused: false,
                      completed: false,
                    }))
                  }
                  className="raised-control h-8 rounded-lg px-2 text-xs font-medium text-[#a8a59e] hover:text-[#f0efe9]"
                >
                  Reset
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
};
