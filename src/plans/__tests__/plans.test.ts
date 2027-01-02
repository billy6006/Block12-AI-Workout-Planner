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
    expect(computeProgramWeek(doc.activatedAt, startMs)).toBe(1);
    expect(computeProgramWeek(doc.activatedAt, startMs + 21 * 86_400_000)).toBe(4);
    expect(computeProgramWeek(doc.activatedAt, startMs + 120 * 86_400_000)).toBe(4);
    expect(computeProgramWeek('invalid-date')).toBe(1);

    const { weeks } = PlanDocumentSchema.shape;
    expect(weeks.safeParse(doc.weeks.slice(1)).success).toBe(false);
    expect(weeks.safeParse([...doc.weeks, doc.weeks[0]]).success).toBe(false);
    expect(weeks.safeParse([...doc.weeks].reverse()).success).toBe(false);
  });

  it('builds Free prompts with focusLabel schema and normalizes chatbot key aliases', () => {
    const prompt30 = buildFreeCopyPastePrompt(sampleIntake);
    expect(prompt30).toContain(BLOCK12_PROMPT_SENTINEL);
    expect(prompt30).toContain('"focusLabel"');
    expect(prompt30).toContain('"dayNumber"');
    expect(prompt30).toContain('None reported');
    expect(prompt30).not.toContain('Never use time strings');

    const prompt60 = buildFreeCopyPastePrompt({
      ...sampleIntake,
      sessionLengthMinutes: 60,
      displayUnits: 'metric',
    });
    expect(prompt60).toContain('12 to 26 total working sets');
    expect(prompt60).toContain('kilograms (kg)');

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

    const over100KbUtf8 = 'é'.repeat(51_201);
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

    const initial = buildWorkoutSchedule(doc, [], '2026-12-01', '2026-12-09');
    expect(initial.total).toBe(12);
    expect(initial.completedCount).toBe(0);
    expect(initial.hasAnyCompleted).toBe(false);
    expect(initial.nextUp?.date).toBe('2026-12-09');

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
      updatedAt: new Date('2026-12-08T15:00:00').toISOString(),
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

  it('excludes unrepresentable rep counts and overflowing products from volume totals', () => {
    expect(computeSetVolume('50', '9'.repeat(310))).toBe(0);
    expect(computeSetVolume('50', '9007199254740993')).toBe(0);
    expect(computeSetVolume('9'.repeat(308), '10')).toBe(0);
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

describe('B12-01: workout calendar reliability', () => {
  function makeProgramDoc(sessionsPerWeek: 3 | 4 | 5 | 6) {
    const makeSessions = () =>
      Array.from({ length: sessionsPerWeek }, (_, idx) => ({
        dayNumber: idx + 1,
        focusLabel: `Day ${idx + 1}`,
        exercises: [
          {
            name: 'Goblet Squat',
            sets: 2,
            repRange: '8-12',
            restSeconds: 90,
            progressionNote: 'Add 5 lbs when ready.',
          },
        ],
      }));
    const bp: Blueprint = {
      programName: `Plan ${sessionsPerWeek}d`,
      phases: [
        { startWeek: 1, endWeek: 2, phaseName: 'Base', sessions: makeSessions() },
        { startWeek: 3, endWeek: 4, phaseName: 'Peak', sessions: makeSessions() },
      ],
    };
    return stampBlueprintToPlanDocument(
      bp,
      { ...sampleIntake, trainingDaysPerWeek: sessionsPerWeek },
      'free_copy_paste',
      '2026-12-01T10:00:00.000Z'
    );
  }

  function makeSessionLogs(
    doc: ReturnType<typeof makeProgramDoc>,
    weekNumber: number,
    sessionIdx: number,
    localDateTime: string
  ) {
    return doc.weeks[weekNumber - 1].sessions[sessionIdx].exercises.map((ex) => ({
      scope: 'guest' as const,
      planId: doc.id,
      weekNumber,
      exerciseId: ex.exerciseId,
      sets: Array.from({ length: ex.sets }, (_, i) => ({
        setNumber: i + 1,
        weight: '100',
        reps: '10',
      })),
      updatedAt: new Date(localDateTime).toISOString(),
    }));
  }

  function assertScheduleInvariants(
    schedule: ReturnType<typeof buildWorkoutSchedule>,
    expectedTotal: number,
    expectedCompleted: number,
    expectedNextProgramNum: number | null,
    today: string
  ) {
    expect(schedule.total).toBe(expectedTotal);
    expect(schedule.completedCount).toBe(expectedCompleted);
    expect(schedule.hasAnyCompleted).toBe(expectedCompleted > 0);
    expect(schedule.nextUp?.programNum ?? null).toBe(expectedNextProgramNum);

    const flat = Object.values(schedule.byDate).flat();
    expect(flat).toHaveLength(expectedTotal);

    const doneItems = flat.filter((item) => item.status === 'done');
    const plannedItems = flat.filter((item) => item.status === 'planned');
    expect(doneItems).toHaveLength(expectedCompleted);
    expect(plannedItems).toHaveLength(expectedTotal - expectedCompleted);

    const programNums = flat.map((item) => item.programNum).sort((a, b) => a - b);
    expect(programNums).toEqual(
      Array.from({ length: expectedTotal }, (_, idx) => idx + 1)
    );

    for (const item of plannedItems) {
      expect(item.date >= today).toBe(true);
    }
  }

  it('handles no completed workouts with past start sliding to today and future start preserved', () => {
    const doc = makeProgramDoc(3);
    const pastStart = buildWorkoutSchedule(doc, [], '2026-12-01', '2026-12-10');
    assertScheduleInvariants(pastStart, 12, 0, 1, '2026-12-10');
    expect(pastStart.nextUp?.date).toBe('2026-12-10');

    const futureStart = buildWorkoutSchedule(doc, [], '2026-12-20', '2026-12-10');
    assertScheduleInvariants(futureStart, 12, 0, 1, '2026-12-10');
    expect(futureStart.nextUp?.date).toBe('2026-12-20');
  });

  it('preserves normal sequential completion and session spacing', () => {
    const doc = makeProgramDoc(3);
    const logs1 = makeSessionLogs(doc, 1, 0, '2026-12-08T15:00:00');
    const after1 = buildWorkoutSchedule(doc, logs1, '2026-12-08', '2026-12-09');
    assertScheduleInvariants(after1, 12, 1, 2, '2026-12-09');
    expect(after1.byDate['2026-12-08']?.map((i) => i.programNum)).toEqual([1]);
    expect(after1.nextUp?.date).toBe('2026-12-10');

    const logs123 = [
      ...logs1,
      ...makeSessionLogs(doc, 1, 1, '2026-12-10T15:00:00'),
      ...makeSessionLogs(doc, 1, 2, '2026-12-13T15:00:00'),
    ];
    const after3 = buildWorkoutSchedule(doc, logs123, '2026-12-08', '2026-12-14');
    assertScheduleInvariants(after3, 12, 3, 4, '2026-12-14');
    expect(after3.nextUp?.date).toBe('2026-12-15');
  });

  it('Scenario A: keeps workout 1 available and nextUp when workout 2 is completed first', () => {
    const doc = makeProgramDoc(3);
    const logs = makeSessionLogs(doc, 1, 1, '2026-12-10T15:00:00');
    const schedule = buildWorkoutSchedule(doc, logs, '2026-12-08', '2026-12-11');

    assertScheduleInvariants(schedule, 12, 1, 1, '2026-12-11');
    expect(schedule.byDate['2026-12-10']?.[0]).toMatchObject({
      programNum: 2,
      status: 'done',
      date: '2026-12-10',
    });
    expect(schedule.nextUp?.date).toBe('2026-12-11');
  });

  it('Scenario B: keeps workouts 1-11 available and nextUp=1 when workout 12 is completed first', () => {
    const doc = makeProgramDoc(3);
    const logs = makeSessionLogs(doc, 4, 2, '2026-12-15T15:00:00');
    const schedule = buildWorkoutSchedule(doc, logs, '2026-12-08', '2026-12-16');

    assertScheduleInvariants(schedule, 12, 1, 1, '2026-12-16');
    expect(schedule.byDate['2026-12-15']?.[0]).toMatchObject({
      programNum: 12,
      status: 'done',
      date: '2026-12-15',
    });
    expect(schedule.nextUp?.date).toBe('2026-12-16');
  });

  it('handles multiple out-of-order completions while preserving recorded dates', () => {
    const doc = makeProgramDoc(3);
    const logs = [
      ...makeSessionLogs(doc, 1, 1, '2026-12-08T15:00:00'),
      ...makeSessionLogs(doc, 2, 1, '2026-12-12T15:00:00'),
      ...makeSessionLogs(doc, 4, 0, '2026-12-14T15:00:00'),
    ];
    const schedule = buildWorkoutSchedule(doc, logs, '2026-12-01', '2026-12-15');

    assertScheduleInvariants(schedule, 12, 3, 1, '2026-12-15');
    expect(schedule.byDate['2026-12-08']?.map((i) => i.programNum)).toEqual([2]);
    expect(schedule.byDate['2026-12-12']?.map((i) => i.programNum)).toEqual([5]);
    expect(schedule.byDate['2026-12-14']?.map((i) => i.programNum)).toEqual([10]);
  });

  it('slides missed workouts forward without scheduling unfinished sessions in the past', () => {
    const doc = makeProgramDoc(3);
    const logs = makeSessionLogs(doc, 1, 0, '2026-11-01T15:00:00');
    const schedule = buildWorkoutSchedule(doc, logs, '2026-11-01', '2026-12-15');

    assertScheduleInvariants(schedule, 12, 1, 2, '2026-12-15');
    expect(schedule.byDate['2026-11-01']?.[0]?.status).toBe('done');
    expect(schedule.nextUp?.date).toBe('2026-12-15');
  });

  it('supports multiple workouts completed on the same date', () => {
    const doc = makeProgramDoc(3);
    const logs = [
      ...makeSessionLogs(doc, 1, 0, '2026-12-08T10:00:00'),
      ...makeSessionLogs(doc, 1, 2, '2026-12-08T18:00:00'),
    ];
    const schedule = buildWorkoutSchedule(doc, logs, '2026-12-08', '2026-12-09');

    assertScheduleInvariants(schedule, 12, 2, 2, '2026-12-09');
    expect(
      schedule.byDate['2026-12-08']?.map((i) => i.programNum).sort((a, b) => a - b)
    ).toEqual([1, 3]);
  });

  it('returns a reopened workout back to the unfinished schedule', () => {
    const doc = makeProgramDoc(3);
    const w1 = makeSessionLogs(doc, 1, 0, '2026-12-08T15:00:00');
    const w2 = makeSessionLogs(doc, 1, 1, '2026-12-09T15:00:00');
    const w3 = makeSessionLogs(doc, 1, 2, '2026-12-10T15:00:00');

    const beforeReopen = buildWorkoutSchedule(doc, [...w1, ...w2, ...w3], undefined, '2026-12-11');
    assertScheduleInvariants(beforeReopen, 12, 3, 4, '2026-12-11');

    const w2Reopened = w2.map((rec) => ({
      ...rec,
      sets: [{ ...rec.sets[0], reps: '' }, ...rec.sets.slice(1)],
    }));
    const afterReopen = buildWorkoutSchedule(
      doc,
      [...w1, ...w2Reopened, ...w3],
      undefined,
      '2026-12-11'
    );
    assertScheduleInvariants(afterReopen, 12, 2, 2, '2026-12-11');
  });

  it('returns nextUp=null when all workouts are completed', () => {
    const doc = makeProgramDoc(3);
    const allLogs = doc.weeks.flatMap((wk) =>
      wk.sessions.flatMap((_, sIdx) =>
        makeSessionLogs(doc, wk.weekNumber, sIdx, '2026-12-10T15:00:00')
      )
    );
    const schedule = buildWorkoutSchedule(doc, allLogs, undefined, '2026-12-11');
    assertScheduleInvariants(schedule, 12, 12, null, '2026-12-11');
  });

  it('handles month, year, and leap-year boundaries accurately', () => {
    const doc = makeProgramDoc(3);
    const yearEnd = buildWorkoutSchedule(doc, [], '2026-12-28', '2026-12-28');
    assertScheduleInvariants(yearEnd, 12, 0, 1, '2026-12-28');
    expect(yearEnd.byDate['2026-12-28']?.[0]?.programNum).toBe(1);
    expect(Object.keys(yearEnd.byDate).some((d) => d.startsWith('2027-01-'))).toBe(true);

    const leapFeb = buildWorkoutSchedule(doc, [], '2028-02-28', '2028-02-28');
    assertScheduleInvariants(leapFeb, 12, 0, 1, '2028-02-28');
    expect(Object.keys(leapFeb.byDate).some((d) => d.startsWith('2028-03-'))).toBe(true);
  });

  it.each([3, 4, 5, 6] as const)(
    'maintains all invariants for %i sessions per week with out-of-order completion',
    (sessionsPerWeek) => {
      const doc = makeProgramDoc(sessionsPerWeek);
      const total = sessionsPerWeek * 4;
      const logs = [
        ...makeSessionLogs(doc, 1, 1, '2026-12-10T15:00:00'),
        ...makeSessionLogs(doc, 4, sessionsPerWeek - 1, '2026-12-12T15:00:00'),
      ];
      const schedule = buildWorkoutSchedule(doc, logs, '2026-12-08', '2026-12-13');
      assertScheduleInvariants(schedule, total, 2, 1, '2026-12-13');
    }
  );

  it('Sec184: pasteExtractor rejects prototype-pollution keys and oversized UTF-8 file text even when file.size is spoofed', async () => {
    const validPlanJson = JSON.stringify({
      programName: 'Clean 4 Week Plan',
      __proto__: { polluted: true },
      phases: [
        {
          startWeek: 1,
          endWeek: 2,
          phaseName: 'Base',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Back Squat',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs cleanly.',
              },
              {
                name: 'Bench Press',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs cleanly.',
              },
            ],
          })),
        },
        {
          startWeek: 3,
          endWeek: 4,
          phaseName: 'Peak',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Deadlift',
                sets: 3,
                repRange: '5-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs cleanly.',
              },
              {
                name: 'Overhead Press',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 2.5 lbs cleanly.',
              },
            ],
          })),
        },
      ],
    });
    const pollutedRaw = validPlanJson.replace(
      '"programName":"Clean 4 Week Plan",',
      '"programName":"Clean 4 Week Plan","__proto__":{"polluted":true},'
    );
    const pollutedRes = extractBlueprintFromPaste(pollutedRaw, sampleIntake);
    expect(pollutedRes.ok).toBe(false);
    expect(pollutedRes.ok ? '' : pollutedRes.errorCode).toBe('schema_invalid');

    const nestedCtorRaw = validPlanJson.replace(
      '"phaseName":"Base"',
      '"phaseName":"Base","constructor":{"prototype":{"evil":true}}'
    );
    const ctorRes = extractBlueprintFromPaste(nestedCtorRaw, sampleIntake);
    expect(ctorRes.ok).toBe(false);

    const spoofedFile = {
      name: 'plan.json',
      size: 10,
      text: async () => 'x'.repeat(1024 * 101),
    } as unknown as File;
    const readRes = await readValidatedPlanFile(spoofedFile);
    expect(readRes.ok).toBe(false);
    expect(readRes.ok ? '' : readRes.errorCode).toBe('too_large');
  });
});
