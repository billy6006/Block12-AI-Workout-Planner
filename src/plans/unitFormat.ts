import type { DisplayUnits } from '@block12/plan-schema';

const KG_PATTERN =
  /\b(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*(?:kg|kgs|kilograms?)\b/gi;
const LBS_PATTERN =
  /\b(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*(?:lbs?|pounds?)\b/gi;

const LBS_PER_KG = 2.20462;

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

/** Converts inline weight mentions (kg <-> lbs) inside workout descriptions to match selected displayUnits. */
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

/** Computes single-set volume (weight * reps), returning 0 for empty or non-positive inputs. */
export function computeSetVolume(weight: string, reps: string): number {
  const w = parseFloat(weight);
  const r = parseFloat(reps);
  if (!Number.isFinite(w) || !Number.isFinite(r) || w <= 0 || r <= 0) {
    return 0;
  }
  return w * r;
}

/** Formats total weight volume compactly (e.g. 0, 850, 2.5k, 13k, 120k, 1.2M). */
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
