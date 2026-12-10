import {
  IntakeSchema,
  BlueprintSchema,
  SCHEMA_VERSION,
  normalizeBlueprintJsonSchema,
  validateBlueprintInvariants,
} from '../index.ts';

Deno.test('Deno compatibility: shared schema, normalizer, and invariants execute cleanly', () => {
  if (SCHEMA_VERSION !== 1) {
    throw new Error('Unexpected SCHEMA_VERSION');
  }

  const intake = IntakeSchema.parse({
    biologicalSex: 'female',
    heightCm: 165,
    weightKg: 62,
    displayUnits: 'metric',
    primaryGoal: 'maintain',
    experienceLevel: 'beginner',
    trainingDaysPerWeek: 3,
    sessionLengthMinutes: 30,
    equipment: ['bodyweight_only'],
  });

  const normalized = normalizeBlueprintJsonSchema();
  if ('$schema' in normalized || '$defs' in normalized) {
    throw new Error('normalizeBlueprintJsonSchema left unsupported keywords');
  }

  const makeSessions = () =>
    [1, 2, 3].map((dayNumber) => ({
      dayNumber,
      focusLabel: `Day ${dayNumber}`,
      exercises: [
        {
          name: 'Push-Ups',
          sets: 3,
          repRange: '8-12',
          restSeconds: 60,
          progressionNote: 'Add 1 rep per set each week until 12.',
        },
        {
          name: 'Split Squats',
          sets: 3,
          repRange: '10',
          restSeconds: 90,
          progressionNote: 'Increase controlled tempo before adding reps.',
        },
        {
          name: 'Inverted Rows',
          sets: 3,
          repRange: '6-10',
          restSeconds: 90,
          progressionNote: 'Lower bar height gradually when hitting 10 reps.',
        },
      ],
    }));

  const bp = BlueprintSchema.parse({
    programName: 'Home Strength 12',
    phases: [
      { startWeek: 1, endWeek: 6, phaseName: 'Foundation', sessions: makeSessions() },
      { startWeek: 7, endWeek: 12, phaseName: 'Progression', sessions: makeSessions() },
    ],
  });

  const check = validateBlueprintInvariants(bp, intake);
  if (!check.ok) {
    throw new Error(`Expected valid blueprint invariants, got: ${check.reasons.join(', ')}`);
  }
});
