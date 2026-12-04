import { createHmac } from 'node:crypto';

import {
  attendanceMethodLabels,
  attendanceStatusLabels,
  attendanceBulkSchema,
  attendanceCloseSchema,
  attendanceCorrectionSchema,
  attendanceListQuerySchema,
  attendanceMarkSchema,
  attendanceScanSchema,
  overallAttendance,
  sessionAttendanceSetSchema,
  type AttendanceDate,
  type AttendanceDateCounts,
  type AttendanceDelegateRef,
  type AttendanceOverview,
  type AttendanceRecordView,
  type AttendanceRow,
  type DailyAttendanceStatus,
  type DelegateAttendanceProfile,
  type MyAttendance,
  type SessionAttendanceList,
} from '@mbc/shared';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { z } from 'zod';

import type { AuthConfig } from '../auth/config.js';
import { clientOf, principalOf, type createAuthMiddleware } from '../auth/middleware.js';
import { canRunImports, IMPORT_ROLES } from '../auth/policies.js';
import { hashToken } from '../auth/tokens.js';
import type { PrismaClient } from '../db.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  dayOf,
  isDocumentFormat,
  sendDocument,
  tableDocument,
  whenIn,
} from '../export/submissions.js';
import { isTableFormat, sendTable } from '../export/tables.js';
import { organiserOfEvent } from '../mail/branding.js';
import { audit } from '../lib/audit.js';
import { batchScopeOf, inBatch } from '../lib/batch-scope.js';
import { figureStatuses, type FigureStatuses } from '../lib/eligible.js';
import { HttpError } from '../lib/errors.js';

interface Deps {
  prisma: () => PrismaClient;
  config: AuthConfig;
  middleware: ReturnType<typeof createAuthMiddleware>;
  now?: () => Date;
}

type Eligible = readonly ('active' | 'test')[];
const UUID = /^[0-9a-f-]{36}$/i;
const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const round1 = (n: number) => Math.round(n * 10) / 10;

function validated<T extends z.ZodTypeAny>(schema: T) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      next(new HttpError(422, 'validation_failed', detail));
      return;
    }
    req.body = parsed.data;
    next();
  };
}

const DELEGATE_SELECT = {
  id: true,
  name: true,
  email: true,
  organisation: true,
  attendanceFormat: true,
  registrationStatus: true,
} as const;

const RECORD_SELECT = {
  id: true,
  delegateId: true,
  eventDateId: true,
  status: true,
  mode: true,
  method: true,
  note: true,
  recordedAt: true,
  recordedByUserId: true,
} as const;
type RecordRow = Prisma.AttendanceRecordGetPayload<{ select: typeof RECORD_SELECT }>;

/**
 * The QR code's content for one delegate on one date: a keyed hash, so it carries no personal
 * data, cannot be guessed, and can be shown again without storing it (only its hash is kept).
 */
export function attendanceToken(secret: string, delegateId: string, eventDateId: string): string {
  return createHmac('sha256', secret)
    .update(`attendance:${delegateId}:${eventDateId}`)
    .digest('base64url');
}

function countsOf(
  delegates: ReadonlyArray<{ id: string }>,
  records: ReadonlyMap<string, Pick<RecordRow, 'status' | 'mode'>>,
): AttendanceDateCounts {
  const counts = {
    registered: delegates.length,
    attended: 0,
    partial: 0,
    absent: 0,
    notCheckedIn: 0,
    physical: 0,
    virtual: 0,
    rate: null as number | null,
  };
  for (const d of delegates) {
    const r = records.get(d.id);
    if (!r) counts.notCheckedIn += 1;
    else {
      counts[r.status] += 1;
      if (r.status !== 'absent') counts[r.mode] += 1;
    }
  }
  const present = counts.attended + counts.partial;
  counts.rate = counts.registered ? round1((present / counts.registered) * 100) : null;
  return counts;
}

const FORMATS = ['physical', 'virtual'] as const;
interface CountedDelegate {
  id: string;
  attendanceFormat: 'physical' | 'virtual';
  batch: { eventDateId: string } | null;
}

/** One day's counts with everyone present as attended ("partially" is not shown, 2026-12-01). */
function totalOf(...args: Parameters<typeof countsOf>) {
  const { attended, partial, ...rest } = countsOf(...args);
  return { ...rest, attended: attended + partial };
}

/** A hybrid event's counts of one day, in person and online, by how delegates registered. */
function countsByFormat(
  delegates: readonly CountedDelegate[],
  records: ReadonlyMap<string, Pick<RecordRow, 'status' | 'mode'>>,
) {
  return FORMATS.map((format) => {
    const { registered, attended, partial, absent, notCheckedIn, rate } = countsOf(
      delegates.filter((d) => d.attendanceFormat === format),
      records,
    );
    return { format, registered, attended: attended + partial, absent, notCheckedIn, rate };
  });
}

/** Everyone's attendance over their days: their batch's day, or every day of the event. */
function overallOf(
  dates: ReadonlyArray<{ id: string; attendanceClosedAt: Date | null }>,
  delegates: readonly CountedDelegate[],
  byDate: ReadonlyMap<string, ReadonlyMap<string, Pick<RecordRow, 'status'>>>,
) {
  const overall = {
    registered: delegates.length,
    attended: 0,
    partial: 0,
    absent: 0,
    pending: 0,
    attendees: 0,
    rate: null as number | null,
  };
  for (const delegate of delegates) {
    const days = dates
      .filter((d) => !delegate.batch || delegate.batch.eventDateId === d.id)
      .map((d) => ({
        closed: d.attendanceClosedAt !== null,
        daily: (byDate.get(d.id)?.get(delegate.id)?.status ??
          'not_checked_in') as DailyAttendanceStatus,
      }));
    overall[overallAttendance(days)] += 1;
    if (days.some((x) => x.daily === 'attended' || x.daily === 'partial')) overall.attendees += 1;
  }
  overall.rate = overall.registered ? round1((overall.attendees / overall.registered) * 100) : null;
  return overall;
}

