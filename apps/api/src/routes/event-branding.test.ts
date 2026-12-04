import { randomUUID } from 'node:crypto';

import { EMPTY_EVENT_BRANDING, type MyEvent } from '@mbc/shared';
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
import { brandingForEvent } from '../mail/branding.js';
import { MemoryMailer } from '../mail/mailer.js';

const ORIGIN = 'http://localhost:3000';
const silent = pino({ level: 'silent' });

/** Each event's own sender, contact, logo, colours and links (2026-12-01). */
describe.skipIf(!hasDatabase)('event branding and contact', () => {
  let prisma: PrismaClient;
  let eventId = '';
  let delegateId = '';
  const mailer = new MemoryMailer();
  const accountIds: string[] = [];
  const identityIds: string[] = [];
  const cookies: Record<string, string> = {};
  const tag = randomUUID().slice(0, 8);
  const now = new Date('2026-11-05T09:00:00.000Z');
  const mailConfig = {
    transport: 'memory' as const,
    from: 'Platform <noreply@example.com>',
    contactEmail: 'help@example.com',
    allowedSenders: ['events@example.com'],
    appUrl: ORIGIN,
    smtp: { host: 'x', port: 25, secure: false },
  };

  const app = () =>
    createApp({
      logger: silent,
      prisma: () => prisma,
      mailer: () => mailer,
      authConfig: authConfigFromEnv({ NODE_ENV: 'test', APP_URL: ORIGIN }),
      mailConfig,
      allowedOrigins: [ORIGIN],
      now: () => now,
    });

  const call = (method: 'get' | 'post' | 'put', path: string, body?: object, cookie?: string) =>
    request(app())
      [method](`/api/v1${path}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookie ?? cookies.admin ?? '')
      .send(body);

  const own = {
    ...EMPTY_EVENT_BRANDING,
    contactEmail: 'team@event.example',
    senderName: 'Event Team',
    senderAddress: 'events@example.com',
    logoUrl: 'https://cdn.example/logo.png',
    headerColor: '#123456',
    accentColor: '#0A5C36',
    socialLinks: [{ network: 'linkedin' as const, url: 'https://linkedin.com/company/x' }],
    resourceLinks: [{ label: 'Slides', url: 'https://event.example/slides' }],
  };

  async function session(role: 'delegate' | 'admin') {
    const { id } = await prisma.userAccount.create({
      data: { email: `${role}-eb-${tag}@example.com`, role },
    });
    accountIds.push(id);
    const token = generateToken();
    await prisma.authSession.create({
      data: {
        userAccountId: id,
        tokenHash: hashToken(token),
        expiresAt: new Date(now.getTime() + 86_400_000),
        lastSeenAt: now,
      },
    });
    cookies[role] = `mbc_session=${token}`;
    return id;
  }

  beforeAll(async () => {
    prisma = testPrisma();
    eventId = (await createTestEvent(prisma)).id;
    await prisma.event.update({
      where: { id: eventId },
      data: { status: 'active', organiser: 'Acme Learning' },
    });
    await session('admin');
    const email = `delegate-eb-${tag}@example.com`;
    const dee = await createRegisteredIdentity(prisma, eventId, email, {
      name: 'Dee Legate',
      userAccountId: await session('delegate'),
    });
    identityIds.push(dee.identity.id);
    delegateId = dee.delegate.id;
  });

  afterAll(async () => {
    await prisma.event.delete({ where: { id: eventId } });
    for (const id of identityIds) await deleteIdentity(prisma, id);
    await prisma.userAccount.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  it('starts empty, showing the platform settings that stand in', async () => {
    const res = await call('get', `/events/${eventId}/branding`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      branding: EMPTY_EVENT_BRANDING,
      organiser: 'Acme Learning',
      defaults: {
        contactEmail: 'help@example.com',
        senderName: 'Platform',
        senderAddress: 'noreply@example.com',
      },
      senders: ['noreply@example.com', 'events@example.com'],
    });
  });

  it('is for admins only', async () => {
    const path = `/events/${eventId}/branding`;
    expect((await call('get', path, undefined, cookies.delegate)).status).toBe(403);
    expect((await call('put', path, own, cookies.delegate)).status).toBe(403);
    expect((await call('get', path, undefined, 'mbc_session=none')).status).toBe(401);
    expect((await call('get', `/events/${randomUUID()}/branding`)).status).toBe(404);
  });

  it('refuses a sender the server does not approve, and invalid fields', async () => {
    const path = `/events/${eventId}/branding`;
    const res = await call('put', path, { ...own, senderAddress: 'boss@elsewhere.example' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('sender_not_approved');
    expect((await call('put', path, { ...own, logoUrl: 'http://x.example/a.png' })).status).toBe(
      422,
    );
  });

  it('is saved, audited, and used by the messages sent to its delegates', async () => {
    const saved = await call('put', `/events/${eventId}/branding`, own);
    expect(saved.status).toBe(200);
    expect(saved.body.branding).toEqual(own);
    expect(
      await prisma.auditLog.count({ where: { eventId, action: 'event.branding_changed' } }),
    ).toBe(1);

    mailer.sent.length = 0;
    const res = await call('post', `/events/${eventId}/messages`, {
      subject: 'Hello',
      body: 'A note.',
      recipients: { delegateIds: [delegateId] },
    });
    expect(res.status).toBeLessThan(300);
    const mail = mailer.sent[0]!;
    expect(mail.from).toEqual({ name: 'Event Team', address: 'events@example.com' });
    // No reply address of its own: replies follow the contact address.
    expect(mail.replyTo).toBe('team@event.example');
    expect(mail.html).toContain('mailto:team@event.example');
    expect(mail.html).toContain('https://cdn.example/logo.png');
    expect(mail.html).toContain('background-color:#123456');
    expect(mail.html).toContain('https://linkedin.com/company/x');
    expect(mail.text).toContain('Sent by Acme Learning');
  });

  it('shows delegates the contact and links, never the sender settings', async () => {
    const res = await call('get', `/me/events/${eventId}`, undefined, cookies.delegate);
    expect(res.status).toBe(200);
    expect((res.body.event as MyEvent).branding).toEqual({
      organiser: 'Acme Learning',
      contactEmail: 'team@event.example',
      logoUrl: own.logoUrl,
      socialLinks: own.socialLinks,
      resourceLinks: own.resourceLinks,
    });
  });

  it('falls back to the platform sender once an address leaves the approved list', async () => {
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
    const branding = brandingForEvent({ ...mailConfig, allowedSenders: [] }, event);
    expect(branding.from).toEqual({ name: 'Event Team', address: 'noreply@example.com' });
  });

  it('is cleared by saving it empty, and locked once archived', async () => {
    const path = `/events/${eventId}/branding`;
    expect((await call('put', path, EMPTY_EVENT_BRANDING)).status).toBe(200);
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.branding).toBeNull();
    const branding = brandingForEvent(mailConfig, event);
    expect(branding).toMatchObject({
      contactEmail: 'help@example.com',
      organiser: 'Acme Learning',
    });
    expect(branding.from).toBeUndefined();
    expect(branding.replyTo).toBeUndefined();
    await prisma.event.update({ where: { id: eventId }, data: { status: 'archived' } });
    expect((await call('put', path, own)).status).toBe(409);
  });
});
