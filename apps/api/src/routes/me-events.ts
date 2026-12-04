import {
  DEFAULT_CHECKLIST_TEMPLATE,
  overallAttendance,
  parseEventBranding,
  transferPlanVisible,
  type ChecklistTemplate,
  type MyEvent,
} from '@mbc/shared';
import { Router } from 'express';

import type { AuthConfig } from '../auth/config.js';
import { principalOf, type createAuthMiddleware } from '../auth/middleware.js';
import type { PrismaClient } from '../db.js';
import { HttpError } from '../lib/errors.js';
import { organiserOf } from '../mail/branding.js';

interface Deps {
  prisma: () => PrismaClient;
  config: AuthConfig;
  middleware: ReturnType<typeof createAuthMiddleware>;
  now?: () => Date;
}

/**
 * Visibility pending OQ-25 (backlog D7): whether cancelled registrations and archived events
 * appear in My Events is not decided. Until it is, both are left out, which exposes nothing the
 * decision could later restrict; the records stay in place and every request is authorised on the
 * server, so a later decision changes only this filter.
 */
export const MY_EVENTS_VISIBILITY = {
  cancelledRegistrations: 'hidden',
  archivedEvents: 'hidden',
  draftEvents: 'hidden',
  pendingDecision: 'OQ-25',
} as const;

const EVENT_SELECT = {
  id: true,
  slug: true,
  name: true,
  theme: true,
  startsOn: true,
  endsOn: true,
  timezone: true,
  location: true,
  format: true,
  eventType: true,
  status: true,
  transferPlanVisibility: true,
  transferPlanShownFrom: true,
  transferPlanMode: true,
  transferPlanPosition: true,
  transferPlanTemplate: true,
  organiser: true,
  branding: true,
} as const;

/** What a delegate sees of the event's branding; never its sender or reply settings. */
function brandingOf(event: { organiser: string; branding: unknown }): MyEvent['branding'] {
  const own = parseEventBranding(event.branding);
  return {
    organiser: organiserOf(event),
    contactEmail: own.contactEmail,
    logoUrl: own.logoUrl,
    socialLinks: own.socialLinks,
    resourceLinks: own.resourceLinks,
  };
}

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Today's date (UTC) as YYYY-MM-DD; event dates are stored without a time. */
function today(now: Date): string {
  return isoDate(now);
}

/**
 * My Events (E3-10, D7): every event with a registration linked to the caller's identity. Records
 * are resolved from the session's identity on the server; the event id in the path is only
 * accepted when such a registration exists, otherwise 404. Ordering (decided): upcoming events
 * first, soonest first, then past events with the most recent first.
 */
export function meEventsRouter({ prisma, config, middleware, now }: Deps): Router {
  const router = Router();
  const clock = now ?? (() => new Date());
  const eligibleStatuses = () =>
    config.allowTestRegistrations ? (['active', 'test'] as const) : (['active'] as const);

  async function myEvents(identityId: string | null): Promise<MyEvent[]> {
    if (!identityId) return [];
    const registrations = await prisma().delegate.findMany({
      where: {
        identityId,
        registrationStatus: { in: [...eligibleStatuses()] },
        // A draft event is the organisers' alone until published (2026-11-20): every other
        // delegate route already requires it, so listing it only showed a page that fails.
        event: { status: 'active' },
      },
      select: {
        id: true,
        registrationStatus: true,
        attendanceFormat: true,
        capacity: true,
        organisation: true,
        jobTitle: true,
        department: true,
        country: true,
        signedUpAt: true,
        batch: {
          select: {
            id: true,
            name: true,
            eventDateId: true,
            eventDate: { select: { date: true } },
          },
        },
        event: {
          select: {
            ...EVENT_SELECT,
            dates: { select: { id: true, attendanceClosedAt: true } },
          },
        },
        attendanceRecords: { select: { eventDateId: true, status: true } },
      },
    });
    const current = today(clock());
    const events: MyEvent[] = registrations.map((r) => ({
      id: r.event.id,
      slug: r.event.slug,
      name: r.event.name,
      theme: r.event.theme,
      startsOn: isoDate(r.event.startsOn),
      endsOn: isoDate(r.event.endsOn),
      timezone: r.event.timezone,
      transferPlan: {
        visible: transferPlanVisible(r.event, clock()),
        shownFrom: r.event.transferPlanShownFrom?.toISOString() ?? null,
        // The mode and its place in the journey (2026-11-20); the checklist's own name.
        mode: r.event.transferPlanMode,
        position: r.event.transferPlanPosition,
        title:
          r.event.transferPlanMode === 'commitment'
            ? ((r.event.transferPlanTemplate as ChecklistTemplate | null)?.title ??
              DEFAULT_CHECKLIST_TEMPLATE.title)
            : undefined,
      },
      branding: brandingOf(r.event),
      location: r.event.location,
      format: r.event.format,
      eventType: r.event.eventType,
      period: isoDate(r.event.endsOn) >= current ? 'upcoming' : 'past',
      registration: {
        id: r.id,
        status: r.registrationStatus as 'active' | 'test',
        attendanceFormat: r.attendanceFormat,
        capacity: r.capacity,
        organisation: r.organisation,
        jobTitle: r.jobTitle,
        department: r.department,
        country: r.country,
        signedUpAt: r.signedUpAt ? r.signedUpAt.toISOString() : null,
        batch: r.batch
          ? { id: r.batch.id, name: r.batch.name, date: isoDate(r.batch.eventDate.date) }
          : null,
      },
      attendance: {
        status: overallAttendance(
          // A delegate in a batch has that day alone (2026-11-19).
          r.event.dates
            .filter((d) => !r.batch || r.batch.eventDateId === d.id)
            .map((d) => ({
              closed: d.attendanceClosedAt !== null,
              daily:
                r.attendanceRecords.find((a) => a.eventDateId === d.id)?.status ?? 'not_checked_in',
            })),
        ),
      },
    }));
    events.sort((a, b) => {
      if (a.period !== b.period) return a.period === 'upcoming' ? -1 : 1;
      if (a.period === 'upcoming')
        return a.startsOn < b.startsOn ? -1 : a.startsOn > b.startsOn ? 1 : 0;
      return a.endsOn > b.endsOn ? -1 : a.endsOn < b.endsOn ? 1 : 0;
    });
    return events;
  }

  /** Delegates only: staff accounts have no identity and use the admin screens instead. */
  function identityOf(res: Parameters<typeof principalOf>[0]): string | null {
    const principal = principalOf(res);
    if (principal.role !== 'delegate') {
      throw new HttpError(403, 'forbidden', 'My Events is for registered delegates.');
    }
    return principal.identityId;
  }

  // The dashboard's "How this works" note is closed once per account (2026-11-19).
  router.post('/me/dashboard-note/dismiss', middleware.requireAuth, async (_req, res) => {
    const principal = principalOf(res);
    const at = clock();
    await prisma().userAccount.updateMany({
      where: { id: principal.userId, dashboardNoteDismissedAt: null },
      data: { dashboardNoteDismissedAt: at },
    });
    res.json({ dismissedAt: at.toISOString() });
  });

  router.get('/me/events', middleware.requireAuth, async (_req, res) => {
    res.json({ events: await myEvents(identityOf(res)) });
  });

  router.get('/me/events/:eventId', middleware.requireAuth, async (req, res) => {
    const events = await myEvents(identityOf(res));
    const event = events.find((e) => e.id === String(req.params.eventId));
    if (!event) throw new HttpError(404, 'not_found', 'No event of yours has this id.');
    res.json({ event });
  });

  return router;
}
