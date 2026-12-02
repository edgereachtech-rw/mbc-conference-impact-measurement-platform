import { randomUUID } from 'node:crypto';

import { nextSteps, type Journey, type TransferPlanListItem } from '@mbc/shared';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { authConfigFromEnv } from '../auth/config.js';
import { generateToken, hashToken } from '../auth/tokens.js';
import type { PrismaClient } from '../db.js';
import {
  createRegisteredIdentity,
  createTestEvent,
  deleteIdentity,
  hasDatabase,
  testPrisma,
} from '../db/test-helpers.js';
import { mailConfigFromEnv } from '../mail/config.js';
import { MemoryMailer } from '../mail/mailer.js';
import { sendDueTransferPlanReminders } from './transfer-plans.js';

const ORIGIN = 'http://localhost:3000';
const silent = pino({ level: 'silent' });

/**
 * An action's planned start date passing while it is still "Not yet started" (2026-12-02): one
 * email on the start day, the delegate's dashboard says so, and the organisers can count them.
 * The status itself is never changed: only the follow-ups record it (decision 2026-11-11).
 */
describe.skipIf(!hasDatabase)('planned start dates that pass', () => {
  let prisma: PrismaClient;
  let eventId = '';
  let actionId = '';
  let laterId = '';
  const accountIds: string[] = [];
  const identityIds: string[] = [];
  const cookies: Record<string, string> = {};
  const tag = randomUUID().slice(0, 8);
  let now = new Date('2026-12-05T10:00:00.000Z');
  const mailer = new MemoryMailer();
  const mailConfig = mailConfigFromEnv({
    NODE_ENV: 'test',
    MAIL_TRANSPORT: 'memory',
    MAIL_FROM: 'Events <events@example.com>',
    APP_URL: ORIGIN,
  });

  const app = () =>
    createApp({
      logger: silent,
      prisma: () => prisma,
      mailer: () => mailer,
      mailConfig,
      authConfig: authConfigFromEnv({ NODE_ENV: 'test', APP_URL: ORIGIN }),
      allowedOrigins: [ORIGIN],
      now: () => now,
    });
  const get = (path: string, cookie: string) =>
    request(app()).get(`/api/v1${path}`).set('Origin', ORIGIN).set('Cookie', cookie);
  const job = (at: string) =>
    sendDueTransferPlanReminders({
      prisma: () => prisma,
      mailer,
      mailConfig,
      appUrl: ORIGIN,
      logger: silent,
      now: () => new Date(at),
    });

  async function signedIn(key: string, role: 'admin' | 'delegate') {
    const account = await prisma.userAccount.create({
      data: { email: `${key}-sn-${tag}@example.com`, role },
    });
    accountIds.push(account.id);
    const token = generateToken();
    await prisma.authSession.create({
      data: {
        userAccountId: account.id,
        tokenHash: hashToken(token),
        expiresAt: new Date('2027-06-01T00:00:00Z'),
        lastSeenAt: new Date('2026-12-09T09:00:00Z'),
      },
    });
    cookies[key] = `mbc_session=${token}`;
    return account;
  }

  beforeAll(async () => {
    prisma = testPrisma();
    eventId = (await createTestEvent(prisma)).id;
    await prisma.event.update({
      where: { id: eventId },
      data: { status: 'active', timezone: 'Africa/Lagos' },
    });
    await signedIn('admin', 'admin');
    const dee = await signedIn('dee', 'delegate');
    const reg = await createRegisteredIdentity(prisma, eventId, `dee-sn-${tag}@example.com`, {
      name: 'Dee Legate',
      userAccountId: dee.id,
    });
    identityIds.push(reg.identity.id);
    const plan = await prisma.transferPlan.create({
      data: {
        eventId,
        delegateId: reg.delegate.id,
        status: 'submitted',
        actions: {
          create: [
            {
              order: 0,
              title: 'Coaching huddles',
              action: 'Run a weekly coaching huddle',
              firstStep: 'Book the room',
              startOn: new Date('2026-12-07T00:00:00Z'),
            },
            {
              order: 1,
              action: 'Share the checklist',
              startOn: new Date('2026-12-20T00:00:00Z'),
            },
            // Already under way: never flagged, never emailed.
            {
              order: 2,
              action: 'Already going',
              startOn: new Date('2026-12-07T00:00:00Z'),
              progressStatus: 'in_progress',
            },
          ],
        },
      },
      include: { actions: { orderBy: { order: 'asc' } } },
    });
    actionId = plan.actions[0]!.id;
    laterId = plan.actions[1]!.id;
  });

  afterAll(async () => {
    if (eventId) await prisma.event.delete({ where: { id: eventId } }).catch(() => undefined);
    for (const id of identityIds) await deleteIdentity(prisma, id);
    await prisma.userAccount.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  it('emails once on the start day, from 09:00 in the event timezone, asking for nothing', async () => {
    const before = mailer.sent.length;
    await job('2026-12-06T09:00:00.000Z'); // the day before
    await job('2026-12-07T07:30:00.000Z'); // 08:30 in Lagos
    expect(mailer.sent.length).toBe(before);
    await job('2026-12-07T08:05:00.000Z'); // 09:05 in Lagos
    expect(mailer.sent.length).toBe(before + 1);
    const mail = mailer.sent.at(-1)!;
    expect(mail.to).toBe(`dee-sn-${tag}@example.com`);
    expect(mail.subject).toBe('Today you planned to start: Coaching huddles');
    expect(mail.text).toContain('First step: Book the room');
    expect(mail.text).toContain('Nothing is needed from you now.');
    expect(mail.text).toContain(`/account/events/${eventId}#transfer-plan`);
    await job('2026-12-07T15:00:00.000Z');
    await job('2026-12-08T08:05:00.000Z');
    expect(mailer.sent.length).toBe(before + 1);
    const action = await prisma.transferPlanAction.findUniqueOrThrow({ where: { id: actionId } });
    expect(action.progressStatus).toBe('not_started');
    expect(
      await prisma.transferPlanReminderLog.count({
        where: { actionId, kind: 'start_notice', status: 'sent' },
      }),
    ).toBe(1);
  });

  it('counts the passed start date for the organisers and on the delegate dashboard', async () => {
    now = new Date('2026-12-09T10:00:00.000Z');
    const list = await get(`/events/${eventId}/transfer-plans`, cookies.admin!);
    expect(list.status, list.text).toBe(200);
    expect((list.body.plans as TransferPlanListItem[])[0]!.startPassed).toBe(1);
    expect((await get(`/events/${eventId}/transfer-plans`, cookies.dee!)).status).toBe(403);

    const journey = await get(`/me/events/${eventId}/journey`, cookies.dee!);
    expect(journey.status, journey.text).toBe(200);
    const body = journey.body.journey as Journey;
    expect(body.plan?.startPassed).toBe(1);
    expect(nextSteps(body).map((s) => s.label)).toContain('A planned start date has passed');
  });

  it('sends again for a new date, but never for a date already past when it was chosen', async () => {
    const before = mailer.sent.length;
    // Moved to the 11th: the new date gets its own email.
    await prisma.transferPlanAction.update({
      where: { id: actionId },
      data: { startOn: new Date('2026-12-11T00:00:00Z') },
    });
    await job('2026-12-11T08:30:00.000Z');
    expect(mailer.sent.length).toBe(before + 1);
    // A date set far in the past is not emailed.
    await prisma.transferPlanAction.update({
      where: { id: laterId },
      data: { startOn: new Date('2026-11-20T00:00:00Z') },
    });
    await job('2026-12-11T09:30:00.000Z');
    expect(mailer.sent.length).toBe(before + 1);
  });
});
