import { describe, expect, it } from 'vitest';
import {
  MAX_FREE_IMPORT_BYTES,
  type Blueprint,
  type Intake,
} from '@block12/plan-schema';
import {
  computeProgramWeek,
  PlanDocumentSchema,
  stampBlueprintToPlanDocument,
} from '../planDocument.ts';
import {
  BLOCK12_PROMPT_SENTINEL,
  buildFixPrompt,
  buildFreeCopyPastePrompt,
} from '../promptBuilder.ts';
import {
  extractBlueprintFromPaste,
  readValidatedPlanFile,
} from '../pasteExtractor.ts';
import { buildWorkoutSchedule } from '../workoutCalendar.ts';
import {
  computeSetVolume,
  formatCompactVolume,
  formatWorkoutDescriptionUnits,
} from '../unitFormat.ts';

const sampleIntake: Intake = {
  biologicalSex: 'male',
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial',
  primaryGoal: 'muscle_gain',
  experienceLevel: 'intermediate',
  liftingStyle: 'general_fitness',
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30,
  equipment: ['dumbbells'],
};

function makeBlueprint(): Blueprint {
  const makeSessions = () =>
    [1, 2, 3].map((dayNumber) => ({
      dayNumber,
      focusLabel: `Day ${dayNumber}`,
      exercises: [
        {
          name: 'Goblet Squat',
          sets: 3,
          repRange: '8-12',
          restSeconds: 90,
          progressionNote: 'Increase dumbbell load once all sets hit 12.',
        },
        {
          name: 'Dumbbell Press',
          sets: 3,
          repRange: '8-12',
          restSeconds: 90,
          progressionNote: 'Add 5 lbs after hitting top of rep range.',
        },
        {
          name: 'One-Arm Row',
          sets: 3,
          repRange: '10',
          restSeconds: 60,
          progressionNote: 'Focus on full scapular retraction every rep.',
        },
      ],
    }));

  return {
    programName: 'Dumbbell 4',
    phases: [
      { startWeek: 1, endWeek: 2, phaseName: 'Build', sessions: makeSessions() },
      { startWeek: 3, endWeek: 4, phaseName: 'Peak', sessions: makeSessions() },
    ],
  };
}

