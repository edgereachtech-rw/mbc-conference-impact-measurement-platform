import { describe, expect, it } from 'vitest';

import { cleanPhone } from './phone.js';

describe('cleanPhone (2026-12-01)', () => {
  it('keeps one form of a number and guesses no country code', () => {
    expect(cleanPhone('+234 803 123 4567')).toBe('+2348031234567');
    expect(cleanPhone('00234-803-123-4567')).toBe('+2348031234567');
    expect(cleanPhone('+234 (0) 803 123 4567')).toBe('+2348031234567');
    expect(cleanPhone("'+2348031234567")).toBe('+2348031234567');
    expect(cleanPhone('0803 123 4567')).toBe('08031234567');
    expect(cleanPhone('8031234567')).toBe('8031234567');
    expect(cleanPhone('‪+234 803‑123‑4567‬')).toBe('+2348031234567');
  });

  it('refuses what is not one number', () => {
    for (const bad of [
      '',
      'call me',
      '12345',
      '2.34803E+12',
      '08031234567 / 08051234567',
      '08031234567 08051234567',
      '+1234567890123456',
      '-',
    ]) {
      expect(cleanPhone(bad)).toBeNull();
    }
  });
});
