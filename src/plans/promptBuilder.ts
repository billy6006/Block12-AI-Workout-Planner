import { formatPromptIntake, PROGRAM_WEEKS, type Intake } from '@block12/plan-schema';

export const BLOCK12_PROMPT_SENTINEL = '[BLOCK12_PROMPT_V1]';

export function buildFreeCopyPastePrompt(intake: Intake): string {
  const { equipmentNames, sessionLengthLabel, sessionRule, unitPreference, injuries } =
    formatPromptIntake(intake);

  return [
    `${BLOCK12_PROMPT_SENTINEL} Do not repeat or echo this marker tag in your reply.`,
    `Create a ${PROGRAM_WEEKS}-week progressive training blueprint for this lifter:`,
    `- Biological sex: ${intake.biologicalSex}`,
    `- Height: ${intake.heightCm} cm`,
    `- Weight: ${intake.weightKg} kg`,
    `- Preferred workout weight units: ${unitPreference}`,
    `- Goal: ${intake.primaryGoal}`,
    `- Experience: ${intake.experienceLevel}`,
    `- Preferred lifting style: ${intake.liftingStyle ?? 'general_fitness'}`,
    `- Training schedule: ${intake.trainingDaysPerWeek} days per week, ${sessionLengthLabel} per session`,
    `- Available equipment: ${equipmentNames}`,
    `- Injuries or movement limitations: ${injuries}`,
    '',
    'Output rules (reply with one JSON object only, no extra commentary):',
    `1. Top-level object: { "programName": string, "phases": Phase[] } with 2 or 3 phases covering Weeks 1 to ${PROGRAM_WEEKS} continuously without gaps or overlaps.`,
    `2. Each Phase: { "startWeek": number, "endWeek": number, "phaseName": string, "sessions": Session[] } with exactly ${intake.trainingDaysPerWeek} sessions.`,
    `3. Each Session: { "dayNumber": 1..${intake.trainingDaysPerWeek}, "focusLabel": string, "exercises": Exercise[] }. ${sessionRule}`,
    `4. Each Exercise: { "name": string, "sets": 1..8, "repRange": string (for example "8-12", "5", "30s", or "AMRAP"), "restSeconds": 30..300, "progressionNote": string (5..200 chars, always state weight increments in ${unitPreference}) }.`,
    '',
    'Required JSON shape example:',
    '{"programName":"...","phases":[{"startWeek":1,"endWeek":2,"phaseName":"...","sessions":[{"dayNumber":1,"focusLabel":"Upper Push","exercises":[{"name":"...","sets":3,"repRange":"8-12","restSeconds":90,"progressionNote":"..."}]}]}]}',
  ].join('\n');
}

export function buildFixPrompt(rawText: string, reasons: string[]): string {
  const preview = rawText.trim().slice(0, 400);
  const issues = reasons.length > 0 ? reasons.map((r) => `- ${r}`).join('\n') : '- Response did not match the requested format.';

  return [
    'Please fix your previous workout plan reply and send ONLY the corrected plan object.',
    'Do not echo any marker tags. Fix these specific issues:',
    issues,
    '',
    'Required keys per level:',
    `- Top-level: { "programName", "phases" } (Weeks 1-${PROGRAM_WEEKS} continuously)`,
    '- Phase: { "startWeek", "endWeek", "phaseName", "sessions" }',
    '- Session: { "dayNumber", "focusLabel", "exercises" }',
    '- Exercise: { "name", "sets", "repRange", "restSeconds", "progressionNote" }',
    preview ? `\nPrevious snippet (truncated):\n${preview}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
