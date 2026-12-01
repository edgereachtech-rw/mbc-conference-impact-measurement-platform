import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { attendanceOverviewSchema } from '@mbc/shared';
import ExcelJS from 'exceljs';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { authConfigFromEnv } from '../auth/config.js';
import { generateToken, hashToken } from '../auth/tokens.js';
import type { PrismaClient } from '../db.js';
import {
  createRegisteredIdentity,
  deleteIdentity,
  hasDatabase,
  testPrisma,
} from '../db/test-helpers.js';
import { mailConfigFromEnv } from '../mail/config.js';
import { MemoryMailer } from '../mail/mailer.js';

const ORIGIN = 'http://localhost:3000';

/** The text of a Word file: word/document.xml out of the zip, its tags replaced by spaces. */
function wordText(file: Buffer): string {
  let at = file.readUInt32LE(file.lastIndexOf(Buffer.from('504b0506', 'hex')) + 16);
  while (file.readUInt32LE(at) === 0x02014b50) {
    const [nameLength, extra, comment] = [28, 30, 32].map((o) => file.readUInt16LE(at + o)) as [
      number,
      number,
      number,
    ];
    if (file.toString('utf8', at + 46, at + 46 + nameLength) === 'word/document.xml') {
      const local = file.readUInt32LE(at + 42);
      const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
      const data = file.subarray(start, start + file.readUInt32LE(at + 20));
      const xml = file.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data;
      return xml
        .toString('utf8')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ');
    }
    at += 46 + nameLength + extra + comment;
  }
  throw new Error('no document.xml');
}

/**
 * Test delegates stay out of every report and export unless the event counts them, and a hybrid
 * event's attendance is summarised in person and online (2026-12-01). The event has two delegates
 * in person (one attended, one absent), two online (one attended, one not yet recorded), and one
 * test delegate of each who did everything.
 */
