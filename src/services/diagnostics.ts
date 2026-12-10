import { SCHEMA_VERSION } from '@block12/plan-schema';

export interface DiagnosticsInput {
  tierStatus: string;
  syncBadgeState: string;
  lastRequestId?: string | null;
}

/** Formats a non-PII diagnostic summary safe to paste into support requests. */
export function formatSupportDiagnostics(input: DiagnosticsInput): string {
  const version = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0';
  return [
    'Block12 Support Diagnostics (non-PII)',
    `App Version: ${version}`,
    `Schema Version: ${SCHEMA_VERSION}`,
    `Tier Status: ${input.tierStatus}`,
    `Sync State: ${input.syncBadgeState}`,
    `Last Request ID: ${input.lastRequestId?.trim() || 'none'}`,
    `Timestamp (UTC): ${new Date().toISOString()}`,
  ].join('\n');
}
