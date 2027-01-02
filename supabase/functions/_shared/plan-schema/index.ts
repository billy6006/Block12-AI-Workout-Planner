export const SCHEMA_VERSION = 1 as const;
export const MAX_FREE_IMPORT_BYTES = 102_400;

export {
  IntakeSchema,
  MAX_INJURIES_CHARS,
  formatPromptIntake,
  EQUIPMENT_LABELS,
  feetInchesToCm,
  cmToFeetInches,
  lbsToKg,
  kgToLbs,
  type BiologicalSex,
  type DisplayUnits,
  type PrimaryGoal,
  type ExperienceLevel,
  type LiftingStyle,
  type EquipmentPreset,
  type Intake,
} from './intake.ts';

export {
  PROGRAM_WEEKS,
  BlueprintSchema,
  normalizeBlueprintJsonSchema,
  validateBlueprintInvariants,
  type Blueprint,
} from './blueprint.ts';
