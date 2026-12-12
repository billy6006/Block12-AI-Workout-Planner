import type { Blueprint } from '../_shared/plan-schema/index.ts';

export function generateBlueprintFixture(): Blueprint {
  const sessions = [1, 2, 3].map((dayNumber) => ({
    dayNumber,
    focusLabel: `Day ${dayNumber} Strength`,
    exercises: [
      {
        name: 'Back Squat',
        sets: 3,
        repRange: '8-10',
        restSeconds: 120,
        progressionNote: 'Add 5 lbs once all sets reach 10.',
      },
      {
        name: 'Bench Press',
        sets: 3,
        repRange: '8-10',
        restSeconds: 120,
        progressionNote: 'Add 5 lbs when sets hit 10 cleanly.',
      },
    ],
  }));

  return {
    programName: 'Block12 Stub 4-Week Plan',
    phases: [
      { startWeek: 1, endWeek: 2, phaseName: 'Accumulation', sessions },
      { startWeek: 3, endWeek: 4, phaseName: 'Peak', sessions },
    ],
  };
}
