import type { PlanDocument, PlanSession } from './planDocument.ts';
import type { ExerciseLogRecord } from '../services/localWorkspace.ts';

export interface ScheduledWorkoutItem {
  weekNumber: number;
  dayNumber: number;
  programNum: number;
  dayOffset: number;
  session: PlanSession;
  status: 'done' | 'planned';
  date: string;
}

export interface WorkoutSchedule {
  byDate: Record<string, ScheduledWorkoutItem[]>;
  completedCount: number;
  total: number;
  nextUp: ScheduledWorkoutItem | null;
  hasAnyCompleted: boolean;
}

export function fmtDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function todayStr(now: Date = new Date()): string {
  return fmtDate(now);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function daysBetween(a: Date, b: Date): number {
  const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((utcB - utcA) / 86_400_000);
}

function getCompletionDate(
  weekNumber: number,
  session: PlanSession,
  logMap: Map<string, ExerciseLogRecord>
): string | null {
  if (session.exercises.length === 0) return null;
  let latestIso = '';

  for (const ex of session.exercises) {
    const rec = logMap.get(`${weekNumber}:${ex.exerciseId}`);
    if (!rec) return null;
    for (let i = 0; i < ex.sets; i++) {
      const entry = rec.sets[i];
      if (!entry?.weight.trim() || !entry?.reps.trim()) {
        return null;
      }
    }
    if (rec.updatedAt > latestIso) {
      latestIso = rec.updatedAt;
    }
  }

  return latestIso ? fmtDate(new Date(latestIso)) : todayStr();
}

/** Projects completed sessions onto completion dates and future workouts onto calendar dates. */
export function buildWorkoutSchedule(
  plan: PlanDocument,
  logs: ExerciseLogRecord[],
  startDateStr?: string,
  todayOverride?: string
): WorkoutSchedule {
  const today = todayOverride ?? todayStr();
  const todayDate = parseDate(today);
  const logMap = new Map<string, ExerciseLogRecord>();
  for (const log of logs) {
    logMap.set(`${log.weekNumber}:${log.exerciseId}`, log);
  }

  interface ProgramEntry {
    weekNumber: number;
    dayNumber: number;
    programNum: number;
    dayOffset: number;
    session: PlanSession;
    completedDate: string | null;
  }

  const allEntries: ProgramEntry[] = [];
  let seq = 0;
  for (const wk of plan.weeks) {
    const sessionsPerWeek = Math.max(1, wk.sessions.length);
    for (let i = 0; i < wk.sessions.length; i++) {
      const session = wk.sessions[i];
      seq++;
      const dayOffset =
        (wk.weekNumber - 1) * 7 + Math.round((i * 7) / sessionsPerWeek);
      allEntries.push({
        weekNumber: wk.weekNumber,
        dayNumber: session.dayNumber,
        programNum: seq,
        dayOffset,
        session,
        completedDate: getCompletionDate(wk.weekNumber, session, logMap),
      });
    }
  }

  const byDate: Record<string, ScheduledWorkoutItem[]> = {};
  const addItem = (date: string, item: ScheduledWorkoutItem) => {
    if (!byDate[date]) byDate[date] = [];
    byDate[date].push(item);
  };

  const completed = allEntries.filter((e) => e.completedDate !== null);
  for (const entry of completed) {
    const date = entry.completedDate!;
    addItem(date, {
      weekNumber: entry.weekNumber,
      dayNumber: entry.dayNumber,
      programNum: entry.programNum,
      dayOffset: entry.dayOffset,
      session: entry.session,
      status: 'done',
      date,
    });
  }

  let anchorDate: Date;
  let anchorOffset: number;
  let anchorProgramNum: number;

  if (completed.length > 0) {
    const lastCompleted = completed.reduce((a, b) => {
      if (b.completedDate! > a.completedDate!) return b;
      if (b.completedDate! === a.completedDate! && b.programNum > a.programNum) return b;
      return a;
    });
    anchorDate = parseDate(lastCompleted.completedDate!);
    anchorOffset = lastCompleted.dayOffset;
    anchorProgramNum = lastCompleted.programNum;
  } else {
    anchorDate = parseDate(startDateStr || today);
    anchorOffset = 0;
    anchorProgramNum = 0;
  }

  const upcoming = allEntries.filter(
    (e) => e.programNum > anchorProgramNum && e.completedDate === null
  );

  let nextUp: ScheduledWorkoutItem | null = null;
  if (upcoming.length > 0) {
    const firstDate = addDays(anchorDate, upcoming[0].dayOffset - anchorOffset);
    const shift = firstDate < todayDate ? daysBetween(firstDate, todayDate) : 0;

    for (const entry of upcoming) {
      const date = fmtDate(
        addDays(anchorDate, entry.dayOffset - anchorOffset + shift)
      );
      const item: ScheduledWorkoutItem = {
        weekNumber: entry.weekNumber,
        dayNumber: entry.dayNumber,
        programNum: entry.programNum,
        dayOffset: entry.dayOffset,
        session: entry.session,
        status: 'planned',
        date,
      };
      addItem(date, item);
      if (!nextUp) {
        nextUp = item;
      }
    }
  }

  return {
    byDate,
    completedCount: completed.length,
    total: allEntries.length,
    nextUp,
    hasAnyCompleted: completed.length > 0,
  };
}
