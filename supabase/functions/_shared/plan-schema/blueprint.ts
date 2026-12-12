import { z } from 'zod';
import type { Intake } from './intake.ts';

export const PROGRAM_WEEKS = 4;

export const ExerciseTemplateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  sets: z.number().int().min(1).max(8),
  repRange: z.string().trim().min(1).max(24),
  restSeconds: z.number().int().min(30).max(300),
  progressionNote: z.string().trim().min(5).max(200),
});

export const SessionTemplateSchema = z.object({
  dayNumber: z.number().int().min(1).max(6),
  focusLabel: z.string().trim().min(2).max(60),
  exercises: z.array(ExerciseTemplateSchema).min(1).max(10),
});

export const PhaseTemplateSchema = z.object({
  startWeek: z.number().int().min(1).max(PROGRAM_WEEKS),
  endWeek: z.number().int().min(1).max(PROGRAM_WEEKS),
  phaseName: z.string().trim().min(2).max(60),
  sessions: z.array(SessionTemplateSchema).min(3).max(6),
});

export const BlueprintSchema = z.object({
  programName: z.string().trim().min(3).max(80),
  phases: z.array(PhaseTemplateSchema).min(2).max(3),
});

export type ExerciseTemplate = z.infer<typeof ExerciseTemplateSchema>;
export type SessionTemplate = z.infer<typeof SessionTemplateSchema>;
export type PhaseTemplate = z.infer<typeof PhaseTemplateSchema>;
export type Blueprint = z.infer<typeof BlueprintSchema>;

export type BlueprintValidationResult =
  | { ok: true }
  | { ok: false; reasons: string[] };

const STRIPPED_KEYS = new Set([
  '$schema',
  'additionalProperties',
  'propertyNames',
  'default',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'pattern',
  'format',
]);

function transformSchemaNode(
  node: unknown,
  defs: Record<string, unknown>
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => transformSchemaNode(item, defs));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }

  const record = node as Record<string, unknown>;
  if (typeof record['$ref'] === 'string') {
    const refName = record['$ref'].replace(/^#\/(?:\$defs|definitions)\//, '');
    const target = defs[refName];
    if (target) {
      return transformSchemaNode(target, defs);
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (STRIPPED_KEYS.has(key) || key === '$defs' || key === 'definitions') {
      continue;
    }
    out[key] = transformSchemaNode(value, defs);
  }
  return out;
}

/** Converts BlueprintSchema into a Gemini-compatible JSON Schema with Draft 2020-12 keywords stripped. */
export function normalizeBlueprintJsonSchema(): Record<string, unknown> {
  const raw = z.toJSONSchema(BlueprintSchema) as Record<string, unknown>;
  const defs = (raw['$defs'] ?? raw['definitions'] ?? {}) as Record<string, unknown>;
  return transformSchemaNode(raw, defs) as Record<string, unknown>;
}

/** Validates 4-week phase contiguity, weekly session counts, and duration calibration bounds. */
export function validateBlueprintInvariants(
  blueprint: Blueprint,
  intake: Intake
): BlueprintValidationResult {
  const reasons: string[] = [];
  const { phases } = blueprint;

  if (phases[0]?.startWeek !== 1) {
    reasons.push('Phase 1 must start on Week 1.');
  }
  if (phases[phases.length - 1]?.endWeek !== PROGRAM_WEEKS) {
    reasons.push(`The final phase must end on Week ${PROGRAM_WEEKS}.`);
  }

  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i];
    if (phase.startWeek > phase.endWeek) {
      reasons.push(`Phase "${phase.phaseName}" has startWeek > endWeek.`);
    }
    if (i > 0 && phases[i - 1].endWeek + 1 !== phase.startWeek) {
      reasons.push(
        `Phase "${phase.phaseName}" must start immediately after Phase ${i} ends (no gaps or overlaps).`
      );
    }
    if (phase.sessions.length !== intake.trainingDaysPerWeek) {
      reasons.push(
        `Phase "${phase.phaseName}" must contain ${intake.trainingDaysPerWeek} sessions per week.`
      );
    }

    phase.sessions.forEach((session, idx) => {
      const expectedDay = idx + 1;
      if (session.dayNumber !== expectedDay) {
        reasons.push(
          `Phase "${phase.phaseName}" session ${expectedDay} must have dayNumber ${expectedDay}.`
        );
      }

      const exerciseCount = session.exercises.length;
      const totalSets = session.exercises.reduce((sum, ex) => sum + ex.sets, 0);

      if (intake.sessionLengthMinutes === 30) {
        if (exerciseCount < 2 || exerciseCount > 5) {
          reasons.push(
            `30-minute session "${session.focusLabel}" must include 2 to 5 exercises (found ${exerciseCount}).`
          );
        }
        if (totalSets < 6 || totalSets > 15) {
          reasons.push(
            `30-minute session "${session.focusLabel}" must total 6 to 15 sets (found ${totalSets}).`
          );
        }
      } else if (intake.sessionLengthMinutes === 60) {
        if (exerciseCount < 4 || exerciseCount > 8) {
          reasons.push(
            `60-minute session "${session.focusLabel}" must include 4 to 8 exercises (found ${exerciseCount}).`
          );
        }
        if (totalSets < 12 || totalSets > 26) {
          reasons.push(
            `60-minute session "${session.focusLabel}" must total 12 to 26 sets (found ${totalSets}).`
          );
        }
      } else {
        if (exerciseCount < 4 || exerciseCount > 10) {
          reasons.push(
            `60+ minute session "${session.focusLabel}" must include 4 to 10 exercises (found ${exerciseCount}).`
          );
        }
        if (totalSets < 12 || totalSets > 35) {
          reasons.push(
            `60+ minute session "${session.focusLabel}" must total 12 to 35 sets (found ${totalSets}).`
          );
        }
      }
    });
  }

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
