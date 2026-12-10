import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import { formatSupportDiagnostics } from '../diagnostics.ts';

describe('diagnostics formatter', () => {
  it('formats non-PII diagnostic summary with app & schema versions', () => {
    const text = formatSupportDiagnostics({
      tierStatus: 'pro_active',
      syncBadgeState: 'backed_up',
      lastRequestId: 'req-abc-123',
    });
    expect(text).toContain('Block12 Support Diagnostics (non-PII)');
    expect(text).toContain(`Schema Version: ${SCHEMA_VERSION}`);
    expect(text).toContain('Tier Status: pro_active');
    expect(text).toContain('Sync State: backed_up');
    expect(text).toContain('Last Request ID: req-abc-123');
    expect(text).not.toContain('@');
  });
});
