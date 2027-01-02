import { SCHEMA_VERSION, type Blueprint, type DisplayUnits } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument, type PlanOrigin } from '../plans/planDocument.ts';
import type { CloudPlanRow, CloudProfileRow } from '../services/localWorkspace.ts';

export function makeIntake(displayUnits: DisplayUnits = 'imperial') {
  return {
    biologicalSex: 'male' as const,
    heightCm: 178,
    weightKg: 80,
    displayUnits,
    primaryGoal: 'muscle_gain' as const,
    experienceLevel: 'intermediate' as const,
    trainingDaysPerWeek: 3,
    sessionLengthMinutes: 30 as const,
    equipment: ['full_gym' as const],
  };
}

type Exercises = Blueprint['phases'][number]['sessions'][number]['exercises'];

function twoPhaseBlueprint(programName: string, exercises: (peak: boolean) => Exercises): Blueprint {
  return {
    programName,
    phases: ['Base', 'Peak'].map((phaseName, index) => ({
      startWeek: 1 + index * 2,
      endWeek: 2 + index * 2,
      phaseName,
      sessions: [1, 2, 3].map((dayNumber) => ({
        dayNumber,
        focusLabel: `Day ${dayNumber}`,
        exercises: exercises(phaseName === 'Peak'),
      })),
    })),
  };
}

export function makeWorkoutPlan(name: string, units: DisplayUnits = 'imperial', restSeconds = 90) {
  const blueprint = twoPhaseBlueprint(name, () =>
    ['Goblet Squat', 'Row'].map((name) => ({
      name,
      sets: 2,
      repRange: '8-12',
      restSeconds,
      progressionNote: 'Add 5 lbs when ready.',
    }))
  );
  return stampBlueprintToPlanDocument(blueprint, makeIntake(units), 'free_copy_paste');
}

export function makeAccountPlan(name: string, origin: PlanOrigin = 'pro_ai') {
  const blueprint = twoPhaseBlueprint(name, (peak) =>
    ['Squat', 'Bench'].map((name) => ({
      name,
      sets: peak ? 4 : 3,
      repRange: peak ? '6-8' : '8-10',
      restSeconds: peak ? 150 : 120,
      progressionNote: 'Add 5 lbs.',
    }))
  );
  return stampBlueprintToPlanDocument(blueprint, makeIntake(), origin);
}

export function makeCloudSnapshot(planName: string): {
  profile: CloudProfileRow;
  plans: CloudPlanRow[];
} {
  const doc = makeAccountPlan(planName);
  return {
    profile: {
      active_plan_id: doc.id,
      sync_version: 2,
      profile_data: { intake: makeIntake() },
      updated_at: new Date().toISOString(),
    },
    plans: [
      {
        id: doc.id,
        origin: 'pro_ai',
        status: 'active',
        sync_version: 2,
        schema_version: SCHEMA_VERSION,
        plan_data: doc as unknown as Record<string, unknown>,
        created_at: doc.createdAt,
        updated_at: doc.updatedAt,
      },
    ],
  };
}
