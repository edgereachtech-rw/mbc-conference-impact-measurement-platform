import { z } from 'zod';

import { eventTypes } from './events.js';
import { transferPlanModes, transferPlanPositions } from './transfer-plans.js';

import { participationModes } from './auth.js';
import { resourceLinkSchema, socialLinkSchema } from './branding.js';

/**
 * My Events (backlog E3-10, D7, Increment 1c). The list shows the events linked to the caller's
 * identity through its own registrations; records of later epics (assessments, plans, follow-ups)
 * are added to `MyEvent` as they arrive. Attendance is only ever shown from an attendance record
 * (E6); until one exists it is "not recorded".
 */

export const myEventPeriods = ['upcoming', 'past'] as const;
export type MyEventPeriod = (typeof myEventPeriods)[number];

export const myEventSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  theme: z.string().nullable(),
  /** ISO dates (YYYY-MM-DD) in the event timezone. */
  startsOn: z.string(),
  endsOn: z.string(),
  timezone: z.string(),
  location: z.string().nullable(),
  format: z.enum(['physical', 'virtual', 'hybrid']),
  /** What kind of event, so the wording follows it (2026-11-19): "pre-training assessment". */
  eventType: z.enum(eventTypes).optional(),
  period: z.enum(myEventPeriods),
  /** The caller's own registration for this event. */
  registration: z.object({
    id: z.uuid(),
    /** Pending and cancelled registrations are not listed (E2-5). */
    status: z.enum(['active', 'test']),
    attendanceFormat: z.enum(participationModes),
    capacity: z.enum(['individual', 'nominee', 'other']),
    organisation: z.string().nullable(),
    jobTitle: z.string().nullable(),
    department: z.string().nullable().optional(),
    country: z.string().nullable(),
    signedUpAt: z.string().nullable(),
    /** The batch the delegate comes with, and its day (2026-11-19); null for every day. */
    batch: z.object({ id: z.uuid(), name: z.string(), date: z.string() }).nullable().optional(),
  }),
  /**
   * Attendance comes only from attendance records (E6): pending until the organisers record it
   * or close the dates, then attended, partially attended or absent.
   */
  attendance: z.object({ status: z.enum(['pending', 'attended', 'partial', 'absent']) }),
  /** Whether Transfer Planning is shown to this delegate right now (2026-11-08). */
  transferPlan: z.object({
    visible: z.boolean(),
    shownFrom: z.string().nullable(),
    /** The plan mode and its place in the journey (2026-11-20); absent means full and last. */
    mode: z.enum(transferPlanModes).optional(),
    position: z.enum(transferPlanPositions).optional(),
    /** What the checklist-and-commitment tab is called, from the event's template. */
    title: z.string().optional(),
  }),
  /** The event's own contact, logo and links (2026-12-01); null contact means the platform's. */
  branding: z
    .object({
      organiser: z.string(),
      contactEmail: z.string().nullable(),
      logoUrl: z.string().nullable(),
      socialLinks: z.array(socialLinkSchema),
      resourceLinks: z.array(resourceLinkSchema),
    })
    .optional(),
});
export type MyEvent = z.infer<typeof myEventSchema>;

export const myEventsResponseSchema = z.object({ events: z.array(myEventSchema) });
export type MyEventsResponse = z.infer<typeof myEventsResponseSchema>;

export const myEventResponseSchema = z.object({ event: myEventSchema });
export type MyEventResponse = z.infer<typeof myEventResponseSchema>;
