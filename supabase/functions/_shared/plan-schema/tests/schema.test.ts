import { describe, expect, it } from 'vitest';
import {
  IntakeSchema,
  BlueprintSchema,
  MAX_FREE_IMPORT_BYTES,
  MAX_INJURIES_CHARS,
  SCHEMA_VERSION,
  cmToFeetInches,
  feetInchesToCm,
  kgToLbs,
  lbsToKg,
  normalizeBlueprintJsonSchema,
  validateBlueprintInvariants,
  type Blueprint,
  type Intake,
} from '@block12/plan-schema';

function makeValidIntake(overrides: Partial<Intake> = {}): Intake {
  return {
    biologicalSex: 'male',
    heightCm: 178,
    weightKg: 80,
    displayUnits: 'imperial',
    primaryGoal: 'muscle_gain',
    experienceLevel: 'intermediate',
    liftingStyle: 'bodybuilding',
    trainingDaysPerWeek: 3,
    sessionLengthMinutes: 30,
    equipment: ['dumbbells', 'bench'],
    injuries: 'none',
    ...overrides,
  };
}

function makeValidBlueprint(days: number = 3, sessionMins: 30 | 60 = 30): Blueprint {
  const exCount = sessionMins === 30 ? 3 : 5;
  const sets = sessionMins === 30 ? 3 : 4;
  const makeSessions = () =>
    Array.from({ length: days }, (_, idx) => ({
      dayNumber: idx + 1,
      focusLabel: `Day ${idx + 1} Focus`,
      exercises: Array.from({ length: exCount }, (__, exIdx) => ({
        name: `Exercise ${exIdx + 1}`,
        sets,
        repRange: '8-12',
        restSeconds: 90,
        progressionNote: 'Add weight once you hit 12 reps on all sets.',
      })),
    }));

  return {
    programName: 'Block12 Base Program',
    phases: [
      { startWeek: 1, endWeek: 4, phaseName: 'Accumulation', sessions: makeSessions() },
      { startWeek: 5, endWeek: 8, phaseName: 'Intensification', sessions: makeSessions() },
      { startWeek: 9, endWeek: 12, phaseName: 'Peak', sessions: makeSessions() },
    ],
  };
}

