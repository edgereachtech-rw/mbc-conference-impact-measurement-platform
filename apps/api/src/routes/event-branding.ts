import {
  eventBrandingIsEmpty,
  eventBrandingSchema,
  parseEventBranding,
  type EventBranding,
  type EventBrandingView,
} from '@mbc/shared';
import { Router, type Response } from 'express';

import { clientOf, principalOf, type createAuthMiddleware } from '../auth/middleware.js';
import { canConfigureEvents, EVENT_SETUP_ROLES } from '../auth/policies.js';
import type { PrismaClient } from '../db.js';
import { Prisma } from '../generated/prisma/client.js';
import { audit } from '../lib/audit.js';
import { HttpError } from '../lib/errors.js';
import { validate } from '../lib/validate.js';
import { organiserName, organiserOf } from '../mail/branding.js';
import { addressOf, type MailConfig } from '../mail/config.js';
import { approvedSenders, displayNameOf } from '../mail/sender.js';

interface Deps {
  prisma: () => PrismaClient;
  /** A thunk: mail settings are read when needed, never at startup. */
  mailConfig: () => MailConfig;
  middleware: ReturnType<typeof createAuthMiddleware>;
}

/**
 * An event's branding and contact details (2026-12-01): its sender, reply and contact addresses,
 * logo, colours and links. A blank field keeps the platform's setting. The sender address must be
 * one the server approves, because the mail relay refuses any other and the emails would not go.
 */
export function eventBrandingRouter({ prisma, mailConfig, middleware }: Deps): Router {
  const router = Router();
  const guard = middleware.requireRole(...EVENT_SETUP_ROLES);

  function requireAdmin(res: Response) {
    const principal = principalOf(res);
    if (!canConfigureEvents(principal)) throw new HttpError(403, 'forbidden', 'Admins only.');
    return principal;
  }

  async function loadEvent(eventId: string) {
    const event = /^[0-9a-f-]{36}$/i.test(eventId)
      ? await prisma().event.findUnique({
          where: { id: eventId },
          select: { id: true, status: true, organiser: true, branding: true },
        })
      : null;
    if (!event) throw new HttpError(404, 'not_found', 'Event not found.');
    return event;
  }

  function viewOf(event: { organiser: string; branding: unknown }): EventBrandingView {
    const config = mailConfig();
    return {
      branding: parseEventBranding(event.branding),
      organiser: organiserOf(event),
      defaults: {
        contactEmail: config.contactEmail,
        senderName: displayNameOf(config.from) || organiserName(),
        senderAddress: addressOf(config.from).toLowerCase(),
      },
      senders: approvedSenders(config),
    };
  }

  router.get('/events/:eventId/branding', guard, async (req, res) => {
    requireAdmin(res);
    res.json(viewOf(await loadEvent(String(req.params.eventId))));
  });

  router.put(
    '/events/:eventId/branding',
    guard,
    validate(eventBrandingSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const event = await loadEvent(String(req.params.eventId));
      if (event.status === 'archived') {
        throw new HttpError(409, 'event_archived', 'An archived event cannot be changed.');
      }
      const branding = req.body as EventBranding;
      const { senderAddress } = branding;
      if (senderAddress && !approvedSenders(mailConfig()).includes(senderAddress)) {
        throw new HttpError(
          422,
          'sender_not_approved',
          'That sender address is not on the approved list. Choose one from the list.',
        );
      }
      const json = branding as unknown as Prisma.InputJsonValue;
      const updated = await prisma().$transaction(async (tx) => {
        const row = await tx.event.update({
          where: { id: event.id },
          data: { branding: eventBrandingIsEmpty(branding) ? Prisma.DbNull : json },
          select: { organiser: true, branding: true },
        });
        await audit(tx, {
          action: 'event.branding_changed',
          entityType: 'event',
          entityId: event.id,
          eventId: event.id,
          actorUserId: principal.userId,
          oldValue: parseEventBranding(event.branding) as unknown as Prisma.InputJsonValue,
          newValue: json,
          ...clientOf(res),
        });
        return row;
      });
      res.json(viewOf(updated));
    },
  );

  return router;
}
