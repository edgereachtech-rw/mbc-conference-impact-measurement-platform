import { z } from 'zod';

/**
 * An event's own branding and contact details (2026-12-01): who its emails come from and answer
 * to, the logo and colours they carry, and the links its delegates see. Every field is optional;
 * null keeps the platform's setting, so an event nobody has branded looks as it always did.
 */

export const socialNetworks = ['linkedin', 'facebook', 'x', 'instagram', 'youtube'] as const;
export type SocialNetworkName = (typeof socialNetworks)[number];
export const socialNetworkLabels: Record<SocialNetworkName, string> = {
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
  x: 'X (Twitter)',
  instagram: 'Instagram',
  youtube: 'YouTube',
};

export const MAX_RESOURCE_LINKS = 12;

const blankIsNull = (value: unknown) =>
  value === undefined || (typeof value === 'string' && value.trim() === '') ? null : value;

const optionalEmail = z.preprocess(
  blankIsNull,
  z.string().trim().toLowerCase().max(254).pipe(z.email('Enter an email address')).nullable(),
);

const webLink = (max: number) =>
  z.url({ protocol: /^https?$/, error: 'Enter a full link, starting with https://' }).max(max);

/** The name shown beside the sender address; nothing that could break an email header. */
const senderName = z.preprocess(
  blankIsNull,
  z
    .string()
    .trim()
    .max(80)
    .regex(/^[^\p{Cc}<>"@,;]*$/u, 'Use letters, numbers and spaces only, not < > " @ , or ;')
    .nullable(),
);

const notShownInEmail = /\.(svg|webp)$/i;

/** Email clients load the logo from here; several of them show neither SVG nor WEBP. */
const logoUrl = z.preprocess(
  blankIsNull,
  z
    .url({ protocol: /^https$/, error: 'Enter the image link, starting with https://' })
    .max(500)
    .refine((v) => !URL.canParse(v) || !notShownInEmail.test(new URL(v).pathname), {
      error: 'Use a PNG or JPG image: some email programs do not show SVG or WEBP.',
    })
    .nullable(),
);

function luminance(hex: string): number {
  const channel = (at: number) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** Contrast of white text on a #RRGGBB colour (WCAG); 4.5 is the least that reads well. */
export function contrastWithWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

const hexColour = /^#[0-9a-fA-F]{6}$/;
const colour = z.preprocess(
  blankIsNull,
  z.string().trim().regex(hexColour, 'Use a colour such as #002A5E').toUpperCase().nullable(),
);

const accentColour = colour.refine(
  (v) => v === null || !hexColour.test(v) || contrastWithWhite(v) >= 4.5,
  { error: 'Choose a darker colour: the white button text would be hard to read.' },
);

export const socialLinkSchema = z.object({
  network: z.enum(socialNetworks),
  url: webLink(500),
});
export type EventSocialLink = z.infer<typeof socialLinkSchema>;

export const resourceLinkSchema = z.object({
  label: z.string().trim().min(1, 'Name the link').max(120),
  url: webLink(1_000),
});
export type EventResourceLink = z.infer<typeof resourceLinkSchema>;

export const eventBrandingSchema = z.object({
  /** Shown in the event's emails and on its delegate pages. */
  contactEmail: optionalEmail,
  /** Where replies go; null follows the contact address. */
  replyTo: optionalEmail,
  senderName,
  /** One of the server's approved senders (MAIL_ALLOWED_SENDERS). */
  senderAddress: optionalEmail,
  logoUrl,
  /** The band behind the logo in emails. */
  headerColor: colour,
  /** The button and the small heading in emails. */
  accentColor: accentColour,
  socialLinks: z
    .array(socialLinkSchema)
    .max(socialNetworks.length)
    .refine((v) => new Set(v.map((l) => l.network)).size === v.length, {
      error: 'Each network can be added once.',
    })
    .default([]),
  resourceLinks: z.array(resourceLinkSchema).max(MAX_RESOURCE_LINKS).default([]),
});
export type EventBranding = z.infer<typeof eventBrandingSchema>;

export const EMPTY_EVENT_BRANDING: EventBranding = {
  contactEmail: null,
  replyTo: null,
  senderName: null,
  senderAddress: null,
  logoUrl: null,
  headerColor: null,
  accentColor: null,
  socialLinks: [],
  resourceLinks: [],
};

/** The stored JSON as branding; anything unreadable counts as not set. */
export function parseEventBranding(value: unknown): EventBranding {
  if (value === null || value === undefined) return EMPTY_EVENT_BRANDING;
  const parsed = eventBrandingSchema.safeParse(value);
  return parsed.success ? parsed.data : EMPTY_EVENT_BRANDING;
}

export function eventBrandingIsEmpty(branding: EventBranding): boolean {
  return JSON.stringify(branding) === JSON.stringify(EMPTY_EVENT_BRANDING);
}

/** What the branding screen is served: the event's own settings and what stands in for a blank. */
export interface EventBrandingView {
  branding: EventBranding;
  /** The event's organiser, edited in its profile; falls back to the platform's. */
  organiser: string;
  defaults: { contactEmail: string; senderName: string; senderAddress: string };
  /** The addresses an event may send from, the platform's own first. */
  senders: string[];
}
