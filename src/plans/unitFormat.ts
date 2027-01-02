import type { DisplayUnits } from '@block12/plan-schema';

const KG_PATTERN =
  /\b(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*(?:kg|kgs|kilograms?)\b/gi;
const LBS_PATTERN =
  /\b(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*(?:lbs?|pounds?)\b/gi;

const LBS_PER_KG = 2.20462;
const KG_PER_LB = 0.45359237;

const DECIMAL_WEIGHT_PATTERN = /^\d+(?:[.,]\d+)?$|^[.,]\d+$/;
const BODYWEIGHT_PATTERN = /^(?:bw|bodyweight)$/i;
const POSITIVE_INT_PATTERN = /^\d+$/;

function parseWeightNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !DECIMAL_WEIGHT_PATTERN.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed.replace(',', '.'));
  return num <= Number.MAX_SAFE_INTEGER ? num : null;
}

export function isValidWeightInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (BODYWEIGHT_PATTERN.test(trimmed)) return true;
  const num = parseWeightNumber(trimmed);
  return num !== null && num >= 0;
}

export function isValidRepsInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !POSITIVE_INT_PATTERN.test(trimmed)) return false;
  const reps = Number(trimmed);
  return Number.isSafeInteger(reps) && reps > 0;
}

export function isSetEntryComplete(
  entry?: { weight: string; reps: string } | null
): boolean {
  if (!entry) return false;
  return isValidWeightInput(entry.weight) && isValidRepsInput(entry.reps);
}

function convertWeightValue(
  value: number,
  fromUnits: DisplayUnits,
  toUnits: DisplayUnits
): number {
  if (fromUnits === toUnits) return value;
  return fromUnits === 'imperial' ? value * KG_PER_LB : value / KG_PER_LB;
}

export function formatDisplayWeight(
  weight: string,
  sourceUnits: DisplayUnits | undefined,
  targetUnits: DisplayUnits
): string {
  if (!weight.trim() || !sourceUnits || sourceUnits === targetUnits) {
    return weight;
  }
  const num = parseWeightNumber(weight);
  if (num === null) {
    return weight;
  }
  return String(Number(convertWeightValue(num, sourceUnits, targetUnits).toFixed(2)));
}

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

function formatLbsFromKg(kgValue: number): string {
  const lbs = kgValue * LBS_PER_KG;
  const rounded = lbs < 10 ? roundHalf(lbs) : Math.round(lbs);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatKgFromLbs(lbsValue: number): string {
  const kg = roundHalf(lbsValue / LBS_PER_KG);
  return Number.isInteger(kg) ? String(kg) : kg.toFixed(1);
}

export function formatWorkoutDescriptionUnits(
  text: string,
  displayUnits: DisplayUnits
): string {
  if (displayUnits === 'imperial') {
    return text.replace(KG_PATTERN, (_full, first: string, second?: string) => {
      const a = formatLbsFromKg(Number(first));
      if (second) {
        const b = formatLbsFromKg(Number(second));
        return `${a}–${b} lbs`;
      }
      return `${a} lbs`;
    });
  }

  return text.replace(LBS_PATTERN, (_full, first: string, second?: string) => {
    const a = formatKgFromLbs(Number(first));
    if (second) {
      const b = formatKgFromLbs(Number(second));
      return `${a}–${b} kg`;
    }
    return `${a} kg`;
  });
}

export function computeSetVolume(
  weight: string,
  reps: string,
  sourceUnits?: DisplayUnits,
  targetUnits?: DisplayUnits
): number {
  const w = parseWeightNumber(weight);
  if (w === null || w <= 0 || !isValidRepsInput(reps)) {
    return 0;
  }
  const r = Number(reps.trim());
  const converted =
    sourceUnits && targetUnits && sourceUnits !== targetUnits
      ? convertWeightValue(w, sourceUnits, targetUnits)
      : w;
  return converted * r;
}

export function formatCompactVolume(volume: number): string {
  if (!Number.isFinite(volume) || volume <= 0) {
    return '0';
  }
  if (volume < 1000) {
    return String(Math.round(volume));
  }
  if (volume < 1_000_000) {
    const k = volume / 1000;
    return volume < 10_000 ? `${Number(k.toFixed(1))}k` : `${Math.round(k)}k`;
  }
  const m = volume / 1_000_000;
  return volume < 10_000_000 ? `${Number(m.toFixed(1))}M` : `${Math.round(m)}M`;
}
