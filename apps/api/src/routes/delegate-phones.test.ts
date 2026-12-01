import { randomUUID } from 'node:crypto';

import { phoneUpdateResultSchema, type UserRole } from '@mbc/shared';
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
  createTestEvent,
  hasDatabase,
  testPrisma,
} from '../db/test-helpers.js';
import { registrationChanges } from '../imports/matching.js';
import { normaliseRow } from '../imports/normalise.js';
import { MemoryMailer } from '../mail/mailer.js';

const ORIGIN = 'http://localhost:3000';

describe('phone numbers in a registration import (2026-12-01)', () => {
  const mapping = { email: 'Email', name: 'Name', phone: 'Phone' };
  const row = (Phone: string) =>
    normaliseRow({ Email: 'a@x.io', Name: 'Ann', Phone }, mapping, 'physical');

  it('cleans the number, accepts a blank and rejects what is not a number', () => {
    expect(row('+234 803 123 4567')).toMatchObject({ values: { phone: '+2348031234567' } });
    expect(row('N/A')).toMatchObject({ values: { phone: null } });
    expect(row('ask Ann')).toEqual({
      ok: false,
      rejections: [{ reason: 'phone_invalid', field: 'phone' }],
    });
  });

  it('never clears a number on record', () => {
    const parsed = row('');
    if (!parsed.ok) throw new Error('row refused');
    const existing = {
      ...parsed.values,
      id: 'd1',
      identityId: null,
      registrationSource: null,
      phone: '+2348031234567',
    };
    expect(registrationChanges(parsed.values, existing)).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)('POST /events/:eventId/delegates/phones', () => {
  let prisma: PrismaClient;
  let eventId: string;
  let otherEventId: string;
  const accountIds: string[] = [];
  const identityIds: string[] = [];
  const cookies: Partial<Record<UserRole, string>> = {};
  const ids: Record<string, string> = {};
  const tag = randomUUID().slice(0, 8);
  const at = (local: string) => `${local}-${tag}@example.com`;

  const app = () =>
    createApp({
      logger: pino({ level: 'silent' }),
      prisma: () => prisma,
      mailer: () => new MemoryMailer(),
      authConfig: authConfigFromEnv({ NODE_ENV: 'test', APP_URL: ORIGIN }),
      allowedOrigins: [ORIGIN],
    });
  const send = (
    file: string | Buffer,
    fields: Record<string, string>,
    { role = 'admin' as UserRole, target = eventId, name = 'list.csv' } = {},
  ) => {
    const req = request(app())
      .post(`/api/v1/events/${target}/delegates/phones`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookies[role] ?? '');
    for (const [k, v] of Object.entries(fields)) req.field(k, v);
    return req.attach('file', Buffer.from(file), name);
  };
  const phoneOf = async (local: string) =>
    (await prisma.delegate.findUniqueOrThrow({ where: { id: ids[local] } })).phone;

  beforeAll(async () => {
    prisma = testPrisma();
    eventId = (await createTestEvent(prisma)).id;
    otherEventId = (await createTestEvent(prisma)).id;
    for (const role of ['admin', 'delegate', 'support'] as const) {
      const account = await prisma.userAccount.create({
        data: { email: at(role), role },
      });
      accountIds.push(account.id);
      const token = generateToken();
      await prisma.authSession.create({
        data: {
          userAccountId: account.id,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      cookies[role] = `mbc_session=${token}`;
    }
    for (const local of ['ann', 'ben', 'cy', 'dee', 'eve']) {
      const { delegate, identity } = await createRegisteredIdentity(prisma, eventId, at(local), {
        name: local,
      });
      ids[local] = delegate.id;
      identityIds.push(identity.id);
    }
    const other = await createRegisteredIdentity(prisma, otherEventId, at('other'));
    ids.other = other.delegate.id;
    identityIds.push(other.identity.id);
    await prisma.delegate.update({ where: { id: ids.ben }, data: { phone: '08011111111' } });
    await prisma.delegate.update({ where: { id: ids.eve }, data: { phone: '08055555555' } });
    // Cy is also known by a previous address.
    await prisma.identityEmail.create({
      data: {
        identityId: identityIds[2]!,
        emailNormalised: at('cy-old'),
        kind: 'historical',
        evidence: 'admin_decision',
      },
    });
  });
  afterAll(async () => {
    await prisma.event.deleteMany({ where: { id: { in: [eventId, otherEventId] } } });
    await prisma.identityEmail.deleteMany({ where: { identityId: { in: identityIds } } });
    await prisma.delegateIdentity.deleteMany({ where: { id: { in: identityIds } } });
    await prisma.userAccount.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  const csv = () =>
    [
      'Name,Email Address,Phone Number',
      `Ann,${at('ANN').toUpperCase()},+234 803 123 4567`,
      `Ben,${at('ben')},0802 222 2222`,
      `Cy,${at('cy-old')},08033333333`,
      `Dee,${at('dee')},08044444444`,
      `Dee,${at('dee')},08044444445`,
      `Eve,${at('eve')},`,
      `Other,${at('other')},08066666666`,
      `Ann,${at('ann')},+2348031234567`,
      'Nobody,,08077777777',
    ].join('\n');

  it('is for admins, and refuses bad requests', async () => {
    for (const role of ['delegate', 'support'] as const) {
      expect([401, 403]).toContain((await send(csv(), { mode: 'apply' }, { role })).status);
    }
    expect((await send(csv(), { mode: 'nope' })).status).toBe(422);
    expect((await send(csv(), { mode: 'preview', phoneColumn: 'Nope' })).status).toBe(422);
    expect((await send('A,B\n1,2', { mode: 'apply' })).status).toBe(422);
    expect((await send(csv(), { mode: 'preview' }, { target: randomUUID() })).status).toBe(404);
    expect((await send(csv(), { mode: 'preview' }, { name: 'list.pdf' })).status).toBe(415);
    expect(await phoneOf('ann')).toBeNull();
  });

  it('asks for the columns it cannot find', async () => {
    const res = await send('A,B\n1,2', { mode: 'preview' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ headers: ['A', 'B'], emailColumn: null, rows: [] });
  });

  it('previews without changing anything', async () => {
    const res = await send(csv(), { mode: 'preview' });
    expect(res.status).toBe(200);
    const body = phoneUpdateResultSchema.parse(res.body);
    expect(body.rows.map((r) => r.outcome)).toEqual([
      'add',
      'replace',
      'add',
      'conflict',
      'conflict',
      'phone_blank',
      'not_found', // registered for another event only
      'repeat',
      'email_missing',
    ]);
    expect(await phoneOf('ann')).toBeNull();
    const kept = await send(csv(), { mode: 'preview', replace: 'false' });
    expect(kept.body.rows[1].outcome).toBe('kept');
  });

  it('applies only phone numbers of this event’s delegates, and audits them', async () => {
    const before = await prisma.delegate.findUniqueOrThrow({ where: { id: ids.ann } });
    const res = await send(csv(), { mode: 'apply' });
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(true);
    expect(await phoneOf('ann')).toBe('+2348031234567');
    expect(await phoneOf('ben')).toBe('08022222222');
    expect(await phoneOf('cy')).toBe('08033333333');
    expect(await phoneOf('dee')).toBeNull();
    expect(await phoneOf('eve')).toBe('08055555555'); // a blank never clears
    expect(await phoneOf('other')).toBeNull();
    const after = await prisma.delegate.findUniqueOrThrow({ where: { id: ids.ann } });
    expect({ ...after, phone: null, updatedAt: null }).toEqual({ ...before, updatedAt: null });
    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: ids.ben, action: 'delegate.updated' },
    });
    expect(entry.oldValue).toEqual({ phone: '08011111111' });

    const again = await send(csv(), { mode: 'apply' });
    expect(again.body.counts).toMatchObject({ add: 0, replace: 0, same: 3 });
  });

  it('reads an Excel list with its numbers as numbers', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('List');
    sheet.addRow(['Work contact', 'GSM']);
    sheet.addRow([at('dee'), 2348044444444]);
    const file = Buffer.from(await book.xlsx.writeBuffer());
    const res = await send(
      file,
      { mode: 'apply', emailColumn: 'Work contact' },
      { name: 'list.xlsx' },
    );
    expect(res.status).toBe(200);
    expect(await phoneOf('dee')).toBe('2348044444444');
  });

  it('edits a number by hand, finds a delegate by it, and refuses a bad one', async () => {
    const patch = (phone: unknown) =>
      request(app())
        .patch(`/api/v1/delegates/${ids.eve}`)
        .set('Origin', ORIGIN)
        .set('Cookie', cookies.admin ?? '')
        .send({ phone });
    expect((await patch('not a number')).status).toBe(422);
    const ok = await patch('+234 805 999 9999');
    expect(ok.status).toBe(200);
    expect(ok.body.delegate.phone).toBe('+2348059999999');
    const found = await request(app())
      .get(`/api/v1/events/${eventId}/delegates?q=${encodeURIComponent('805 999 9999')}`)
      .set('Cookie', cookies.admin ?? '');
    expect(found.body.delegates).toHaveLength(1);
    expect(found.body.delegates[0].phone).toBe('+2348059999999');
    expect((await patch('')).body.delegate.phone).toBeNull();
  });

  it('refuses an archived event', async () => {
    await prisma.event.update({ where: { id: otherEventId }, data: { status: 'archived' } });
    const res = await send(csv(), { mode: 'apply' }, { target: otherEventId });
    expect(res.status).toBe(409);
  });
});
