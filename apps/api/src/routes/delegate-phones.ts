import { phoneUpdateRequestSchema, type PhoneUpdateResult } from '@mbc/shared';
import { Router } from 'express';

import { clientOf, principalOf, type createAuthMiddleware } from '../auth/middleware.js';
import { canRunImports, IMPORT_ROLES } from '../auth/policies.js';
import type { PrismaClient } from '../db.js';
import type { Prisma } from '../generated/prisma/client.js';
import { parseImportFile } from '../imports/parse.js';
import { matchPhones, suggestPhoneColumns, type PhoneDelegate } from '../imports/phones.js';
import { audit } from '../lib/audit.js';
import { normaliseEmail } from '../lib/email.js';
import { HttpError } from '../lib/errors.js';
import { uploadSingle } from './imports.js';

const UUID = /^[0-9a-f-]{36}$/i;

interface Deps {
  prisma: () => PrismaClient;
  middleware: ReturnType<typeof createAuthMiddleware>;
}

/** The event's delegates with every address each is known by; merged duplicates are left out. */
async function delegatesOf(
  db: PrismaClient | Prisma.TransactionClient,
  eventId: string,
): Promise<PhoneDelegate[]> {
  const rows = await db.delegate.findMany({
    where: { eventId, registrationStatus: { not: 'duplicate' } },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      identity: {
        select: {
          emails: {
            where: { kind: { in: ['current', 'historical'] } },
            select: { emailNormalised: true },
          },
        },
      },
    },
    orderBy: { id: 'asc' },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    phone: r.phone,
    email: normaliseEmail(r.email),
    otherEmails: r.identity?.emails.map((e) => e.emailNormalised) ?? [],
  }));
}

/**
 * Updates delegates' phone numbers from a CSV or XLSX list, matched by email (2026-12-01).
 * Admin-only. Only the phone number changes: no delegate is added, nothing else of a registration
 * is touched, a blank cell never clears a number, and the file is not kept.
 */
export function delegatePhoneRouter({ prisma, middleware }: Deps): Router {
  const router = Router();

  router.post(
    '/events/:eventId/delegates/phones',
    middleware.requireRole(...IMPORT_ROLES),
    uploadSingle,
    async (req, res) => {
      const principal = principalOf(res);
      if (!canRunImports(principal)) throw new HttpError(403, 'forbidden', 'Admins only.');
      const parsed = phoneUpdateRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new HttpError(
          422,
          'validation_failed',
          `${issue?.path.join('.')}: ${issue?.message}`,
        );
      }
      const input = parsed.data;
      if (!req.file) {
        throw new HttpError(422, 'upload_invalid', 'Send the file in the "file" field.');
      }
      const eventId = String(req.params.eventId);
      const event = UUID.test(eventId)
        ? await prisma().event.findUnique({
            where: { id: eventId },
            select: { id: true, status: true },
          })
        : null;
      if (!event) throw new HttpError(404, 'not_found', 'Event not found.');
      if (event.status === 'archived') {
        throw new HttpError(409, 'event_archived', 'Delegates of an archived event are read-only.');
      }

      const file = await parseImportFile(req.file.buffer, req.file.originalname);
      for (const column of [input.emailColumn, input.phoneColumn]) {
        if (column && !file.headers.includes(column)) {
          throw new HttpError(422, 'unknown_column', `The file has no column named "${column}".`);
        }
      }
      const suggested = suggestPhoneColumns(file.headers);
      const email = input.emailColumn || suggested.email;
      const phone = input.phoneColumn || suggested.phone;
      if (email && email === phone) {
        throw new HttpError(422, 'column_reused', 'Choose two different columns.');
      }
      const answer = (
        match: Pick<PhoneUpdateResult, 'rows' | 'counts'>,
        applied: boolean,
      ): PhoneUpdateResult => ({
        applied,
        headers: file.headers,
        emailColumn: email,
        phoneColumn: phone,
        counts: match.counts,
        rows: match.rows,
      });
      res.setHeader('Cache-Control', 'no-store');
      if (!email || !phone) {
        if (input.mode === 'apply') {
          throw new HttpError(422, 'columns_missing', 'Choose the email and phone columns.');
        }
        res.json(answer(matchPhones({ rows: [] }, { email: '', phone: '' }, [], true), false));
        return;
      }
      const columns = { email, phone };
      const replace = input.replace === 'true';
      if (input.mode === 'preview') {
        const delegates = await delegatesOf(prisma(), eventId);
        res.json(answer(matchPhones(file, columns, delegates, replace), false));
        return;
      }

      const match = await prisma().$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`import:event:${eventId}`}))`;
          const result = matchPhones(file, columns, await delegatesOf(tx, eventId), replace);
          for (const u of result.updates) {
            await tx.delegate.update({ where: { id: u.delegateId }, data: { phone: u.to } });
            // E2-4 / E17-4: who, when, old and new value, as for a correction by hand.
            await audit(tx, {
              action: 'delegate.updated',
              entityType: 'delegate',
              entityId: u.delegateId,
              eventId,
              actorUserId: principal.userId,
              oldValue: { phone: u.from },
              newValue: { phone: u.to, by: 'phone_list' },
              ...clientOf(res),
            });
          }
          await audit(tx, {
            action: 'delegate.phones_updated',
            entityType: 'event',
            entityId: eventId,
            eventId,
            actorUserId: principal.userId,
            newValue: { rows: result.rows.length, updated: result.updates.length },
            ...clientOf(res),
          });
          return result;
        },
        { maxWait: 10_000, timeout: 120_000 },
      );
      res.json(answer(match, true));
    },
  );

  return router;
}