/** Attended at least one day, absent, or neither yet. */
const simpleOverall = (o: ReturnType<typeof overallOf>) => ({
  registered: o.registered,
  attended: o.attendees,
  absent: o.absent,
  pending: o.registered - o.attendees - o.absent,
  rate: o.rate,
});

const overallByFormat = (
  dates: Parameters<typeof overallOf>[0],
  delegates: readonly CountedDelegate[],
  byDate: Parameters<typeof overallOf>[2],
) =>
  FORMATS.map((format) => ({
    format,
    ...simpleOverall(
      overallOf(
        dates,
        delegates.filter((d) => d.attendanceFormat === format),
        byDate,
      ),
    ),
  }));

function recordsByDate<T extends { eventDateId: string; delegateId: string }>(
  records: readonly T[],
) {
  const byDate = new Map<string, Map<string, T>>();
  for (const r of records) {
    const m = byDate.get(r.eventDateId) ?? new Map<string, T>();
    m.set(r.delegateId, r);
    byDate.set(r.eventDateId, m);
  }
  return byDate;
}

/** Whether a listed registration counts: test ones only where the event says so (2026-12-01). */
const isCounted = (statuses: FigureStatuses) => (d: { registrationStatus: string }) =>
  (statuses as readonly string[]).includes(d.registrationStatus);

/**
 * Attendance management (attendance requirements, 2026-10-30), admins only: per-date lists
 * with QR check-in, manual and bulk marking, corrections with an audit trail, closure with
 * absences, session attendance, overviews and per-delegate profiles; plus the delegate's own
 * read-only view with their QR codes.
 */
