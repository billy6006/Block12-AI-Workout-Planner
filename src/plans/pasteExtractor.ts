import {
  BlueprintSchema,
  MAX_FREE_IMPORT_BYTES,
  validateBlueprintInvariants,
  type Blueprint,
  type Intake,
} from '@block12/plan-schema';
import { BLOCK12_PROMPT_SENTINEL } from './promptBuilder.ts';

type ExtractErrorCode =
  | 'too_large'
  | 'unsupported_file_type'
  | 'repasted_prompt'
  | 'truncated'
  | 'unrelated_text'
  | 'schema_invalid'
  | 'invariant_invalid';

type ExtractResult =
  | { ok: true; blueprint: Blueprint }
  | { ok: false; errorCode: ExtractErrorCode; reasons: string[] };

type ReadPlanFileResult =
  | { ok: true; text: string }
  | { ok: false; errorCode: 'too_large' | 'unsupported_file_type'; reasons: string[] };

const FENCED_BLOCK_REGEX = /```(?:json)?\s*([\s\S]*?)```/gi;
const VALID_EXTENSIONS = ['.json', '.txt'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 32 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function extractCandidateJson(rawText: string): string | null {
  let longestMatch: string | null = null;
  FENCED_BLOCK_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = FENCED_BLOCK_REGEX.exec(rawText)) !== null) {
    const inner = match[1]?.trim() ?? '';
    if (inner.includes('{') && (!longestMatch || inner.length > longestMatch.length)) {
      longestMatch = inner;
    }
  }

  const source = longestMatch ?? rawText;
  const firstBrace = source.indexOf('{');
  if (firstBrace === -1) {
    return null;
  }
  const lastBrace = source.lastIndexOf('}');
  if (lastBrace === -1 || lastBrace < firstBrace) {
    return source.slice(firstBrace).trim();
  }
  return source.slice(firstBrace, lastBrace + 1).trim();
}

function hasUnbalancedBraces(text: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return true;
    }
  }

  return inString || depth !== 0;
}

export async function readValidatedPlanFile(file: File): Promise<ReadPlanFileResult> {
  const lowerName = file.name.toLowerCase();
  const hasValidExt = VALID_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
  if (!hasValidExt) {
    return {
      ok: false,
      errorCode: 'unsupported_file_type',
      reasons: ['Please choose a .json or .txt workout plan file.'],
    };
  }

  if (file.size > MAX_FREE_IMPORT_BYTES) {
    return {
      ok: false,
      errorCode: 'too_large',
      reasons: ['That file is larger than 100 KB.'],
    };
  }

  const text =
    typeof file.text === 'function'
      ? await file.text()
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(reader.error);
          reader.readAsText(file);
        });
  if (new TextEncoder().encode(text).length > MAX_FREE_IMPORT_BYTES) {
    return {
      ok: false,
      errorCode: 'too_large',
      reasons: ['That file is larger than 100 KB.'],
    };
  }
  return { ok: true, text };
}

function pickAlias(
  obj: Record<string, unknown>,
  targetKey: string,
  aliases: string[]
): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, targetKey) && obj[targetKey] !== undefined) {
    return obj[targetKey];
  }
  for (const key of aliases) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      return obj[key];
    }
  }
  return undefined;
}

function normalizeBlueprintAliases(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const root = raw as Record<string, unknown>;
  const phasesRaw = Array.isArray(root.phases) ? root.phases : [];

  return {
    ...root,
    programName: pickAlias(root, 'programName', ['title', 'name']),
    phases: phasesRaw.map((phase) => {
      if (!phase || typeof phase !== 'object' || Array.isArray(phase)) return phase;
      const p = phase as Record<string, unknown>;
      const sessionsRaw = Array.isArray(p.sessions) ? p.sessions : [];
      return {
        ...p,
        phaseName: pickAlias(p, 'phaseName', ['name', 'title']),
        sessions: sessionsRaw.map((session) => {
          if (!session || typeof session !== 'object' || Array.isArray(session)) {
            return session;
          }
          const s = session as Record<string, unknown>;
          const exercisesRaw = Array.isArray(s.exercises) ? s.exercises : [];
          return {
            ...s,
            dayNumber: pickAlias(s, 'dayNumber', ['day']),
            focusLabel: pickAlias(s, 'focusLabel', [
              'focus',
              'sessionName',
              'title',
              'name',
            ]),
            exercises: exercisesRaw.map((ex) => {
              if (!ex || typeof ex !== 'object' || Array.isArray(ex)) return ex;
              const e = ex as Record<string, unknown>;
              const rawRep = pickAlias(e, 'repRange', ['reps']);
              return {
                ...e,
                repRange: typeof rawRep === 'number' ? String(rawRep) : rawRep,
                restSeconds: pickAlias(e, 'restSeconds', ['rest']),
                progressionNote: pickAlias(e, 'progressionNote', [
                  'progression',
                  'notes',
                ]),
              };
            }),
          };
        }),
      };
    }),
  };
}

export function extractBlueprintFromPaste(
  rawText: string,
  intake: Intake
): ExtractResult {
  const byteLength = new TextEncoder().encode(rawText).length;
  if (byteLength > MAX_FREE_IMPORT_BYTES) {
    return {
      ok: false,
      errorCode: 'too_large',
      reasons: ['Pasted text exceeds the 100 KB limit.'],
    };
  }

  if (rawText.includes(BLOCK12_PROMPT_SENTINEL)) {
    return {
      ok: false,
      errorCode: 'repasted_prompt',
      reasons: ['It looks like the instructions were pasted instead of the AI reply.'],
    };
  }

  const candidate = extractCandidateJson(rawText);
  if (!candidate) {
    return {
      ok: false,
      errorCode: 'unrelated_text',
      reasons: ['No workout plan text was found in what you pasted.'],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(candidate);
  } catch {
    if (hasUnbalancedBraces(candidate)) {
      return {
        ok: false,
        errorCode: 'truncated',
        reasons: ['The AI reply appears cut off before finishing.'],
      };
    }
    return {
      ok: false,
      errorCode: 'schema_invalid',
      reasons: ['Could not read valid workout plan formatting from the reply.'],
    };
  }

  if (hasForbiddenKeys(parsedJson)) {
    return {
      ok: false,
      errorCode: 'schema_invalid',
      reasons: ['Workout plan contains forbidden keys.'],
    };
  }

  const normalizedJson = normalizeBlueprintAliases(parsedJson);
  const schemaResult = BlueprintSchema.safeParse(normalizedJson);
  if (!schemaResult.success) {
    const reasons = schemaResult.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || 'plan'}: ${issue.message}`);
    return {
      ok: false,
      errorCode: 'schema_invalid',
      reasons,
    };
  }

  const invariantResult = validateBlueprintInvariants(schemaResult.data, intake);
  if (!invariantResult.ok) {
    return {
      ok: false,
      errorCode: 'invariant_invalid',
      reasons: invariantResult.reasons,
    };
  }

  return { ok: true, blueprint: schemaResult.data };
}