describe('shared plan schema', () => {
  it('exports expected constants and validates unit conversions', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(MAX_FREE_IMPORT_BYTES).toBe(102400);
    expect(MAX_INJURIES_CHARS).toBe(300);

    expect(feetInchesToCm(5, 10)).toBe(178);
    expect(cmToFeetInches(178)).toEqual({ feet: 5, inches: 10 });
    expect(cmToFeetInches(182.8)).toEqual({ feet: 6, inches: 0 });
    expect(lbsToKg(165)).toBe(74.8);
    expect(kgToLbs(75)).toBe(165);
  });

  it('enforces intake bounds, bodyweight_only exclusivity, and injuries limit', () => {
    expect(IntakeSchema.safeParse(makeValidIntake()).success).toBe(true);
    expect(
      IntakeSchema.safeParse(
        makeValidIntake({ equipment: ['bodyweight_only', 'dumbbells'] })
      ).success
    ).toBe(false);
    expect(
      IntakeSchema.safeParse(
        makeValidIntake({ equipment: ['dumbbells', 'dumbbells'] })
      ).success
    ).toBe(false);
    expect(
      IntakeSchema.safeParse(makeValidIntake({ injuries: 'a'.repeat(301) })).success
    ).toBe(false);
    expect(
      IntakeSchema.safeParse(makeValidIntake({ equipment: ['full_gym'], sessionLengthMinutes: 90 }))
        .success
    ).toBe(true);
    expect(
      IntakeSchema.safeParse(makeValidIntake({ heightCm: 99 })).success
    ).toBe(false);
  });

  it('allows time strings and AMRAP rep ranges while enforcing empty/max schema bounds', () => {
    const bpTime = makeValidBlueprint();
    bpTime.phases[0].sessions[0].exercises[0].repRange = '30s';
    bpTime.phases[0].sessions[0].exercises[1].repRange = 'AMRAP';
    expect(BlueprintSchema.safeParse(bpTime).success).toBe(true);

    const bpEmptyRep = makeValidBlueprint();
    bpEmptyRep.phases[0].sessions[0].exercises[0].repRange = '';
    expect(BlueprintSchema.safeParse(bpEmptyRep).success).toBe(false);
  });

  it('strips Draft 2020-12 and state-heavy constraint keywords in normalizeBlueprintJsonSchema', () => {
    const normalized = normalizeBlueprintJsonSchema();
    const json = JSON.stringify(normalized);
    expect(json).not.toContain('"$schema"');
    expect(json).not.toContain('"additionalProperties"');
    expect(json).not.toContain('"$defs"');
    expect(json).not.toContain('"minLength"');
    expect(json).not.toContain('"maxLength"');
    expect(json).not.toContain('"minItems"');
    expect(json).not.toContain('"maxItems"');
    expect(json).not.toContain('"minimum"');
    expect(json).not.toContain('"maximum"');
    expect(normalized.type).toBe('object');
    expect(normalized.properties).toBeTruthy();
    expect(normalized.required).toEqual(['programName', 'phases']);
  });

  it('validates Week 1-12 contiguity, session counts, and 30 vs 60 min calibration', () => {
    const bp30 = makeValidBlueprint(3, 30);
    expect(validateBlueprintInvariants(bp30, makeValidIntake())).toEqual({ ok: true });

    const bp60 = makeValidBlueprint(4, 60);
    expect(
      validateBlueprintInvariants(
        bp60,
        makeValidIntake({ trainingDaysPerWeek: 4, sessionLengthMinutes: 60 })
      )
    ).toEqual({ ok: true });

    bp30.phases[1].startWeek = 6;
    const gapRes = validateBlueprintInvariants(bp30, makeValidIntake());
    expect(gapRes.ok).toBe(false);

    const startZero = makeValidBlueprint(3, 30);
    startZero.phases[0].startWeek = 2;
    startZero.phases[0].endWeek = 1;
    startZero.phases[0].sessions[1].dayNumber = 5;
    startZero.phases[0].sessions[0].exercises = startZero.phases[0].sessions[0].exercises.slice(0, 1);
    const bad30 = validateBlueprintInvariants(startZero, makeValidIntake());
    expect(bad30.ok).toBe(false);
    if (!bad30.ok) {
      expect(bad30.reasons.length).toBeGreaterThanOrEqual(4);
    }

    const tooMany30 = makeValidBlueprint(3, 30);
    tooMany30.phases[0].sessions[0].exercises = Array.from({ length: 6 }, (_, i) => ({
      name: `Ex ${i}`,
      sets: 3,
      repRange: '8',
      restSeconds: 60,
      progressionNote: 'Add weight each week.',
    }));
    expect(validateBlueprintInvariants(tooMany30, makeValidIntake()).ok).toBe(false);

    const bad60 = makeValidBlueprint(3, 60);
    bad60.phases[0].sessions[0].exercises = [
      {
        name: 'Only Two',
        sets: 3,
        repRange: '8-10',
        restSeconds: 90,
        progressionNote: 'Increase load cleanly each session.',
      },
    ];
    expect(
      validateBlueprintInvariants(
        bad60,
        makeValidIntake({ trainingDaysPerWeek: 3, sessionLengthMinutes: 60 })
      ).ok
    ).toBe(false);

    const overSet60 = makeValidBlueprint(3, 60);
    overSet60.phases[0].sessions[0].exercises = Array.from({ length: 9 }, (_, i) => ({
      name: `Ex ${i}`,
      sets: 4,
      repRange: '8-10',
      restSeconds: 90,
      progressionNote: 'Add reps until top of range.',
    }));
    expect(
      validateBlueprintInvariants(
        overSet60,
        makeValidIntake({ trainingDaysPerWeek: 3, sessionLengthMinutes: 60 })
      ).ok
    ).toBe(false);

    const bp60Plus = makeValidBlueprint(4, 60);
    expect(
      validateBlueprintInvariants(
        bp60Plus,
        makeValidIntake({ trainingDaysPerWeek: 4, sessionLengthMinutes: 90 })
      )
    ).toEqual({ ok: true });

    const tooMany60Plus = makeValidBlueprint(3, 60);
    tooMany60Plus.phases[0].sessions[0].exercises = Array.from({ length: 10 }, (_, i) => ({
      name: `Ex ${i}`,
      sets: 4,
      repRange: 'AMRAP',
      restSeconds: 90,
      progressionNote: 'Add reps every week.',
    }));
    expect(
      validateBlueprintInvariants(
        tooMany60Plus,
        makeValidIntake({ trainingDaysPerWeek: 3, sessionLengthMinutes: 90 })
      ).ok
    ).toBe(false);

    const mismatch = validateBlueprintInvariants(
      makeValidBlueprint(3, 60),
      makeValidIntake({ trainingDaysPerWeek: 4, sessionLengthMinutes: 30 })
    );
    expect(mismatch.ok).toBe(false);
  });
});