export function attendanceRouter({ prisma, config, middleware, now }: Deps): Router {
  const router = Router();
  const clock = now ?? (() => new Date());
  // Attendance is an admin act on a registration, not a sign-in: a test delegate is checked in,
  // listed and corrected like anyone else, whatever the sign-in flag says (decision of
  // 2026-11-06). Whether they count is the event's switch, applied to every count here and to
  // the register (2026-12-01).
  const eligible: Eligible = ['active', 'test'];
  const guard = middleware.requireRole(...IMPORT_ROLES);

  function requireAdmin(res: Response) {
    const principal = principalOf(res);
    if (!canRunImports(principal)) throw new HttpError(403, 'forbidden', 'Admins only.');
    return principal;
  }

  async function loadEvent(eventId: string) {
    if (!UUID.test(eventId)) throw new HttpError(404, 'not_found', 'Event not found.');
    const event = await prisma().event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        name: true,
        status: true,
        format: true,
        countTestDelegates: true,
        dates: {
          orderBy: { date: 'asc' },
          select: { id: true, date: true, attendanceClosedAt: true },
        },
        sessions: {
          orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            eventDateId: true,
            title: true,
            sessionType: true,
            startTime: true,
            endTime: true,
            eventDate: { select: { date: true } },
          },
        },
      },
    });
    if (!event) throw new HttpError(404, 'not_found', 'Event not found.');
    return event;
  }
  type EventRow = Awaited<ReturnType<typeof loadEvent>>;

  function dateOf(event: EventRow, dateId: string) {
    const date = event.dates.find((d) => d.id === dateId);
    if (!date) throw new HttpError(404, 'not_found', 'Event date not found.');
    return date;
  }

  async function registered(eventId: string) {
    return prisma().delegate.findMany({
      where: { eventId, registrationStatus: { in: [...eligible] } },
      select: { ...DELEGATE_SELECT, batch: { select: { eventDateId: true } } },
      orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
    });
  }
  type Registered = Awaited<ReturnType<typeof registered>>[number];
  /** The delegates of a date: those in no batch, and those whose batch is on it (2026-11-19). */
  const onDate = (delegates: readonly Registered[], dateId: string) =>
    delegates.filter((d) => !d.batch || d.batch.eventDateId === dateId);
  /** The days a delegate takes part in: their batch's day, or every day. */
  const daysOf = (event: EventRow, delegate: { batch: { eventDateId: string } | null }) =>
    event.dates.filter((d) => !delegate.batch || delegate.batch.eventDateId === d.id);
  const refOf = ({ batch: _batch, ...delegate }: Registered): AttendanceDelegateRef => delegate;

  async function emailsOf(userIds: Iterable<string>) {
    const ids = [...new Set(userIds)];
    if (!ids.length) return new Map<string, string>();
    const accounts = await prisma().userAccount.findMany({
      where: { id: { in: ids } },
      select: { id: true, email: true },
    });
    return new Map(accounts.map((a) => [a.id, a.email]));
  }

  const recordView = (r: RecordRow, emails: ReadonlyMap<string, string>): AttendanceRecordView => ({
    id: r.id,
    status: r.status,
    mode: r.mode,
    method: r.method,
    note: r.note,
    recordedAt: r.recordedAt.toISOString(),
    recordedBy: emails.get(r.recordedByUserId) ?? null,
  });
  const dailyOf = (r: RecordRow | undefined): DailyAttendanceStatus =>
    r?.status ?? 'not_checked_in';

  async function recordsFor(eventId: string, eventDateId?: string) {
    const rows = await prisma().attendanceRecord.findMany({
      where: { eventId, ...(eventDateId ? { eventDateId } : {}) },
      select: RECORD_SELECT,
    });
    return rows;
  }

  /** One day's counts; a hybrid event's also in person and online apart (2026-12-01). */
  const dayCounts = (
    event: EventRow,
    delegates: readonly CountedDelegate[],
    records: ReadonlyMap<string, RecordRow>,
  ): AttendanceDateCounts => ({
    ...countsOf(delegates, records),
    ...(event.format === 'hybrid' ? { byFormat: countsByFormat(delegates, records) } : {}),
  });

  /** Counts per date and the overall picture; shared by the overview route and the dashboard. */
  async function overviewOf(event: EventRow): Promise<AttendanceOverview> {
    const counted = figureStatuses(event);
    const [all, records, sessionCounts] = await Promise.all([
      registered(event.id),
      recordsFor(event.id),
      prisma().sessionAttendance.groupBy({
        by: ['sessionId'],
        where: { eventId: event.id, delegate: { registrationStatus: { in: [...counted] } } },
        _count: { _all: true },
      }),
    ]);
    const delegates = all.filter(isCounted(counted));
    const byDate = recordsByDate(records);
    const dates: AttendanceDate[] = event.dates.map((d) => ({
      id: d.id,
      date: isoDate(d.date),
      closedAt: d.attendanceClosedAt ? d.attendanceClosedAt.toISOString() : null,
      counts: dayCounts(event, onDate(delegates, d.id), byDate.get(d.id) ?? new Map()),
    }));
    const overall: AttendanceOverview['overall'] = {
      ...overallOf(event.dates, delegates, byDate),
      ...(event.format === 'hybrid'
        ? { byFormat: overallByFormat(event.dates, delegates, byDate) }
        : {}),
    };
    const attendedBySession = new Map(sessionCounts.map((s) => [s.sessionId, s._count._all]));
    return {
      dates,
      overall,
      sessions: event.sessions.map((s) => ({
        id: s.id,
        eventDateId: s.eventDateId,
        date: isoDate(s.eventDate.date),
        title: s.title,
        sessionType: s.sessionType,
        startTime: s.startTime,
        endTime: s.endTime,
        attended: attendedBySession.get(s.id) ?? 0,
      })),
      generatedAt: clock().toISOString(),
    };
  }

  /** Validates a scanned code against the event and the selected date; the delegate it names. */
  async function resolveScan(event: EventRow, token: string, eventDateId: string) {
    const date = dateOf(event, eventDateId);
    const found = await prisma().attendanceToken.findUnique({
      where: { tokenHash: hashToken(token) },
      select: {
        eventId: true,
        eventDateId: true,
        revokedAt: true,
        delegate: { select: DELEGATE_SELECT },
        eventDate: { select: { date: true } },
      },
    });
    if (!found || found.eventId !== event.id) {
      throw new HttpError(404, 'invalid_code', 'This code is not a delegate code for this event.');
    }
    if (found.revokedAt) throw new HttpError(409, 'code_revoked', 'This code is no longer valid.');
    if (found.eventDateId !== date.id) {
      throw new HttpError(
        409,
        'wrong_date',
        `This code is for ${isoDate(found.eventDate.date)}, not the selected date.`,
      );
    }
    if (!eligible.includes(found.delegate.registrationStatus as Eligible[number])) {
      throw new HttpError(409, 'not_registered', 'This registration is not active.');
    }
    const record = await prisma().attendanceRecord.findUnique({
      where: { delegateId_eventDateId: { delegateId: found.delegate.id, eventDateId: date.id } },
      select: RECORD_SELECT,
    });
    return { date, delegate: found.delegate, record };
  }

  // ---------------------------------------------------------------- admin: overview and lists

  /**
   * The attendance register as a designed PDF or Word document (2026-11-21): one table per
   * date, every delegate expected that day (their batch's day, or every day) with their status,
   * how it was recorded and when. Test delegates are left out unless the event counts them. A
   * hybrid event's register opens with a summary of in person and online (2026-12-01). Also as
   * Excel or CSV: one row per delegate and day, the summary on a sheet of its own. Audited.
   */
  router.get('/events/:eventId/attendance/register.:format', guard, async (req, res) => {
    const principal = requireAdmin(res);
    const format = String(req.params.format);
    if (!isDocumentFormat(format) && !isTableFormat(format))
      throw new HttpError(404, 'not_found', 'No such format.');
    const event = await loadEvent(String(req.params.eventId));
    const scope = await batchScopeOf(prisma(), event.id, req.query.batch);
    const [detail, delegates, records] = await Promise.all([
      prisma().event.findUniqueOrThrow({
        where: { id: event.id },
        select: { name: true, timezone: true },
      }),
      prisma().delegate.findMany({
        where: {
          eventId: event.id,
          registrationStatus: { in: [...figureStatuses(event)] },
          ...inBatch(scope),
        },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          organisation: true,
          jobTitle: true,
          department: true,
          attendanceFormat: true,
          batch: { select: { name: true, eventDateId: true } },
        },
        orderBy: { name: 'asc' },
      }),
      prisma().attendanceRecord.findMany({
        where: { eventId: event.id },
        select: {
          delegateId: true,
          eventDateId: true,
          status: true,
          mode: true,
          method: true,
          recordedAt: true,
          note: true,
        },
      }),
    ]);
    // The batches whose day it is, named in the day's heading (2026-11-22).
    const batchRows = await prisma().eventBatch.findMany({
      where: { eventId: event.id },
      orderBy: { order: 'asc' },
      select: { name: true, eventDateId: true },
    });
    const batchesOn = (dateId: string) => {
      const names = batchRows.filter((b) => b.eventDateId === dateId).map((b) => b.name);
      return names.length ? ` · ${names.join(', ')}` : '';
    };
    const recordOf = new Map(records.map((r) => [`${r.delegateId}:${r.eventDateId}`, r]));
    // A batch's register is its own day (2026-11-22).
    const days = scope ? event.dates.filter((d) => d.id === scope.eventDateId) : event.dates;
    const percent = (rate: number | null) => (rate === null ? '' : `${rate}%`);
    const byDate = recordsByDate(records);
    const taking = { physical: 'In person', virtual: 'Online' } as const;
    // A hybrid event: how in person and online compare, over the days and on each day.
    const summaries =
      event.format === 'hybrid'
        ? [
            {
              heading: 'Summary: in person and online',
              summary:
                'Counted by how each delegate registered to take part. A delegate with no record on a day that is still open is "not checked in" (or pending), not absent.',
              header: [
                'Taking part',
                'Registered',
                days.length > 1 ? 'Attended at least one day' : 'Attended',
                'Absent',
                'Pending',
                'Attended %',
              ],
              rows: [
                ...overallByFormat(days, delegates, byDate).map((o) => ({
                  label: taking[o.format] as string,
                  o,
                })),
                { label: 'Total', o: simpleOverall(overallOf(days, delegates, byDate)) },
              ].map(({ label, o }) => [
                label,
                ...[o.registered, o.attended, o.absent, o.pending].map(String),
                percent(o.rate),
              ]),
            },
            ...days.map((d) => {
              const expected = delegates.filter((x) => !x.batch || x.batch.eventDateId === d.id);
              const dayRecords = byDate.get(d.id) ?? new Map();
              return {
                summary: `${dayOf(d.date)}${batchesOn(d.id)}${d.attendanceClosedAt ? ' (closed)' : ' (still open)'}`,
                header: [
                  'Taking part',
                  'Registered',
                  'Attended',
                  'Absent',
                  'Not checked in',
                  'Attended %',
                ],
                rows: [
                  ...countsByFormat(expected, dayRecords).map((c) => ({
                    label: taking[c.format] as string,
                    c,
                  })),
                  { label: 'Total', c: totalOf(expected, dayRecords) },
                ].map(({ label, c }) => [
                  label,
                  ...[c.registered, c.attended, c.absent, c.notCheckedIn].map(String),
                  percent(c.rate),
                ]),
              };
            }),
          ]
        : [];
    const exported = () =>
      audit(prisma(), {
        action: 'attendance.exported',
        entityType: 'event',
        entityId: event.id,
        eventId: event.id,
        actorUserId: principal.userId,
        newValue: { format, delegates: delegates.length },
        ...clientOf(res),
      });
    if (isTableFormat(format)) {
      const rows = days.flatMap((d) =>
        delegates
          .filter((x) => !x.batch || x.batch.eventDateId === d.id)
          .map((x) => {
            const r = recordOf.get(`${x.id}:${d.id}`);
            return [
              isoDate(d.date),
              x.name,
              x.email,
              x.phone ?? '',
              x.organisation ?? '',
              x.jobTitle ?? '',
              x.department ?? '',
              x.batch?.name ?? '',
              taking[x.attendanceFormat],
              attendanceStatusLabels[r ? r.status : 'not_checked_in'],
              r ? attendanceMethodLabels[r.method] : '',
              r ? whenIn(r.recordedAt, detail.timezone) : '',
            ];
          }),
      );
      // Numbers as numbers, so the summary can be totalled and charted.
      const cell = (c: string) => (/^\d+$/.test(c) ? Number(c) : c);
      const summaryRows = summaries.flatMap((s) => [
        [s.summary],
        [...s.header],
        ...s.rows.map((row) => row.map(cell)),
        [],
      ]);
      await exported();
      await sendTable(
        res,
        format,
        {
          name: 'Attendance',
          header: [
            'Date',
            'Name',
            'Email',
            'Phone',
            'Organisation',
            'Job title',
            'Department',
            'Batch',
            'Taking part',
            'Status',
            'Recorded by',
            `When (${detail.timezone})`,
          ],
          rows,
        },
        `${detail.name}${scope ? ` ${scope.name}` : ''} attendance`,
        await organiserOfEvent(prisma(), event.id),
        summaryRows.length ? [{ name: 'In person and online', rows: summaryRows }] : [],
      );
      return;
    }
    const sections = days.map((d) => {
      const expected = delegates.filter((x) => !x.batch || x.batch.eventDateId === d.id);
      const rows = expected.map((x) => {
        const r = recordOf.get(`${x.id}:${d.id}`);
        return [
          x.name,
          x.organisation ?? '',
          x.batch?.name ?? '',
          x.attendanceFormat === 'virtual' ? 'Online' : 'In person',
          attendanceStatusLabels[r ? r.status : 'not_checked_in'],
          r ? attendanceMethodLabels[r.method] : '',
          r ? whenIn(r.recordedAt, detail.timezone) : '',
        ];
      });
      const present = expected.filter((x) => {
        const st = recordOf.get(`${x.id}:${d.id}`)?.status;
        return st === 'attended' || st === 'partial';
      }).length;
      return {
        heading: `${dayOf(d.date)}${batchesOn(d.id)}`,
        summary: `${present} of ${expected.length} expected delegates present${d.attendanceClosedAt ? '; the day is closed' : '; the day is still open'}.`,
        header: ['Delegate', 'Organisation', 'Batch', 'Format', 'Status', 'Recorded by', 'When'],
        rows,
        empty: 'No delegate is expected on this day.',
      };
    });
    const attendedAny = new Set(
      records
        .filter((r) => r.status === 'attended' || r.status === 'partial')
        .map((r) => r.delegateId),
    );
    const { blocks, meta } = tableDocument({
      organiser: await organiserOfEvent(prisma(), event.id),
      batch: scope?.name ?? null,
      eventName: detail.name,
      timezone: detail.timezone,
      generatedAt: clock(),
      eyebrow: 'Attendance register',
      title: `${detail.name}: attendance`,
      lead: 'Who attended each day, from the attendance records: check-in, the organisers’ marking and corrections.',
      facts: [{ label: 'Days', value: String(event.dates.length) }],
      figures: [
        { value: String(delegates.length), label: 'Registered delegates' },
        {
          value: String(delegates.filter((x) => attendedAny.has(x.id)).length),
          label: 'Attended at least one day',
        },
        {
          value: String(event.dates.filter((d) => d.attendanceClosedAt).length),
          label: 'Days closed',
        },
      ],
      sections: [...summaries, ...sections],
    });
    await exported();
    await sendDocument(res, format, blocks, meta, `${detail.name} attendance`);
  });

  router.get('/events/:eventId/attendance', guard, async (req, res) => {
    requireAdmin(res);
    const event = await loadEvent(String(req.params.eventId));
    res.json({ overview: await overviewOf(event) });
  });

  router.get('/events/:eventId/attendance/dates/:dateId', guard, async (req, res) => {
    requireAdmin(res);
    const event = await loadEvent(String(req.params.eventId));
    const date = dateOf(event, String(req.params.dateId));
    const query = attendanceListQuerySchema.safeParse(req.query);
    if (!query.success) throw new HttpError(422, 'validation_failed', 'Invalid filters.');
    const [delegates, records] = await Promise.all([
      registered(event.id),
      recordsFor(event.id, date.id),
    ]);
    const byDelegate = new Map(records.map((r) => [r.delegateId, r]));
    const emails = await emailsOf(records.map((r) => r.recordedByUserId));
    const q = query.data.q?.toLowerCase();
    // Every delegate of the day is listed, test ones too, so they can be checked in; only the
    // counts leave test delegates out.
    const onThisDate = onDate(delegates, date.id);
    const rows: AttendanceRow[] = onThisDate
      .filter((d) => !query.data.format || d.attendanceFormat === query.data.format)
      .filter(
        (d) =>
          !q ||
          d.name.toLowerCase().includes(q) ||
          d.email.toLowerCase().includes(q) ||
          (d.organisation ?? '').toLowerCase().includes(q),
      )
      .map((d) => {
        const r = byDelegate.get(d.id);
        return { delegate: refOf(d), daily: dailyOf(r), record: r ? recordView(r, emails) : null };
      })
      .filter((row) => {
        const shown = row.daily === 'partial' ? 'attended' : row.daily;
        return !query.data.status || shown === query.data.status;
      });
    res.json({
      date: {
        id: date.id,
        date: isoDate(date.date),
        closedAt: date.attendanceClosedAt ? date.attendanceClosedAt.toISOString() : null,
      },
      counts: dayCounts(event, onThisDate.filter(isCounted(figureStatuses(event))), byDelegate),
      rows,
    });
  });

  // ---------------------------------------------------------------- admin: recording

  async function createRecord(
    res: Response,
    event: EventRow,
    date: EventRow['dates'][number],
    delegate: AttendanceDelegateRef,
    input: {
      status: 'attended' | 'partial';
      method: 'qr' | 'manual' | 'bulk';
      mode?: 'physical' | 'virtual';
      note?: string | null;
    },
  ) {
    const principal = requireAdmin(res);
    const at = clock();
    return prisma().$transaction(async (tx) => {
      const row = await tx.attendanceRecord.create({
        data: {
          eventId: event.id,
          delegateId: delegate.id,
          eventDateId: date.id,
          status: input.status,
          mode: input.mode ?? delegate.attendanceFormat,
          method: input.method,
          note: input.note ?? null,
          recordedByUserId: principal.userId,
          recordedAt: at,
        },
        select: RECORD_SELECT,
      });
      await audit(tx, {
        action: 'attendance.recorded',
        entityType: 'attendance_record',
        entityId: row.id,
        eventId: event.id,
        actorUserId: principal.userId,
        newValue: {
          delegateId: delegate.id,
          eventDateId: date.id,
          date: isoDate(date.date),
          status: row.status,
          mode: row.mode,
          method: row.method,
        },
        ...clientOf(res),
      });
      return row;
    });
  }

  router.post(
    '/events/:eventId/attendance/scan',
    guard,
    validated(attendanceScanSchema),
    async (req, res) => {
      requireAdmin(res);
      const event = await loadEvent(String(req.params.eventId));
      const { token, eventDateId } = req.body as z.infer<typeof attendanceScanSchema>;
      const { date, delegate, record } = await resolveScan(event, token, eventDateId);
      const emails = record ? await emailsOf([record.recordedByUserId]) : new Map<string, string>();
      res.json({
        delegate,
        date: { id: date.id, date: isoDate(date.date) },
        record: record ? recordView(record, emails) : null,
      });
    },
  );

  router.post(
    '/events/:eventId/attendance/check-in',
    guard,
    validated(attendanceScanSchema),
    async (req, res) => {
      const event = await loadEvent(String(req.params.eventId));
      const { token, eventDateId } = req.body as z.infer<typeof attendanceScanSchema>;
      const { date, delegate, record } = await resolveScan(event, token, eventDateId);
      if (record) {
        throw new HttpError(
          409,
          'already_recorded',
          'Attendance is already recorded for this date.',
        );
      }
      const row = await createRecord(res, event, date, delegate, {
        status: 'attended',
        method: 'qr',
        mode: 'physical',
      });
      const emails = await emailsOf([row.recordedByUserId]);
      res.status(201).json({ delegate, record: recordView(row, emails) });
    },
  );

  router.post(
    '/events/:eventId/attendance/dates/:dateId/mark',
    guard,
    validated(attendanceMarkSchema),
    async (req, res) => {
      const event = await loadEvent(String(req.params.eventId));
      const date = dateOf(event, String(req.params.dateId));
      const input = req.body as z.infer<typeof attendanceMarkSchema>;
      const delegate = await prisma().delegate.findFirst({
        where: {
          id: input.delegateId,
          eventId: event.id,
          registrationStatus: { in: [...eligible] },
        },
        select: DELEGATE_SELECT,
      });
      if (!delegate) throw new HttpError(404, 'not_found', 'No active registration with this id.');
      const existing = await prisma().attendanceRecord.findUnique({
        where: { delegateId_eventDateId: { delegateId: delegate.id, eventDateId: date.id } },
        select: { id: true },
      });
      if (existing) {
        throw new HttpError(
          409,
          'already_recorded',
          'Attendance is already recorded for this date; use a correction to change it.',
        );
      }
      const row = await createRecord(res, event, date, delegate, {
        status: input.status,
        method: 'manual',
        note: input.note,
      });
      const emails = await emailsOf([row.recordedByUserId]);
      res.status(201).json({ record: recordView(row, emails) });
    },
  );

  router.post(
    '/events/:eventId/attendance/dates/:dateId/bulk',
    guard,
    validated(attendanceBulkSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const event = await loadEvent(String(req.params.eventId));
      const date = dateOf(event, String(req.params.dateId));
      const input = req.body as z.infer<typeof attendanceBulkSchema>;
      const ids = [...new Set(input.delegateIds)];
      const [delegates, existing] = await Promise.all([
        prisma().delegate.findMany({
          where: { id: { in: ids }, eventId: event.id, registrationStatus: { in: [...eligible] } },
          select: DELEGATE_SELECT,
        }),
        prisma().attendanceRecord.findMany({
          where: { eventDateId: date.id, delegateId: { in: ids } },
          select: { delegateId: true },
        }),
      ]);
      const known = new Map(delegates.map((d) => [d.id, d]));
      const recorded = new Set(existing.map((r) => r.delegateId));
      const skipped: Array<{ delegateId: string; reason: string }> = [];
      const toCreate: AttendanceDelegateRef[] = [];
      for (const id of ids) {
        const d = known.get(id);
        if (!d) skipped.push({ delegateId: id, reason: 'No active registration with this id.' });
        else if (recorded.has(id)) skipped.push({ delegateId: id, reason: 'Already recorded.' });
        else toCreate.push(d);
      }
      const at = clock();
      await prisma().$transaction(async (tx) => {
        if (toCreate.length) {
          await tx.attendanceRecord.createMany({
            data: toCreate.map((d) => ({
              eventId: event.id,
              delegateId: d.id,
              eventDateId: date.id,
              status: input.status,
              mode: d.attendanceFormat,
              method: 'bulk' as const,
              recordedByUserId: principal.userId,
              recordedAt: at,
            })),
          });
        }
        await audit(tx, {
          action: 'attendance.bulk_recorded',
          entityType: 'event_date',
          entityId: date.id,
          eventId: event.id,
          actorUserId: principal.userId,
          newValue: {
            date: isoDate(date.date),
            status: input.status,
            created: toCreate.map((d) => d.id),
            skipped,
          },
          ...clientOf(res),
        });
      });
      res.status(201).json({ created: toCreate.length, skipped });
    },
  );

  router.patch(
    '/events/:eventId/attendance/records/:recordId',
    guard,
    validated(attendanceCorrectionSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const event = await loadEvent(String(req.params.eventId));
      const recordId = String(req.params.recordId);
      if (!UUID.test(recordId))
        throw new HttpError(404, 'not_found', 'Attendance record not found.');
      const current = await prisma().attendanceRecord.findFirst({
        where: { id: recordId, eventId: event.id },
        select: RECORD_SELECT,
      });
      if (!current) throw new HttpError(404, 'not_found', 'Attendance record not found.');
      const input = req.body as z.infer<typeof attendanceCorrectionSchema>;
      const next = { status: input.status, mode: input.mode ?? current.mode };
      if (next.status === current.status && next.mode === current.mode) {
        throw new HttpError(409, 'no_change', 'The record already has these values.');
      }
      const at = clock();
      // A correction to absent withdraws the day, and session attendance presupposes the day
      // (decision of 2026-11-05): the delegate's session records for that date go with it.
      let sessionsRemoved = 0;
      const row = await prisma().$transaction(async (tx) => {
        const updated = await tx.attendanceRecord.update({
          where: { id: current.id },
          data: {
            status: next.status,
            mode: next.mode,
            method: 'correction',
            note: input.reason,
            recordedByUserId: principal.userId,
            recordedAt: at,
          },
          select: RECORD_SELECT,
        });
        if (next.status === 'absent') {
          const gone = await tx.sessionAttendance.deleteMany({
            where: {
              delegateId: current.delegateId,
              session: { eventDateId: current.eventDateId },
            },
          });
          sessionsRemoved = gone.count;
        }
        await audit(tx, {
          action: 'attendance.corrected',
          entityType: 'attendance_record',
          entityId: current.id,
          eventId: event.id,
          actorUserId: principal.userId,
          oldValue: {
            delegateId: current.delegateId,
            eventDateId: current.eventDateId,
            status: current.status,
            mode: current.mode,
            method: current.method,
            recordedAt: current.recordedAt.toISOString(),
            recordedByUserId: current.recordedByUserId,
          },
          newValue: {
            sessionsRemoved,
            delegateId: current.delegateId,
            eventDateId: current.eventDateId,
            status: next.status,
            mode: next.mode,
            reason: input.reason,
          },
          ...clientOf(res),
        });
        return updated;
      });
      const emails = await emailsOf([row.recordedByUserId]);
      res.json({ record: recordView(row, emails), sessionsRemoved });
    },
  );

  router.post(
    '/events/:eventId/attendance/dates/:dateId/close',
    guard,
    validated(attendanceCloseSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const event = await loadEvent(String(req.params.eventId));
      const date = dateOf(event, String(req.params.dateId));
      if (date.attendanceClosedAt) {
        throw new HttpError(409, 'already_closed', 'Attendance for this date is already closed.');
      }
      const { markAbsent } = req.body as z.infer<typeof attendanceCloseSchema>;
      const [delegates, records] = await Promise.all([
        registered(event.id),
        recordsFor(event.id, date.id),
      ]);
      const recorded = new Set(records.map((r) => r.delegateId));
      const missing = onDate(delegates, date.id).filter((d) => !recorded.has(d.id));
      const at = clock();
      await prisma().$transaction(async (tx) => {
        await tx.eventDate.update({
          where: { id: date.id },
          data: { attendanceClosedAt: at, attendanceClosedByUserId: principal.userId },
        });
        if (markAbsent && missing.length) {
          await tx.attendanceRecord.createMany({
            data: missing.map((d) => ({
              eventId: event.id,
              delegateId: d.id,
              eventDateId: date.id,
              status: 'absent' as const,
              mode: d.attendanceFormat,
              method: 'closure' as const,
              recordedByUserId: principal.userId,
              recordedAt: at,
            })),
          });
        }
        await audit(tx, {
          action: 'attendance.date_closed',
          entityType: 'event_date',
          entityId: date.id,
          eventId: event.id,
          actorUserId: principal.userId,
          newValue: {
            date: isoDate(date.date),
            markAbsent,
            markedAbsent: markAbsent ? missing.length : 0,
            registered: delegates.length,
            recorded: recorded.size,
          },
          ...clientOf(res),
        });
      });
      res.json({ closedAt: at.toISOString(), markedAbsent: markAbsent ? missing.length : 0 });
    },
  );

  // ---------------------------------------------------------------- admin: sessions

  router.get('/events/:eventId/attendance/sessions/:sessionId', guard, async (req, res) => {
    requireAdmin(res);
    const event = await loadEvent(String(req.params.eventId));
    const session = event.sessions.find((s) => s.id === String(req.params.sessionId));
    if (!session) throw new HttpError(404, 'not_found', 'Session not found.');
    // Session attendance presupposes the day (decision of 2026-11-05): only delegates checked in
    // on the session's date are listed, so an admin cannot record someone who was not there.
    const [registeredCount, presentThatDay, rows] = await Promise.all([
      prisma().delegate.count({
        where: { eventId: event.id, registrationStatus: { in: [...figureStatuses(event)] } },
      }),
      presentOn(event.id, session.eventDateId),
      prisma().sessionAttendance.findMany({
        where: { sessionId: session.id },
        select: { delegateId: true, recordedAt: true, recordedByUserId: true },
      }),
    ]);
    const delegates = presentThatDay;
    const countedPresent = delegates.filter(isCounted(figureStatuses(event)));
    const byDelegate = new Map(rows.map((r) => [r.delegateId, r]));
    const countedAttended = countedPresent.filter((d) => byDelegate.has(d.id)).length;
    const emails = await emailsOf(rows.map((r) => r.recordedByUserId));
    const list: SessionAttendanceList = {
      session: {
        id: session.id,
        eventDateId: session.eventDateId,
        date: isoDate(session.eventDate.date),
        title: session.title,
        startTime: session.startTime,
        endTime: session.endTime,
      },
      rows: delegates.map((d) => {
        const r = byDelegate.get(d.id);
        return {
          delegate: d,
          attended: Boolean(r),
          recordedAt: r ? r.recordedAt.toISOString() : null,
          recordedBy: r ? (emails.get(r.recordedByUserId) ?? null) : null,
        };
      }),
      counts: {
        registered: registeredCount,
        present: countedPresent.length,
        attended: countedAttended,
        rate: countedPresent.length
          ? round1((countedAttended / countedPresent.length) * 100)
          : null,
      },
    };
    res.json(list);
  });

  /** Eligible delegates with a day record of attended or partial on one event date, by name. */
  async function presentOn(eventId: string, eventDateId: string) {
    const records = await prisma().attendanceRecord.findMany({
      where: {
        eventDateId,
        status: { in: ['attended', 'partial'] },
        delegate: { eventId, registrationStatus: { in: [...eligible] } },
      },
      select: { delegate: { select: DELEGATE_SELECT } },
    });
    return records
      .map((r) => r.delegate)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  router.post(
    '/events/:eventId/attendance/sessions/:sessionId',
    guard,
    validated(sessionAttendanceSetSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const event = await loadEvent(String(req.params.eventId));
      const session = event.sessions.find((s) => s.id === String(req.params.sessionId));
      if (!session) throw new HttpError(404, 'not_found', 'Session not found.');
      const input = req.body as z.infer<typeof sessionAttendanceSetSchema>;
      const add = [...new Set(input.add)];
      const remove = new Set(input.remove);
      const [delegates, dayRecords, existing] = await Promise.all([
        prisma().delegate.findMany({
          where: { id: { in: add }, eventId: event.id, registrationStatus: { in: [...eligible] } },
          select: { id: true },
        }),
        // A delegate can only be in a session on a day they attended (decision of 2026-11-05).
        prisma().attendanceRecord.findMany({
          where: {
            delegateId: { in: add },
            eventDateId: session.eventDateId,
            status: { in: ['attended', 'partial'] },
          },
          select: { delegateId: true },
        }),
        prisma().sessionAttendance.findMany({
          where: { sessionId: session.id, delegateId: { in: [...add, ...remove] } },
          select: { delegateId: true },
        }),
      ]);
      const known = new Set(delegates.map((d) => d.id));
      const thereThatDay = new Set(dayRecords.map((r) => r.delegateId));
      const present = new Set(existing.map((r) => r.delegateId));
      const toAdd = add.filter((id) => known.has(id) && thereThatDay.has(id) && !present.has(id));
      const toRemove = [...remove].filter((id) => present.has(id));
      const skipped = add.filter((id) => !known.has(id));
      const notPresent = add.filter((id) => known.has(id) && !thereThatDay.has(id));
      const at = clock();
      await prisma().$transaction(async (tx) => {
        if (toAdd.length) {
          await tx.sessionAttendance.createMany({
            data: toAdd.map((delegateId) => ({
              eventId: event.id,
              delegateId,
              sessionId: session.id,
              recordedByUserId: principal.userId,
              recordedAt: at,
            })),
          });
        }
        if (toRemove.length) {
          await tx.sessionAttendance.deleteMany({
            where: { sessionId: session.id, delegateId: { in: toRemove } },
          });
        }
        await audit(tx, {
          action: 'attendance.session_recorded',
          entityType: 'event_session',
          entityId: session.id,
          eventId: event.id,
          actorUserId: principal.userId,
          newValue: {
            date: isoDate(session.eventDate.date),
            title: session.title,
            added: toAdd,
            removed: toRemove,
            reason: input.reason,
            skipped,
            notPresent,
          },
          ...clientOf(res),
        });
      });
      res.json({ added: toAdd.length, removed: toRemove.length, skipped, notPresent });
    },
  );

  // ---------------------------------------------------------------- admin: one delegate

  router.get('/events/:eventId/attendance/delegates/:delegateId', guard, async (req, res) => {
    requireAdmin(res);
    const event = await loadEvent(String(req.params.eventId));
    const delegateId = String(req.params.delegateId);
    if (!UUID.test(delegateId)) throw new HttpError(404, 'not_found', 'Delegate not found.');
    const delegate = await prisma().delegate.findFirst({
      where: { id: delegateId, eventId: event.id },
      select: DELEGATE_SELECT,
    });
    if (!delegate) throw new HttpError(404, 'not_found', 'Delegate not found.');
    const [records, sessions] = await Promise.all([
      prisma().attendanceRecord.findMany({
        where: { delegateId: delegate.id },
        select: RECORD_SELECT,
      }),
      prisma().sessionAttendance.findMany({
        where: { delegateId: delegate.id },
        select: { sessionId: true, recordedAt: true },
      }),
    ]);
    const byDate = new Map(records.map((r) => [r.eventDateId, r]));
    const emails = await emailsOf(records.map((r) => r.recordedByUserId));
    const history = await prisma().auditLog.findMany({
      where: {
        eventId: event.id,
        action: { in: ['attendance.recorded', 'attendance.corrected'] },
        entityId: { in: records.map((r) => r.id) },
      },
      orderBy: { occurredAt: 'desc' },
      select: { action: true, occurredAt: true, actorUserId: true, oldValue: true, newValue: true },
    });
    const actorEmails = await emailsOf(
      history.map((h) => h.actorUserId).filter((x): x is string => Boolean(x)),
    );
    const days = event.dates.map((d) => ({
      id: d.id,
      date: isoDate(d.date),
      closedAt: d.attendanceClosedAt ? d.attendanceClosedAt.toISOString() : null,
      daily: dailyOf(byDate.get(d.id)),
      record: byDate.has(d.id) ? recordView(byDate.get(d.id)!, emails) : null,
    }));
    const attendedSessions = new Map(sessions.map((s) => [s.sessionId, s.recordedAt]));
    const profile: DelegateAttendanceProfile = {
      delegate,
      overall: overallAttendance(
        days.map((d) => ({ closed: d.closedAt !== null, daily: d.daily })),
      ),
      dates: days,
      sessions: event.sessions.map((s) => ({
        id: s.id,
        date: isoDate(s.eventDate.date),
        title: s.title,
        startTime: s.startTime,
        attended: attendedSessions.has(s.id),
        recordedAt: attendedSessions.get(s.id)?.toISOString() ?? null,
      })),
      sessionsAttended: sessions.length,
      sessionsTotal: event.sessions.length,
      history: history.map((h) => {
        const to = (h.newValue ?? null) as { reason?: unknown } | null;
        return {
          at: h.occurredAt.toISOString(),
          by: h.actorUserId ? (actorEmails.get(h.actorUserId) ?? null) : null,
          action: h.action,
          from: h.oldValue ?? null,
          to: h.newValue ?? null,
          reason: typeof to?.reason === 'string' ? to.reason : null,
        };
      }),
    };
    res.json({ profile });
  });

  // ---------------------------------------------------------------- delegate: own codes and status

  router.get('/me/events/:eventId/attendance', middleware.requireAuth, async (req, res) => {
    const principal = principalOf(res);
    if (principal.role !== 'delegate') {
      throw new HttpError(403, 'forbidden', 'Attendance codes are for registered delegates.');
    }
    const eventId = String(req.params.eventId);
    if (!UUID.test(eventId) || !principal.identityId) {
      throw new HttpError(404, 'not_found', 'No event of yours has this id.');
    }
    const delegate = await prisma().delegate.findFirst({
      where: {
        eventId,
        identityId: principal.identityId,
        registrationStatus: { in: [...eligible] },
        event: { status: { not: 'archived' } },
      },
      select: { id: true, batch: { select: { eventDateId: true } } },
    });
    if (!delegate) throw new HttpError(404, 'not_found', 'No event of yours has this id.');
    const event = await loadEvent(eventId);
    // A delegate in a batch has that day alone (2026-11-19).
    const myDates = daysOf(event, delegate);
    const [records, sessions, tokens] = await Promise.all([
      prisma().attendanceRecord.findMany({
        where: { delegateId: delegate.id },
        select: RECORD_SELECT,
      }),
      prisma().sessionAttendance.findMany({
        where: { delegateId: delegate.id },
        select: { sessionId: true },
      }),
      prisma().attendanceToken.findMany({
        where: { delegateId: delegate.id },
        select: { eventDateId: true, revokedAt: true },
      }),
    ]);
    // Codes exist from the first time the delegate opens this screen; nothing is sent by email.
    const have = new Set(tokens.filter((t) => !t.revokedAt).map((t) => t.eventDateId));
    const missing = myDates.filter((d) => !have.has(d.id));
    if (missing.length) {
      await prisma().attendanceToken.createMany({
        data: missing.map((d) => ({
          eventId,
          delegateId: delegate.id,
          eventDateId: d.id,
          tokenHash: hashToken(attendanceToken(config.hashSecret, delegate.id, d.id)),
        })),
        skipDuplicates: true,
      });
    }
    const byDate = new Map(records.map((r) => [r.eventDateId, r]));
    const days = myDates.map((d) => {
      const r = byDate.get(d.id);
      return {
        id: d.id,
        date: isoDate(d.date),
        daily: dailyOf(r),
        closed: d.attendanceClosedAt !== null,
        recordedAt: r && r.status !== 'absent' ? r.recordedAt.toISOString() : null,
        token: attendanceToken(config.hashSecret, delegate.id, d.id),
      };
    });
    const attended = new Set(sessions.map((s) => s.sessionId));
    const mine: MyAttendance = {
      overall: overallAttendance(days.map((d) => ({ closed: d.closed, daily: d.daily }))),
      dates: days,
      sessionsAttended: event.sessions
        .filter((s) => attended.has(s.id))
        .map((s) => ({ id: s.id, title: s.title, date: isoDate(s.eventDate.date) })),
    };
    res.json({ attendance: mine });
  });

  return router;
}

