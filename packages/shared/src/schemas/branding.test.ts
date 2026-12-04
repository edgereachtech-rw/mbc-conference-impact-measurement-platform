import { describe, expect, it } from 'vitest';

import {
  contrastWithWhite,
  EMPTY_EVENT_BRANDING,
  eventBrandingIsEmpty,
  eventBrandingSchema,
  parseEventBranding,
} from './branding.js';

const check = (patch: object) =>
  eventBrandingSchema.safeParse({ ...EMPTY_EVENT_BRANDING, ...patch });

describe('event branding', () => {
  it('reads blanks and missing fields as not set', () => {
    expect(eventBrandingSchema.parse({ contactEmail: ' ', logoUrl: '' })).toEqual(
      EMPTY_EVENT_BRANDING,
    );
    expect(eventBrandingIsEmpty(parseEventBranding(null))).toBe(true);
    expect(parseEventBranding({ contactEmail: 'not an address' })).toEqual(EMPTY_EVENT_BRANDING);
  });

  it('keeps a sender name from breaking the mail headers', () => {
    expect(check({ senderName: "M.Bryan Consulting's Events" }).success).toBe(true);
    for (const name of ['A\r\nBcc: x', 'A <b@c.d>', 'A" <', 'x@y.z', 'a, b', 'a;b']) {
      expect(check({ senderName: name }).success, name).toBe(false);
    }
  });

  it('takes an https PNG or JPG logo only', () => {
    expect(check({ logoUrl: 'https://example.com/l.png?v=2' }).success).toBe(true);
    for (const url of ['http://e.com/l.png', 'https://e.com/l.svg', 'https://e.com/l.WEBP', 'x']) {
      expect(check({ logoUrl: url }).success, url).toBe(false);
    }
  });

  it('refuses a button colour white text cannot be read on', () => {
    expect(contrastWithWhite('#000000')).toBeCloseTo(21, 1);
    expect(check({ accentColor: '#002a5e' }).data?.accentColor).toBe('#002A5E');
    expect(check({ accentColor: '#FFDD00' }).success).toBe(false);
    expect(check({ accentColor: 'red' }).success).toBe(false);
    expect(check({ headerColor: '#FFDD00' }).success).toBe(true);
  });

  it('takes web links only, and each network once', () => {
    const linkedin = { network: 'linkedin', url: 'https://linkedin.com/company/x' };
    expect(check({ socialLinks: [linkedin] }).success).toBe(true);
    expect(check({ socialLinks: [linkedin, linkedin] }).success).toBe(false);
    const unsafe = { label: 'a', url: 'javascript:alert(1)' };
    expect(check({ resourceLinks: [unsafe] }).success).toBe(false);
    expect(check({ resourceLinks: [{ label: ' ', url: 'https://e.com' }] }).success).toBe(false);
  });
});
