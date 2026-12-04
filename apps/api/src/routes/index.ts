import { Router } from 'express';

import type { AuthConfig } from '../auth/config.js';
import { createAuthMiddleware, originCheck } from '../auth/middleware.js';
import type { AuthService } from '../auth/service.js';
import type { PrismaClient } from '../db.js';
import type { ConflictResolver } from '../imports/resolution.js';
import type { ImportService } from '../imports/service.js';
import { cors } from '../lib/cors.js';
import type { Logger } from '../lib/logger.js';
import type { MailConfig } from '../mail/config.js';
import type { Mailer } from '../mail/mailer.js';
import type { AiClient } from '../ai/client.js';
import { aiRateLimiter, aiRouter } from './ai.js';
import { assessmentRouter } from './assessments.js';
import { attendanceRouter } from './attendance.js';
import { authRouter } from './auth.js';
import { dashboardRouter } from './dashboard.js';
import { delegateAccountRouter, type AccountStatusHooks } from './delegate-accounts.js';
import { delegateRouter } from './delegates.js';
import { delegatePhoneRouter } from './delegate-phones.js';
import { eventDelegateRouter } from './event-delegates.js';
import { badgeRouter } from './badge.js';
import { feedbackInvitationRouter } from './feedback-invitations.js';
import { onboardingRouter } from './onboarding.js';
import { eventEmailsRouter } from './event-emails.js';
import { eventBatchesRouter } from './event-batches.js';
import { consentRouter } from './consent.js';
import { eventBrandingRouter } from './event-branding.js';
import { eventSetupRouter } from './event-setup.js';
import { exportsRouter } from './exports.js';
import { followUpRouter } from './follow-ups.js';
import { feedbackRouter } from './feedback.js';
import { eventRouter } from './events.js';
import { importRouter } from './imports.js';
import { invitationRouter } from './invitations.js';
import { meEventsRouter } from './me-events.js';
import { messageRouter } from './messages.js';
import { reflectionRouter } from './reflections.js';
import { staffRouter } from './staff.js';
import { supportRouter } from './support.js';
import { journeyRouter } from './journey.js';
import { reportRouter } from './reports.js';
import { transferPlanRouter } from './transfer-plans.js';

export interface ApiDeps {
  prisma: () => PrismaClient;
  auth: AuthService;
  config: AuthConfig;
  imports: ImportService;
  resolver: ConflictResolver;
  mailer: () => Mailer;
  mailConfig: () => MailConfig;
  logger: Logger;
  now?: () => Date;
  accountStatusHooks?: AccountStatusHooks;
  /** Extra origins allowed to make state-changing requests (dev servers). */
  allowedOrigins?: readonly string[];
  /** The writing assistant (2026-11-25), or null when it is not set up. */
  ai?: () => AiClient | null;
}

/** Everything under /api/v1: origin check, session loading, then the resource routers. */
export function apiRouter(deps: ApiDeps): Router {
  const middleware = createAuthMiddleware(deps.auth, deps.config);
  const router = Router();

  const origins = [deps.config.appUrl, ...(deps.allowedOrigins ?? deps.config.allowedOrigins)];
  // CORS first: a preflight carries no cookie and must be answered before anything reads one.
  router.use(cors(origins));
  router.use(originCheck(origins));
  router.use(middleware.loadSession);

  router.use('/auth', authRouter({ auth: deps.auth, config: deps.config, middleware }));
  router.use(delegateRouter({ prisma: deps.prisma, middleware }));
  router.use(staffRouter({ prisma: deps.prisma, auth: deps.auth, middleware }));
  router.use(importRouter({ imports: deps.imports, resolver: deps.resolver, middleware }));
  // Setup first: its fixed path /events/code-preview must win over /events/:eventId below.
  router.use(eventSetupRouter({ prisma: deps.prisma, middleware, now: deps.now }));
  router.use(eventRouter({ prisma: deps.prisma, middleware }));
  const ai = deps.ai ?? (() => null);
  const aiLimit = aiRateLimiter(deps.now);
  router.use(aiRouter({ ai, middleware, limit: aiLimit }));
  router.use(
    assessmentRouter({
      prisma: deps.prisma,
      config: deps.config,
      middleware,
      now: deps.now,
      ai,
      aiLimit,
    }),
  );
  router.use(eventDelegateRouter({ prisma: deps.prisma, middleware }));
  router.use(delegatePhoneRouter({ prisma: deps.prisma, middleware }));
  router.use(
    dashboardRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(
    attendanceRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(
    reflectionRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(
    feedbackRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(
    transferPlanRouter({
      prisma: deps.prisma,
      config: deps.config,
      middleware,
      mailer: deps.mailer,
      mailConfig: deps.mailConfig,
      logger: deps.logger,
      now: deps.now,
    }),
  );
  router.use(
    meEventsRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(reportRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }));
  router.use(
    supportRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(exportsRouter({ middleware }));
  router.use(
    feedbackInvitationRouter({
      prisma: deps.prisma,
      config: deps.config,
      mailConfig: deps.mailConfig,
      mailer: deps.mailer,
      middleware,
      logger: deps.logger,
      now: deps.now,
    }),
  );
  router.use(
    onboardingRouter({
      prisma: deps.prisma,
      config: deps.config,
      mailConfig: deps.mailConfig,
      mailer: deps.mailer,
      middleware,
      logger: deps.logger,
      now: deps.now,
    }),
  );
  router.use(eventBatchesRouter({ prisma: deps.prisma, middleware }));
  router.use(eventBrandingRouter({ prisma: deps.prisma, mailConfig: deps.mailConfig, middleware }));
  router.use(eventEmailsRouter({ prisma: deps.prisma, mailConfig: deps.mailConfig, middleware }));
  router.use(
    badgeRouter({ prisma: deps.prisma, config: deps.config, middleware, logger: deps.logger }),
  );
  router.use(
    followUpRouter({
      prisma: deps.prisma,
      config: deps.config,
      mailConfig: deps.mailConfig,
      mailer: deps.mailer,
      middleware,
      logger: deps.logger,
      now: deps.now,
    }),
  );
  router.use(
    consentRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(
    journeyRouter({ prisma: deps.prisma, config: deps.config, middleware, now: deps.now }),
  );
  router.use(
    delegateAccountRouter({
      prisma: deps.prisma,
      middleware,
      logger: deps.logger,
      now: deps.now,
      hooks: deps.accountStatusHooks,
    }),
  );
  router.use(
    messageRouter({
      prisma: deps.prisma,
      mailer: deps.mailer,
      mailConfig: deps.mailConfig,
      middleware,
      logger: deps.logger,
      now: deps.now,
    }),
  );
  router.use(
    invitationRouter({
      prisma: deps.prisma,
      mailer: deps.mailer,
      config: deps.config,
      mailConfig: deps.mailConfig,
      middleware,
      logger: deps.logger,
      now: deps.now,
    }),
  );

  return router;
}