/** For the dashboard: the overview without an HTTP request. */
export async function attendanceOverviewFor(
  deps: Pick<Deps, 'prisma' | 'config' | 'now'>,
  eventId: string,
): Promise<AttendanceOverview | null> {
  const prisma = deps.prisma();
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      format: true,
      countTestDelegates: true,
      dates: {
        orderBy: { date: 'asc' },
        select: { id: true, date: true, attendanceClosedAt: true },
      },
    },
  });
  if (!event) return null;
  const [delegates, records] = await Promise.all([
    prisma.delegate.findMany({
      where: { eventId, registrationStatus: { in: [...figureStatuses(event)] } },
      select: { id: true, attendanceFormat: true, batch: { select: { eventDateId: true } } },
    }),
    prisma.attendanceRecord.findMany({ where: { eventId }, select: RECORD_SELECT }),
  ]);
  const byDate = recordsByDate(records);
  return {
    dates: event.dates.map((d) => ({
      id: d.id,
      date: isoDate(d.date),
      closedAt: d.attendanceClosedAt ? d.attendanceClosedAt.toISOString() : null,
      counts: countsOf(
        delegates.filter((x) => !x.batch || x.batch.eventDateId === d.id),
        byDate.get(d.id) ?? new Map(),
      ),
    })),
    overall: overallOf(event.dates, delegates, byDate),
    sessions: [],
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
}
