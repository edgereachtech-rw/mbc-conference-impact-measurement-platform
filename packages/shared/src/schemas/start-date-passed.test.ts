import { describe, expect, it } from 'vitest';

import { startDatePassed } from './transfer-plans.js';

describe('startDatePassed (2026-12-02)', () => {
  const action = {
    action: 'Run huddles',
    startOn: '2026-12-07' as string | null,
    progressStatus: 'not_started' as const,
  };

  it('is true only after the start day, for a written action still not started', () => {
    expect(startDatePassed(action, '2026-12-07')).toBe(false);
    expect(startDatePassed(action, '2026-12-08')).toBe(true);
    expect(startDatePassed({ ...action, progressStatus: 'started' }, '2026-12-08')).toBe(false);
    expect(startDatePassed({ ...action, startOn: null }, '2026-12-08')).toBe(false);
    expect(startDatePassed({ ...action, action: ' ' }, '2026-12-08')).toBe(false);
  });
});
