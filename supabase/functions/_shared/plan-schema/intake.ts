import { z } from 'zod';

export const BiologicalSexSchema = z.enum(['male', 'female']);
export const DisplayUnitsSchema = z.enum(['imperial', 'metric']);
export const PrimaryGoalSchema = z.enum(['weight_loss', 'maintain', 'muscle_gain']);
export const ExperienceLevelSchema = z.enum(['beginner', 'intermediate', 'advanced']);
export const LiftingStyleSchema = z.enum([
  'bodybuilding',
  'powerlifting',
  'olympic_weightlifting',
  'general_fitness',
  'unsure',
]);
export const EquipmentPresetSchema = z.enum([
  'full_gym',
  'bodyweight_only',
  'dumbbells',
  'barbell_rack',
  'kettlebells',
  'resistance_bands',
  'cable_machine',
  'pullup_bar',
  'bench',
]);

export type BiologicalSex = z.infer<typeof BiologicalSexSchema>;
export type DisplayUnits = z.infer<typeof DisplayUnitsSchema>;
export type PrimaryGoal = z.infer<typeof PrimaryGoalSchema>;
export type ExperienceLevel = z.infer<typeof ExperienceLevelSchema>;
export type LiftingStyle = z.infer<typeof LiftingStyleSchema>;
export type EquipmentPreset = z.infer<typeof EquipmentPresetSchema>;

export const EQUIPMENT_LABELS: Record<EquipmentPreset, string> = {
  full_gym: 'Full Gym (Commercial — e.g. Crunch Fitness)',
  bodyweight_only: 'Bodyweight Only',
  dumbbells: 'Dumbbells',
  barbell_rack: 'Barbell & Squat Rack',
  kettlebells: 'Kettlebells',
  resistance_bands: 'Resistance Bands',
  cable_machine: 'Cable Machine',
  pullup_bar: 'Pull-Up Bar',
  bench: 'Adjustable Bench',
};

export const IntakeSchema = z.object({
  biologicalSex: BiologicalSexSchema,
  heightCm: z.number().min(100).max(250),
  weightKg: z.number().min(30).max(300),
  displayUnits: DisplayUnitsSchema,
  primaryGoal: PrimaryGoalSchema,
  experienceLevel: ExperienceLevelSchema,
  liftingStyle: LiftingStyleSchema.optional(),
  trainingDaysPerWeek: z.number().int().min(3).max(6),
  sessionLengthMinutes: z.union([z.literal(30), z.literal(60), z.literal(90)]),
  equipment: z
    .array(EquipmentPresetSchema)
    .min(1)
    .max(9)
    .superRefine((items, ctx) => {
      if (new Set(items).size !== items.length) {
        ctx.addIssue({
          code: 'custom',
          message: 'Equipment items must be unique.',
        });
      }
      if (items.length > 1 && items.includes('bodyweight_only')) {
        ctx.addIssue({
          code: 'custom',
          message: 'Bodyweight Only cannot be combined with other equipment presets.',
        });
      }
    }),
  injuries: z.string().trim().max(300).optional(),
});

export type Intake = z.infer<typeof IntakeSchema>;

const CM_PER_INCH = 2.54;
const LBS_PER_KG = 2.20462262185;

/** Converts feet and inches to rounded whole centimeters. */
export function feetInchesToCm(feet: number, inches: number): number {
  const totalInches = Math.max(0, feet * 12 + inches);
  return Math.round(totalInches * CM_PER_INCH);
}

/** Converts centimeters into feet and inches with 12-inch rollover normalization. */
export function cmToFeetInches(cm: number): { feet: number; inches: number } {
  const roundedTotalInches = Math.max(0, Math.round(cm / CM_PER_INCH));
  const feet = Math.floor(roundedTotalInches / 12);
  const inches = roundedTotalInches % 12;
  return { feet, inches };
}

/** Converts pounds to kilograms rounded to 1 decimal place. */
export function lbsToKg(lbs: number): number {
  return Math.round((lbs / LBS_PER_KG) * 10) / 10;
}

/** Converts kilograms to whole pounds. */
export function kgToLbs(kg: number): number {
  return Math.round(kg * LBS_PER_KG);
}
