export const SCHEMA_VERSION = 1 as const;
export const MAX_FREE_IMPORT_BYTES = 102_400;
export const MAX_INJURIES_CHARS = 300;

export {
  BiologicalSexSchema,
  DisplayUnitsSchema,
  PrimaryGoalSchema,
  ExperienceLevelSchema,
  LiftingStyleSchema,
  EquipmentPresetSchema,
  IntakeSchema,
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
  ExerciseTemplateSchema,
  SessionTemplateSchema,
  PhaseTemplateSchema,
  BlueprintSchema,
  normalizeBlueprintJsonSchema,
  validateBlueprintInvariants,
  type ExerciseTemplate,
  type SessionTemplate,
  type PhaseTemplate,
  type Blueprint,
  type BlueprintValidationResult,
} from './blueprint.ts';