describe.skipIf(!hasDatabase)('reports and exports without test data', () => {
  let prisma: PrismaClient;
  let eventId = '';
  let sessionId = '';
  let dateId = '';
  let admin = '';
  let adminId = '';
  const identityIds: string[] = [];
  const tag = randomUUID().slice(0, 8);
  const now = new Date('2026-12-01T15:00:00.000Z');

  const app = () =>
    createApp({
      logger: pino({ level: 'silent' }),
      prisma: () => prisma,
      mailer: () => new MemoryMailer(),
      mailConfig: mailConfigFromEnv({
        NODE_ENV: 'test',
        MAIL_TRANSPORT: 'memory',
        MAIL_FROM: 'Events <events@example.com>',
        APP_URL: ORIGIN,
      }),
      // Test registrations may sign in here: that must not put them into a report.
      authConfig: authConfigFromEnv({
        NODE_ENV: 'test',
        APP_URL: ORIGIN,
        AUTH_ALLOW_TEST_REGISTRATIONS: 'true',
      }),
      allowedOrigins: [ORIGIN],
      now: () => now,
    });
  const get = (path: string) =>
    request(app()).get(`/api/v1/events/${eventId}${path}`).set('Cookie', admin);
  const word = async (path: string) => {
    const res = await get(path)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status, path).toBe(200);
    return wordText(res.body as Buffer);
  };
  const countTests = (on: boolean) =>
    prisma.event.update({ where: { id: eventId }, data: { countTestDelegates: on } });

  beforeAll(async () => {
    prisma = testPrisma();
    const account = await prisma.userAccount.create({
      data: { email: `admin-tde-${tag}@example.com`, role: 'admin' },
    });
    adminId = account.id;
    const token = generateToken();
    await prisma.authSession.create({
      data: {
        userAccountId: adminId,
        tokenHash: hashToken(token),
        expiresAt: new Date('2027-06-01T00:00:00Z'),
        lastSeenAt: now,
      },
    });
    admin = `mbc_session=${token}`;
    const created = await request(app())
      .post('/api/v1/events')
      .set('Origin', ORIGIN)
      .set('Cookie', admin)
      .send({
        name: `Hybrid ${tag}`,
        description: 'd',
        eventType: 'conference',
        organiser: 'M.Bryan',
        format: 'hybrid',
        timezone: 'Africa/Lagos',
        location: 'Lagos',
        dates: ['2026-12-01'],
      });
    expect(created.status, created.text).toBe(201);
    eventId = created.body.event.id;
    dateId = created.body.event.dates[0].id;
    const session = await prisma.eventSession.create({
      data: {
        eventId,
        eventDateId: dateId,
        title: 'Keynote',
        startTime: '09:00',
        endTime: '10:00',
        sessionType: 'keynote',
        feedbackEnabled: true,
        feedbackCode: `code-${tag}`,
      },
    });
    sessionId = session.id;
    const question = await prisma.sessionFeedbackQuestion.create({
      data: { eventId, order: 1, prompt: 'What helped?', type: 'long_text', required: false },
    });
    const stage = await prisma.assessmentStageConfig.findFirstOrThrow({
      where: { eventId, stage: 'pre_conference' },
    });
    const activity = await prisma.reflectionActivity.create({
      data: { eventId, eventDateId: dateId, title: 'Reflection', status: 'published' },
    });
    const concern = await prisma.reflectionQuestion.create({
      data: { activityId: activity.id, eventId, order: 1, prompt: 'Worries?', concern: true },
    });
    const followUp = await prisma.assessmentStageConfig.findFirst({
      where: { eventId, stage: 'follow_up' },
    });

    const people = [
      ['Pat Physical', 'physical', 'active', 'attended'],
      ['Abe Absent', 'physical', 'active', 'absent'],
      ['Olu Online', 'virtual', 'active', 'attended'],
      ['Wale Waiting', 'virtual', 'active', null],
      ['Zed Testinperson', 'physical', 'test', 'attended'],
      ['Zoe Testonline', 'virtual', 'test', 'absent'],
    ] as const;
    for (const [name, format, status, attendance] of people) {
      const { delegate, identity } = await createRegisteredIdentity(
        prisma,
        eventId,
        `${name.split(' ')[0]}-tde-${tag}@example.com`.toLowerCase(),
        { name, attendanceFormat: format, registrationStatus: status },
      );
      identityIds.push(identity.id);
      const delegateId = delegate.id;
      if (attendance) {
        await prisma.attendanceRecord.create({
          data: {
            eventId,
            delegateId,
            eventDateId: dateId,
            status: attendance,
            mode: format,
            method: 'manual',
            recordedByUserId: adminId,
          },
        });
      }
      // One real delegate and both test delegates take part in everything.
      if (name !== 'Pat Physical' && status !== 'test') continue;
      await prisma.sessionAttendance.create({
        data: { eventId, sessionId, delegateId, recordedByUserId: adminId },
      });
      await prisma.sessionFeedbackResponse.create({
        data: {
          eventId,
          sessionId,
          delegateId,
          submittedAt: now,
          updatedAt: now,
          answers: { create: { questionId: question.id, value: `Feedback by ${name}` } },
        },
      });
      await prisma.assessmentResponse.create({
        data: { stageConfigId: stage.id, delegateId, submittedAt: now },
      });
      if (followUp) {
        await prisma.assessmentResponse.create({
          data: { stageConfigId: followUp.id, delegateId, submittedAt: now },
        });
      }
      await prisma.reflectionResponse.create({
        data: {
          activityId: activity.id,
          eventId,
          delegateId,
          submittedAt: now,
          answers: { create: { questionId: concern.id, value: `Worry of ${name}` } },
        },
      });
      await prisma.supportRequest.create({
        data: { eventId, delegateId, request: `Help for ${name}` },
      });
      await prisma.transferPlan.create({
        data: {
          eventId,
          delegateId,
          status: 'submitted',
          submittedAt: now,
          trainingName: `Training of ${name}`,
          actions: { create: { order: 1, action: `Action of ${name}` } },
        },
      });
    }
    await prisma.assessmentStageConfig.update({
      where: { id: stage.id },
      data: { enabled: true },
    });
  });
  afterAll(async () => {
    if (eventId) await prisma.event.delete({ where: { id: eventId } }).catch(() => undefined);
    for (const id of identityIds) await deleteIdentity(prisma, id);
    await prisma.userAccount.deleteMany({ where: { id: adminId } });
    await prisma.$disconnect();
  });

  const documents = [
    '/attendance/register.docx',
    '/delegates/register.docx',
    '/feedback/submissions.docx',
    '/reflections/submissions.docx',
    '/support-requests/submissions.docx',
    '/transfer-plans/submissions.docx',
    '/assessments/pre_conference/responses.docx',
  ];
  const tables = [
    '/attendance/register.csv',
    '/delegates/register.csv',
    '/transfer-plans',
    '/transfer-plans/measures',
    '/transfer-plans/commitments.csv',
    '/support-requests',
    '/reflections',
    '/reflections/concerns',
    '/assessments/pre_conference/responses',
    '/assessments/pre_conference/responses.csv',
  ];
  const all = () => [
    ...tables,
    `/feedback/sessions/${sessionId}/dashboard`,
    `/feedback/sessions/${sessionId}/export.csv`,
    '/reports/conference/export.csv',
    '/reports/conference/export.md',
  ];

  it('leaves test delegates out of every document, list and export', async () => {
    for (const path of documents) {
      const text = await word(path);
      expect(text, path).toContain('Pat Physical');
      expect(text, path).not.toMatch(/Testinperson|Testonline/);
    }
    for (const path of all()) {
      const res = await get(path);
      expect(res.status, `${path} ${res.text}`).toBe(200);
      expect(res.text, path).not.toMatch(/Testinperson|Testonline/);
    }
  });

  it('leaves them out of the counts', async () => {
    const reflections = await get('/reflections');
    expect(reflections.body.dates[0].activity).toMatchObject({ submitted: 1, registered: 4 });
    const feedback = await get('/feedback');
    expect(feedback.body.sessions[0]).toMatchObject({ attended: 2, submitted: 1 });
    const summary = await get('/assessments/pre_conference/summary');
    expect(summary.status, summary.text).toBe(200);
    expect(summary.body.summary).toMatchObject({ invited: 4, started: 1, submitted: 1 });
    const session = await get(`/attendance/sessions/${sessionId}`);
    expect(session.body.counts).toMatchObject({ registered: 4, present: 2, attended: 1 });
    const dashboard = await get('/dashboard');
    expect(dashboard.body.dashboard.attendance).toMatchObject({ registered: 4, attendees: 2 });
  });

  it('summarises a hybrid event’s attendance in person and online', async () => {
    const res = await get('/attendance');
    const overview = attendanceOverviewSchema.parse(res.body.overview);
    expect(overview.overall).toMatchObject({ registered: 4, attendees: 2, rate: 50 });
    expect(overview.dates[0]!.counts.byFormat).toEqual([
      {
        format: 'physical',
        registered: 2,
        attended: 1,
        absent: 1,
        notCheckedIn: 0,
        rate: 50,
      },
      {
        format: 'virtual',
        registered: 2,
        attended: 1,
        absent: 0,
        notCheckedIn: 1,
        rate: 50,
      },
    ]);
    const list = await get(`/attendance/dates/${dateId}`);
    expect(list.body.counts).toMatchObject({ registered: 4, attended: 2, absent: 1 });
    // A test delegate is still listed, so they can be checked in.
    expect(list.body.rows).toHaveLength(6);

    const text = await word('/attendance/register.docx');
    expect(text).toContain('Summary: in person and online');
    expect(text).toMatch(/In person 2 1 1 0 50%/);
    expect(text).toMatch(/Online 2 1 0 1 50%/);
    expect(text).toMatch(/Total 4 2 1 1 50%/);

    // A day recorded as partial before reads, counts and filters as attended (2026-12-01).
    const olu = { eventDateId: dateId, delegate: { name: 'Olu Online' } };
    await prisma.attendanceRecord.updateMany({ where: olu, data: { status: 'partial' } });
    try {
      const again = await word('/attendance/register.docx');
      expect(again).toMatch(/Online 2 1 0 1 50%/);
      expect(again).not.toMatch(/partial/i);
      expect((await get('/attendance/register.csv')).text).toMatch(/Olu Online.*,Online,Attended,/);
      const attended = await get(`/attendance/dates/${dateId}?status=attended`);
      expect(JSON.stringify(attended.body.rows)).toContain('Olu Online');
    } finally {
      await prisma.attendanceRecord.updateMany({ where: olu, data: { status: 'attended' } });
    }

    // An event that is not hybrid has no such summary.
    await prisma.event.update({ where: { id: eventId }, data: { format: 'physical' } });
    try {
      expect((await get('/attendance')).body.overview.overall.byFormat).toBeUndefined();
      expect(await word('/attendance/register.docx')).not.toContain('Summary: in person');
    } finally {
      await prisma.event.update({ where: { id: eventId }, data: { format: 'hybrid' } });
    }
  });

  it('downloads the register and the delegate list as CSV and Excel', async () => {
    const pat = await prisma.delegate.findFirstOrThrow({
      where: { eventId, name: 'Pat Physical' },
    });
    await prisma.delegate.update({ where: { id: pat.id }, data: { phone: '+2348031234567' } });

    const lines = (text: string) => text.replace('\uFEFF', '').trim().split('\r\n');
    const register = await get('/attendance/register.csv');
    expect(register.headers['content-type']).toMatch(/text\/csv/);
    expect(register.headers['content-disposition']).toMatch(/attendance\.csv"/);
    expect(lines(register.text)[0]).toMatch(/^Date,Name,Email,Phone,/);
    expect(lines(register.text)).toHaveLength(5);
    expect(lines(register.text).find((l) => l.includes('Abe Absent'))).toMatch(
      /^2026-12-01,.*,In person,Absent,Manual,/,
    );
    expect(lines(register.text).find((l) => l.includes('Wale'))).toMatch(
      /,Online,Not checked in,,$/,
    );
    const list = await get('/delegates/register.csv');
    expect(lines(list.text)).toHaveLength(5);
    // The + is kept as text rather than read as a formula.
    expect(list.text).toContain("'+2348031234567");

    const workbook = async (path: string) => {
      const res = await get(path)
        .buffer(true)
        .parse((r, done) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => done(null, Buffer.concat(chunks)));
        });
      expect(res.status, path).toBe(200);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(res.body as never);
      return book;
    };
    const attendance = await workbook('/attendance/register.xlsx');
    expect(attendance.worksheets.map((w) => w.name)).toEqual([
      'Attendance',
      'In person and online',
    ]);
    expect(attendance.worksheets[0]!.rowCount).toBe(5);
    const summary: unknown[] = [];
    attendance.worksheets[1]!.eachRow((r) => summary.push((r.values as unknown[]).slice(1)));
    expect(summary).toContainEqual(['Total', 4, 2, 1, 1, '50%']);
    const delegates = await workbook('/delegates/register.xlsx');
    expect(delegates.worksheets.map((w) => w.name)).toEqual(['Delegates']);
    expect(delegates.worksheets[0]!.getColumn(3).values).toContain('+2348031234567');

    expect((await get('/attendance/register.rtf')).status).toBe(404);
    expect((await get('/delegates/register.csv').set('Cookie', '')).status).toBe(401);
    expect(
      await prisma.auditLog.count({ where: { eventId, action: 'delegate.list_exported' } }),
    ).toBeGreaterThan(0);
  });

  it('includes them once the event counts test delegates', async () => {
    await countTests(true);
    try {
      for (const path of documents) expect(await word(path), path).toContain('Testinperson');
      for (const path of tables.filter((p) => p !== '/reflections')) {
        expect((await get(path)).text, path).toContain('Testinperson');
      }
      expect((await get('/attendance')).body.overview.overall.registered).toBe(6);
    } finally {
      await countTests(false);
    }
  });
});