describe('planDocument, promptBuilder, and pasteExtractor', () => {
  it('stamps 2 phases into 4 immutable weeks and computes program week', () => {
    const bp = makeBlueprint();
    const doc = stampBlueprintToPlanDocument(
      bp,
      sampleIntake,
      'free_copy_paste',
      '2026-01-01T00:00:00.000Z'
    );
    expect(doc.weeks).toHaveLength(4);
    expect(doc.weeks[0].weekNumber).toBe(1);
    expect(doc.weeks[3].weekNumber).toBe(4);
    expect(doc.syncVersion).toBe(0);

    const startMs = Date.parse('2026-01-01T00:00:00.000Z');
    expect(computeProgramWeek(doc.activatedAt, startMs, 4)).toBe(1);
    expect(computeProgramWeek(doc.activatedAt, startMs + 22 * 86_400_000, 4)).toBe(4);
    expect(computeProgramWeek(doc.activatedAt, startMs + 120 * 86_400_000, 4)).toBe(4);
    expect(computeProgramWeek(doc.activatedAt, startMs + 120 * 86_400_000)).toBe(12);
    expect(computeProgramWeek('invalid-date')).toBe(1);

    const legacy12WeekDoc = {
      ...doc,
      weeks: Array.from({ length: 12 }, (_, idx) => ({
        ...doc.weeks[idx % 4],
        weekNumber: idx + 1,
      })),
    };
    expect(PlanDocumentSchema.parse(legacy12WeekDoc).weeks).toHaveLength(12);
  });

  it('builds Free prompts with focusLabel schema and normalizes chatbot key aliases', () => {
    const prompt30 = buildFreeCopyPastePrompt(sampleIntake);
    expect(prompt30).toContain(BLOCK12_PROMPT_SENTINEL);
    expect(prompt30).toContain('"focusLabel"');
    expect(prompt30).toContain('"dayNumber"');
    expect(prompt30).toContain('None reported');
    expect(prompt30).not.toContain('Never use time strings');

    const prompt60Plus = buildFreeCopyPastePrompt({
      ...sampleIntake,
      sessionLengthMinutes: 90,
      equipment: ['full_gym'],
      liftingStyle: undefined,
      injuries: 'Left knee soreness',
    });
    expect(prompt60Plus).toContain('60+ minutes');
    expect(prompt60Plus).toContain('12 to 35 total working sets');
    expect(prompt60Plus).toContain('Crunch Fitness');
    expect(prompt60Plus).toContain('Left knee soreness');
    expect(prompt60Plus).toContain('general_fitness');

    const repaste = extractBlueprintFromPaste(prompt30, sampleIntake);
    expect(repaste).toMatchObject({ ok: false, errorCode: 'repasted_prompt' });

    const chatterReply = [
      'Snippet: ```json\n{"ignored": true}\n```',
      'Full plan:',
      '```json',
      JSON.stringify(makeBlueprint()),
      '```',
      'Let me know if you want changes!',
    ].join('\n');

    const extracted = extractBlueprintFromPaste(chatterReply, sampleIntake);
    expect(extracted.ok).toBe(true);

    const base = makeBlueprint();
    const aliasedJson = JSON.stringify({
      title: base.programName,
      phases: base.phases.map((p) => ({
        startWeek: p.startWeek,
        endWeek: p.endWeek,
        name: p.phaseName,
        sessions: p.sessions.map((s) => ({
          day: s.dayNumber,
          focus: s.focusLabel,
          exercises: s.exercises.map((e) => ({
            name: e.name,
            sets: e.sets,
            reps: 10,
            rest: e.restSeconds,
            progression: e.progressionNote,
          })),
        })),
      })),
    });
    expect(extractBlueprintFromPaste(aliasedJson, sampleIntake).ok).toBe(true);
  });

  it('classifies size caps, string-aware truncated braces, unrelated text, schema, and invariants', async () => {
    const exact100Kb = 'a'.repeat(MAX_FREE_IMPORT_BYTES);
    expect(extractBlueprintFromPaste(exact100Kb, sampleIntake)).toMatchObject({
      ok: false,
      errorCode: 'unrelated_text',
    });

    const over100KbUtf8 = 'é'.repeat(51_201); // 102,402 UTF-8 bytes
    expect(extractBlueprintFromPaste(over100KbUtf8, sampleIntake)).toMatchObject({
      ok: false,
      errorCode: 'too_large',
    });

    const truncated = '{"programName": "Test \\"{braces}\\"", "phases": [{"startWeek": 1';
    expect(extractBlueprintFromPaste(truncated, sampleIntake)).toMatchObject({
      ok: false,
      errorCode: 'truncated',
    });

    const missingEndBrace = '{"programName": "NoClosing';
    expect(extractBlueprintFromPaste(missingEndBrace, sampleIntake)).toMatchObject({
      ok: false,
      errorCode: 'truncated',
    });

    const invalidSyntaxBalanced = '{"programName": "Bad", "phases": [,]}';
    expect(extractBlueprintFromPaste(invalidSyntaxBalanced, sampleIntake)).toMatchObject({
      ok: false,
      errorCode: 'schema_invalid',
    });

    const emptyFix = buildFixPrompt('', []);
    expect(emptyFix).toContain('Response did not match');

    const badSchema = JSON.stringify({ programName: 'A', phases: [] });
    expect(extractBlueprintFromPaste(badSchema, sampleIntake)).toMatchObject({
      ok: false,
      errorCode: 'schema_invalid',
    });

    const badInvariantBp = makeBlueprint();
    badInvariantBp.phases[1].endWeek = 3;
    expect(
      extractBlueprintFromPaste(JSON.stringify(badInvariantBp), sampleIntake)
    ).toMatchObject({ ok: false, errorCode: 'invariant_invalid' });

    const fixPrompt = buildFixPrompt(badSchema, ['Phase endWeek must be 4']);
    expect(fixPrompt).toContain('Phase endWeek must be 4');

    const badFile = new File(['{}'], 'plan.pdf', { type: 'application/pdf' });
    expect(await readValidatedPlanFile(badFile)).toMatchObject({
      ok: false,
      errorCode: 'unsupported_file_type',
    });

    const bigFile = new File(['x'.repeat(MAX_FREE_IMPORT_BYTES + 1)], 'plan.JSON', {
      type: 'application/json',
    });
    expect(await readValidatedPlanFile(bigFile)).toMatchObject({
      ok: false,
      errorCode: 'too_large',
    });

    const goodFile = new File([JSON.stringify(makeBlueprint())], 'plan.TXT', {
      type: 'text/plain',
    });
    expect(await readValidatedPlanFile(goodFile)).toMatchObject({ ok: true });
  });

  it('builds workout schedule calendar with completed dates and sliding future days', () => {
    const bp = makeBlueprint();
    const doc = stampBlueprintToPlanDocument(
      bp,
      sampleIntake,
      'free_copy_paste',
      '2026-12-01T10:00:00.000Z'
    );

    // No completed workouts yet, startDate in past -> shifts nextUp to today
    const initial = buildWorkoutSchedule(doc, [], '2026-12-01', '2026-12-09');
    expect(initial.total).toBe(12);
    expect(initial.completedCount).toBe(0);
    expect(initial.hasAnyCompleted).toBe(false);
    expect(initial.nextUp?.date).toBe('2026-12-09');

    // Mark Week 1 Day 1 completely logged on 2026-12-08
    const logs = doc.weeks[0].sessions[0].exercises.map((ex) => ({
      scope: 'guest' as const,
      planId: doc.id,
      weekNumber: 1,
      exerciseId: ex.exerciseId,
      sets: Array.from({ length: ex.sets }, (_, i) => ({
        setNumber: i + 1,
        weight: '100',
        reps: '10',
      })),
      updatedAt: '2026-12-08T15:00:00.000Z',
    }));

    const afterDay1 = buildWorkoutSchedule(doc, logs, undefined, '2026-12-09');
    expect(afterDay1.completedCount).toBe(1);
    expect(afterDay1.hasAnyCompleted).toBe(true);
    expect(afterDay1.byDate['2026-12-08']?.[0]?.status).toBe('done');
    expect(afterDay1.nextUp?.programNum).toBe(2);
    expect(afterDay1.nextUp?.status).toBe('planned');
  });

  it('converts workout descriptions between kg and lbs cleanly', () => {
    expect(
      formatWorkoutDescriptionUnits('Add 5 lbs per hand (5-10 lbs total).', 'metric')
    ).toBe('Add 2.5 kg per hand (2.5–4.5 kg total).');

    expect(
      formatWorkoutDescriptionUnits('Add 2.5 kg or 20 kg plates next week.', 'imperial')
    ).toBe('Add 5.5 lbs or 44 lbs plates next week.');

    expect(
      formatWorkoutDescriptionUnits('Add 2.5-5 kg once all sets hit 12.', 'imperial')
    ).toBe('Add 5.5–11 lbs once all sets hit 12.');

    expect(
      formatWorkoutDescriptionUnits('Add 1 rep each week.', 'metric')
    ).toBe('Add 1 rep each week.');
  });

  it('computes set volume and formats compact volume labels cleanly', () => {
    expect(computeSetVolume('135', '10')).toBe(1350);
    expect(computeSetVolume('', '10')).toBe(0);
    expect(computeSetVolume('0', '10')).toBe(0);
    expect(computeSetVolume('abc', '10')).toBe(0);

    expect(formatCompactVolume(0)).toBe('0');
    expect(formatCompactVolume(-50)).toBe('0');
    expect(formatCompactVolume(850)).toBe('850');
    expect(formatCompactVolume(2500)).toBe('2.5k');
    expect(formatCompactVolume(13000)).toBe('13k');
    expect(formatCompactVolume(120000)).toBe('120k');
    expect(formatCompactVolume(1_250_000)).toBe('1.3M');
    expect(formatCompactVolume(12_000_000)).toBe('12M');
  });
});
