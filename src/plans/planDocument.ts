import { z } from 'zod';
import {
  IntakeSchema,
  PROGRAM_WEEKS,
  SCHEMA_VERSION,
  type Blueprint,
  type Intake,
} from '@block12/plan-schema';

export const PlanOriginSchema = z.enum(['free_copy_paste', 'pro_ai']);
export const PlanStatusSchema = z.enum(['active', 'archived']);

export const PlanExerciseSchema = z.object({
  exerciseId: z.string().uuid(),
  name: z.string(),
  sets: z.number().int().min(1).max(8),
  repRange: z.string(),
  restSeconds: z.number().int().min(30).max(300),
  progressionNote: z.string(),
});

export const PlanSessionSchema = z.object({
  sessionId: z.string().uuid(),
  dayNumber: z.number().int().min(1).max(6),
  focusLabel: z.string(),
  exercises: z.array(PlanExerciseSchema).min(1),
});

export const PlanWeekSchema = z.object({
  weekNumber: z.number().int().min(1).max(PROGRAM_WEEKS),
  phaseName: z.string(),
  sessions: z.array(PlanSessionSchema).min(3).max(6),
});

export const PlanDocumentSchema = z.object({
  id: z.string().uuid(),
  schemaVersion: z.literal(SCHEMA_VERSION),
  origin: PlanOriginSchema,
  status: PlanStatusSchema,
  syncVersion: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  activatedAt: z.string().datetime(),
  programName: z.string(),
  intake: IntakeSchema,
  weeks: z.array(PlanWeekSchema).length(PROGRAM_WEEKS).refine(
    (weeks) => weeks.every((week, index) => week.weekNumber === index + 1),
    'Program weeks must be consecutive and start at week 1.'
  ),
});

export type PlanOrigin = z.infer<typeof PlanOriginSchema>;
export type PlanStatus = z.infer<typeof PlanStatusSchema>;
export type PlanExercise = z.infer<typeof PlanExerciseSchema>;
export type PlanSession = z.infer<typeof PlanSessionSchema>;
export type PlanWeek = z.infer<typeof PlanWeekSchema>;
export type PlanDocument = z.infer<typeof PlanDocumentSchema>;

export function stampBlueprintToPlanDocument(
  blueprint: Blueprint,
  intake: Intake,
  origin: PlanOrigin,
  nowIso: string = new Date().toISOString()
): PlanDocument {
  const weeks: PlanWeek[] = [];

  for (const phase of blueprint.phases) {
    for (let weekNumber = phase.startWeek; weekNumber <= phase.endWeek; weekNumber++) {
      const sessions: PlanSession[] = phase.sessions.map((session) => ({
        sessionId: crypto.randomUUID(),
        dayNumber: session.dayNumber,
        focusLabel: session.focusLabel,
        exercises: session.exercises.map((exercise) => ({
          exerciseId: crypto.randomUUID(),
          name: exercise.name,
          sets: exercise.sets,
          repRange: exercise.repRange,
          restSeconds: exercise.restSeconds,
          progressionNote: exercise.progressionNote,
        })),
      }));

      weeks.push({
        weekNumber,
        phaseName: phase.phaseName,
        sessions,
      });
    }
  }

  return PlanDocumentSchema.parse({
    id: crypto.randomUUID(),
    schemaVersion: SCHEMA_VERSION,
    origin,
    status: 'active',
    syncVersion: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    activatedAt: nowIso,
    programName: blueprint.programName,
    intake,
    weeks,
  });
}

const MS_PER_WEEK = 7 * 86_400_000;

/** Keep the final week selected after the program ends. */
export function computeProgramWeek(
  activatedAtIso: string,
  nowMs: number = Date.now()
): number {
  const activatedMs = Date.parse(activatedAtIso);
  if (!Number.isFinite(activatedMs)) {
    return 1;
  }
  const elapsedWeeks = Math.floor((nowMs - activatedMs) / MS_PER_WEEK) + 1;
  return Math.min(PROGRAM_WEEKS, Math.max(1, elapsedWeeks));
}
