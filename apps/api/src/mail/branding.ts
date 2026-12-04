import {
  eventNounOf,
  eventTypes,
  parseEventBranding,
  socialNetworkLabels,
  type EventType,
} from '@mbc/shared';

import type { PrismaClient } from '../db.js';
import { addressOf, type MailConfig } from './config.js';
import { approvedSenders, displayNameOf } from './sender.js';
import type { EmailBranding } from './templates/layout.js';

/**
 * The platform's organiser, from the environment with a neutral default. An event's own organiser
 * comes first (2026-12-01, organiserOf); this stands in where it has none or there is no event.
 */
export const organiserName = () => process.env.MAIL_ORGANISER_NAME ?? 'the conference organisers';
const organiser = organiserName;

/** The organiser an event's emails, cards and downloads name (2026-12-01). */
export const organiserOf = (event: { organiser: string }) =>
  event.organiser.trim() || organiserName();

/** The same, for a download that only knows the event's id. */
export async function organiserOfEvent(
  prisma: Pick<PrismaClient, 'event'>,
  eventId: string,
): Promise<string> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { organiser: true },
  });
  return event ? organiserOf(event) : organiserName();
}

/** The event's contact and reply addresses, for a platform email that concerns one event. */
export function contactOf(
  config: MailConfig,
  event: { branding: unknown },
): Pick<EmailBranding, 'contactEmail' | 'replyTo'> {
  const own = parseEventBranding(event.branding);
  return {
    contactEmail: own.contactEmail ?? config.contactEmail,
    replyTo: own.replyTo ?? own.contactEmail ?? undefined,
  };
}

/**
 * The event's sender, or undefined for the platform's. An address that has since left the
 * approved list is not used: the relay would refuse the email.
 */
function senderFor(config: MailConfig, name: string | null, address: string | null) {
  const usable = address && approvedSenders(config).includes(address) ? address : null;
  if (!name && !usable) return undefined;
  return {
    name: name ?? displayNameOf(config.from),
    address: usable ?? addressOf(config.from),
  };
}

function formatDateRange(startsOn: Date, endsOn: Date, timezone: string): string {
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', timeZone: timezone });
  const monthYear = new Intl.DateTimeFormat('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: timezone,
  });
  const sameMonth = monthYear.format(startsOn) === monthYear.format(endsOn);
  return sameMonth
    ? `${day.format(startsOn)}-${day.format(endsOn)} ${monthYear.format(endsOn)}`
    : `${day.format(startsOn)} ${monthYear.format(startsOn)} - ${day.format(endsOn)} ${monthYear.format(endsOn)}`;
}

/** Builds email branding from an event row; event facts stay in the database, not in code. */
export function brandingForEvent(
  config: MailConfig,
  event: {
    name: string;
    startsOn: Date;
    endsOn: Date;
    timezone: string;
    location: string | null;
    /** The event's kind, so the wording says "training" or "webinar" (2026-11-19). */
    eventType?: string | null;
    organiser: string;
    /** The event's own branding, as stored (2026-12-01). */
    branding: unknown;
  },
): EmailBranding {
  const [shortName, ...rest] = event.name.split(':');
  const own = parseEventBranding(event.branding);
  const dates = formatDateRange(event.startsOn, event.endsOn, event.timezone);
  return {
    eventName: shortName?.trim() || event.name,
    eventFullName: rest.join(':').trim() || undefined,
    organiser: organiserOf(event),
    ...contactOf(config, event),
    from: senderFor(config, own.senderName, own.senderAddress),
    logoUrl: own.logoUrl ?? undefined,
    headerColor: own.headerColor ?? undefined,
    accentColor: own.accentColor ?? undefined,
    socialLinks: own.socialLinks.map((l) => ({
      label: socialNetworkLabels[l.network],
      url: l.url,
    })),
    appUrl: config.appUrl,
    footerLine: [event.location, dates].filter(Boolean).join(' | '),
    eventNoun: eventNounOf(
      (eventTypes as readonly string[]).includes(event.eventType ?? '')
        ? (event.eventType as EventType)
        : null,
    ),
  };
}

/** Used when no database is configured (local preview, CI): generic, clearly non-event branding. */
/** What the platform is called in its own emails (decision 2026-11-23). */
export const PLATFORM_NAME = 'MBC Impact Intelligence Platform (IIP)';

/**
 * The platform's own branding (decision 2026-11-23): the sign-in email and the account
 * invitation carry the platform's name, never an event's. A person may be registered for several
 * events and one sign-in opens them all; naming the latest event on the platform (as these emails
 * did) told some delegates they were signing in to an event that was not theirs.
 */
export function genericBranding(config: MailConfig): EmailBranding {
  return {
    eventName: PLATFORM_NAME,
    organiser: organiser(),
    contactEmail: config.contactEmail,
    appUrl: config.appUrl,
  };
}
