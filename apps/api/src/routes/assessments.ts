import {
  AI_SUMMARY_TITLE,
  type AiSummaryView,
  planTitleOf,
  waveLabel,
  askedQuestionIds,
  answerIssue,
  answerScore,
  stageNamesFor,
  assessmentStages,
  builtinBlockSchema,
  describeAnswer,
  GENERAL_SECTION,
  questionIsVisible,
  isLockedQuestion,
  PREFER_NOT_TO_ANSWER,
  sectionMirrorSchema,
  isBlankAnswer,
  sameAnswer,
  isKnowledgeQuestion,
  parseConfirmation,
  sectionMarkOf,
  stageTitleOf,
  stableShuffle,
  markedOptions,
  questionCreateSchema,
  questionFieldsSchema,
  questionOrderSchema,
  questionPatchSchema,
  responseSaveSchema,
  followUpProgressSchema,
  transferPlanVisible,
  DEFAULT_CHECKLIST_TEMPLATE,
  type ChecklistTemplate,
  sectionFieldsSchema,
  sectionKeyOf,
  sectionOrderSchema,
  sectionPatchSchema,
  stageOrder,
  stageWindowState,
  type AssessmentQuestionView,
  type AssessmentSectionView,
  type AssessmentStage,
  type DelegateQuestionView,
  type KnowledgeFeedback,
  type MyAssessment,
  type PairedResults,
  type QuestionOption,
  type RatingScale,
  type SectionMarking,
  type StageNonCompleter,
  type StageResponseDetail,
  type StageResponseListItem,
  type StageSummary,
} from '@mbc/shared';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { z } from 'zod';

import type { AiClient } from '../ai/client.js';
import { figuresForSummary, writeSummary } from '../ai/prompts.js';
import { builtinKindsIn, createBuiltinBlock, mirrorSectionInto } from '../assessments/blocks.js';
import { requireAi, type aiRateLimiter } from './ai.js';
import { planStatusFor, referenceAnswersFor } from '../assessments/references.js';
import type { AuthConfig } from '../auth/config.js';
import { clientOf, principalOf, type createAuthMiddleware } from '../auth/middleware.js';
import { canConfigureEvents, EVENT_SETUP_ROLES } from '../auth/policies.js';
import type { PrismaClient } from '../db.js';
import { Prisma } from '../generated/prisma/client.js';
import { MEDIA_TYPES, toXlsx } from '../export/xlsx.js';
import { assessmentDocument, isDocumentFormat, sendDocument } from '../export/submissions.js';
import { csvCell } from '../imports/service.js';
import { organiserName } from '../mail/branding.js';
import { audit } from '../lib/audit.js';
import { batchScopeOf, inBatch } from '../lib/batch-scope.js';
import { figureStatuses } from '../lib/eligible.js';
import { HttpError } from '../lib/errors.js';
import { raiseFollowUpSupportRequests } from '../support/requests.js';

interface Deps {
  prisma: () => PrismaClient;
  config: AuthConfig;
  middleware: ReturnType<typeof createAuthMiddleware>;
  now?: () => Date;
  /** The writing assistant (2026-11-25), or null when it is not set up. */
  ai?: () => AiClient | null;
  aiLimit?: ReturnType<typeof aiRateLimiter>;
}

const QUESTION_INCLUDE = {
  _count: { select: { answers: true } },
  section: { select: { id: true, order: true, marking: true, title: true, audience: true } },
} as const;

const SECTION_INCLUDE = {
  source: {
    select: {
      title: true,
      stage: { select: { stage: true, event: { select: { eventType: true } } } },
    },
  },
} as const;
type SectionRow = Prisma.AssessmentSectionGetPayload<{ include: typeof SECTION_INCLUDE }>;

type QuestionRow = Prisma.AssessmentQuestionGetPayload<{ include: typeof QUESTION_INCLUDE }>;

/** Scores and the correct answer are served only as the question's section marking allows. */
export function questionViewOf(q: QuestionRow): AssessmentQuestionView {
  const marking: SectionMarking = q.section?.marking ?? 'none';
  const stored = (q.options as QuestionOption[] | null) ?? null;
  const options = stored ? markedOptions(stored, marking) : null;
  return {
    id: q.id,
    questionKey: q.questionKey,
    version: q.version,
    order: q.order,
    sectionId: q.sectionId,
    prompt: q.prompt,
    helpText: q.helpText,
    type: q.type,
    required: q.required,
    area: q.area,
    options,
    scale: (q.scale as RatingScale | null) ?? null,
    maxWords: q.maxWords,
    isKnowledge: isKnowledgeQuestion({ type: q.type, options }),
    responseCount: q._count.answers,
    sourceQuestionKey: q.sourceQuestionKey,
    builtin: q.builtin,
    referenceQuestionKey: q.referenceQuestionKey,
    conditionalQuestionKey: q.conditionalQuestionKey,
    conditionalValues: q.conditionalValues,
    supportFlag: q.supportFlag,
    showReferenceAnswer: q.showReferenceAnswer,
    visibleWhen: q.visibleWhen,
    allowDecline: q.allowDecline,
  };
}

/** Delegates never receive which option is correct, nor option scores. */
export function delegateViewOf(view: AssessmentQuestionView): DelegateQuestionView {
  return {
    ...view,
    options: view.options
      ? view.options.map(({ correct: _correct, score: _score, ...rest }) => rest)
      : null,
  };
}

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

/** Untitled group first, then sections in order; within a group by question order. */
function sortQuestions<
  T extends { order: number; createdAt: Date; section: { order: number } | null },
>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      (a.section?.order ?? -1) - (b.section?.order ?? -1) ||
      a.order - b.order ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
}

function sectionViewOf(s: SectionRow): AssessmentSectionView {
  return {
    id: s.id,
    title: s.title,
    description: s.description,
    highlightDescription: s.highlightDescription,
    order: s.order,
    marking: s.marking,
    audience: s.audience,
    sourceSectionId: s.sourceSectionId,
    sourceLabel: s.source
      ? `${stageNamesFor(s.source.stage.event.eventType)[s.source.stage.stage]} · ${s.source.title}`
      : null,
  };
}

/** Whether a section is shown to a delegate registered in the given format. */
const audienceAllows = (
  section: { audience: 'all' | 'physical' | 'virtual' } | null | undefined,
  format: 'physical' | 'virtual',
) => !section || section.audience === 'all' || section.audience === format;

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Any client that can read: the shared PrismaClient or the `tx` inside $transaction. */
export type Reader = Pick<PrismaClient, 'assessmentQuestion' | 'assessmentResponse' | 'delegate'>;

/** Delegates who submitted a stage: their answers by question id, by delegate. */
/** Delegates a report is scoped to (a format or an organisation filter); absent means everyone eligible. */
export interface ReportScope {
  delegateIds: readonly string[];
}

export async function submittedAnswersBy(
  db: Reader,
  stageConfigId: string,
  eligible: EligibleStatuses,
  scope?: ReportScope,
) {
  const rows = await db.assessmentResponse.findMany({
    where: {
      stageConfigId,
      submittedAt: { not: null },
      delegate: { registrationStatus: { in: [...eligible] } },
      ...(scope ? { delegateId: { in: [...scope.delegateIds] } } : {}),
    },
    select: {
      delegateId: true,
      answers: { select: { questionId: true, score: true, correct: true } },
    },
  });
  return new Map(rows.map((r) => [r.delegateId, new Map(r.answers.map((a) => [a.questionId, a]))]));
}

/** Registration statuses a stage applies to (test registrations only where allowed). */
export type EligibleStatuses = readonly ('active' | 'test')[];

export async function activeQuestionsOf(db: Reader, stageConfigId: string) {
  const rows = await db.assessmentQuestion.findMany({
    where: { stageConfigId, retiredAt: null },
    include: QUESTION_INCLUDE,
  });
  return sortQuestions(rows).map(questionViewOf);
}

/**
 * Answers point at the exact question version answered. For reporting, every version of a
 * question (same question_key within the stage) counts as that question, so an edit after the
 * first answers does not drop them. Returns, per active question, the ids to look for, the
 * active one first.
 */
export async function versionIdsFor(
  db: Reader,
  stageConfigId: string,
  questions: readonly AssessmentQuestionView[],
) {
  const rows = await db.assessmentQuestion.findMany({
    where: { stageConfigId },
    select: { id: true, questionKey: true },
  });
  const keyOf = new Map(rows.map((r) => [r.id, r.questionKey]));
  const byKey = new Map<string, string[]>();
  for (const r of rows) byKey.set(r.questionKey, [...(byKey.get(r.questionKey) ?? []), r.id]);
  return new Map(
    questions.map((q) => {
      const key = keyOf.get(q.id);
      const others = (key ? (byKey.get(key) ?? []) : []).filter((id) => id !== q.id);
      return [q.id, [q.id, ...others]];
    }),
  );
}

/** The answer to a question in one response, whichever version of it was answered. */
export function answerTo<A extends { questionId: string }>(
  byId: ReadonlyMap<string, A>,
  ids: readonly string[] | undefined,
  questionId: string,
): A | undefined {
  for (const id of ids ?? [questionId]) {
    const a = byId.get(id);
    if (a) return a;
  }
  return undefined;
}

/**
 * The stage summary (backlog E5-6, E5-9): invited, started, submitted, response rate, the
 * knowledge average over delegates who answered every knowledge question in a submitted
 * response, and per-statement averages of rating-scale questions. Shared by the summary route
 * and the event dashboard.
 */
export async function stageSummaryFor(
  db: Reader,
  stage: { id: string; eventId: string; stage: AssessmentStage },
  eligible: EligibleStatuses,
  scope?: ReportScope,
): Promise<StageSummary> {
  const [invited, responses, questions] = await Promise.all([
    scope
      ? scope.delegateIds.length
      : db.delegate.count({
          where: { eventId: stage.eventId, registrationStatus: { in: [...eligible] } },
        }),
    db.assessmentResponse.findMany({
      where: {
        stageConfigId: stage.id,
        delegate: { registrationStatus: { in: [...eligible] } },
        ...(scope ? { delegateId: { in: [...scope.delegateIds] } } : {}),
      },
      select: {
        id: true,
        submittedAt: true,
        answers: { select: { questionId: true, value: true, score: true, correct: true } },
      },
    }),
    activeQuestionsOf(db, stage.id),
  ]);
  const submitted = responses.filter((r) => r.submittedAt);
  const versions = await versionIdsFor(db, stage.id, questions);
  const knowledgeIds = questions.filter((q) => q.isKnowledge).map((q) => q.id);
  let knowledge: StageSummary['knowledge'] = null;
  if (knowledgeIds.length) {
    const scores: number[] = [];
    for (const r of submitted) {
      const byQuestion = new Map(r.answers.map((a) => [a.questionId, a]));
      const found = knowledgeIds.map((id) => answerTo(byQuestion, versions.get(id), id));
      if (found.every(Boolean)) {
        scores.push(found.reduce((n, a) => n + (a?.correct ? 1 : 0), 0));
      }
    }
    const average = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
    knowledge = {
      questions: knowledgeIds.length,
      respondents: scores.length,
      averageScore: average === null ? null : round1(average),
      averagePercent: average === null ? null : round1((average / knowledgeIds.length) * 100),
    };
  }
  const statements: StageSummary['statements'] = questions
    .filter(
      (q) =>
        q.type === 'single_choice' &&
        !q.isKnowledge &&
        (q.options ?? []).some((o) => o.score !== null && o.score !== undefined),
    )
    .map((q) => {
      const values = submitted
        .map((r) =>
          answerTo(new Map(r.answers.map((a) => [a.questionId, a])), versions.get(q.id), q.id),
        )
        .map((a) => a?.score)
        .filter((s): s is number => typeof s === 'number');
      return {
        questionId: q.id,
        questionKey: q.questionKey,
        prompt: q.prompt,
        responses: values.length,
        average: values.length ? round1(values.reduce((a, b) => a + b, 0) / values.length) : null,
      };
    });
  const sectionTitles = new Map<string, string>();
  const sectionRows = await db.assessmentQuestion.findMany({
    where: { stageConfigId: stage.id, retiredAt: null, sectionId: { not: null } },
    select: { sectionId: true, section: { select: { title: true } } },
  });
  for (const r of sectionRows)
    if (r.sectionId && r.section) sectionTitles.set(r.sectionId, r.section.title);
  const distributions: StageSummary['distributions'] = questions
    .filter((q) => q.type === 'single_choice' && (q.options ?? []).length > 0)
    .map((q) => {
      const chosen = submitted
        .map((r) =>
          answerTo(new Map(r.answers.map((a) => [a.questionId, a])), versions.get(q.id), q.id),
        )
        .map((a) => (typeof a?.value === 'string' ? a.value : null))
        .filter((v): v is string => v !== null);
      return {
        questionId: q.id,
        questionKey: q.questionKey,
        prompt: q.prompt,
        sectionTitle: q.sectionId ? (sectionTitles.get(q.sectionId) ?? null) : null,
        builtin: q.builtin,
        visibleWhen: q.visibleWhen,
        responses: chosen.length,
        options: (q.options ?? []).map((o) => {
          const count = chosen.filter((v) => v === o.value).length;
          return {
            value: o.value,
            label: o.label,
            count,
            percent: chosen.length ? round1((count / chosen.length) * 100) : null,
          };
        }),
      };
    });
  return {
    stage: stage.stage,
    invited,
    started: responses.length,
    submitted: submitted.length,
    responseRate: invited ? round1((submitted.length / invited) * 100) : null,
    knowledge,
    statements,
    distributions,
  };
}

/**
 * Paired results of every mirrored section of a stage (backlog E11-5, E11-7): the same
 * delegates' answers before and after, matched through each question's source key, every
 * version of either question counting as that question.
 */
export async function pairedResultsFor(
  db: Reader & Pick<PrismaClient, 'assessmentSection'>,
  stage: { id: string; eventId: string; stage: AssessmentStage },
  eligible: EligibleStatuses,
  scope?: ReportScope,
): Promise<PairedResults> {
  const sections = await db.assessmentSection.findMany({
    where: { stageConfigId: stage.id, sourceSectionId: { not: null } },
    include: {
      source: {
        select: {
          title: true,
          stageConfigId: true,
          stage: { select: { stage: true, event: { select: { eventType: true } } } },
        },
      },
      questions: { where: { retiredAt: null }, include: QUESTION_INCLUDE },
    },
    orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
  });
  const after = await submittedAnswersBy(db, stage.id, eligible, scope);
  const out: PairedResults['sections'] = [];
  for (const section of sections) {
    if (!section.source) continue;
    const questions = sortQuestions(section.questions)
      .map(questionViewOf)
      .filter((q) => q.sourceQuestionKey);
    const sourceRows = await db.assessmentQuestion.findMany({
      where: {
        stageConfigId: section.source.stageConfigId,
        questionKey: { in: questions.map((q) => q.sourceQuestionKey!) },
      },
      select: { id: true, questionKey: true },
    });
    const beforeIds = new Map<string, string[]>();
    for (const r of sourceRows) {
      beforeIds.set(r.questionKey, [...(beforeIds.get(r.questionKey) ?? []), r.id]);
    }
    const afterIds = await versionIdsFor(db, stage.id, questions);
    const before = await submittedAnswersBy(db, section.source.stageConfigId, eligible, scope);
    const delegates = [...after.keys()].filter((d) => before.has(d));
    const pairOf = (delegateId: string, q: AssessmentQuestionView) => ({
      before: answerTo(before.get(delegateId)!, beforeIds.get(q.sourceQuestionKey!), ''),
      after: answerTo(after.get(delegateId)!, afterIds.get(q.id), q.id),
    });
    let knowledge: PairedResults['sections'][number]['knowledge'] = null;
    if (section.marking === 'knowledge') {
      const knowledgeQuestions = questions.filter((q) => q.isKnowledge);
      const scores: Array<[number, number]> = [];
      for (const d of delegates) {
        const pairs = knowledgeQuestions.map((q) => pairOf(d, q));
        if (!pairs.every((p) => p.before && p.after)) continue;
        scores.push([
          pairs.filter((p) => p.before?.correct).length,
          pairs.filter((p) => p.after?.correct).length,
        ]);
      }
      const n = knowledgeQuestions.length;
      const avg = (pick: 0 | 1) =>
        scores.length && n
          ? round1((scores.reduce((s, x) => s + x[pick], 0) / scores.length / n) * 100)
          : null;
      const b = avg(0);
      const a = avg(1);
      knowledge = {
        questions: n,
        paired: scores.length,
        averageBeforePercent: b,
        averageAfterPercent: a,
        changePoints: a !== null && b !== null ? round1(a - b) : null,
      };
    }
    const statements = questions
      .filter((q) => section.marking === 'scored' && q.type === 'single_choice')
      .map((q) => {
        const pairs = delegates
          .map((d) => pairOf(d, q))
          .filter(
            (p): p is { before: { score: number }; after: { score: number } } & typeof p =>
              typeof p.before?.score === 'number' && typeof p.after?.score === 'number',
          );
        const mean = (pick: 'before' | 'after') =>
          pairs.length ? round1(pairs.reduce((s, p) => s + p[pick].score, 0) / pairs.length) : null;
        const b = mean('before');
        const a = mean('after');
        return {
          questionId: q.id,
          prompt: q.prompt,
          paired: pairs.length,
          averageBefore: b,
          averageAfter: a,
          change: a !== null && b !== null ? round1(a - b) : null,
        };
      });
    out.push({
      sectionId: section.id,
      title: section.title,
      sourceStage: section.source.stage.stage,
      sourceTitle: section.source.title,
      marking: section.marking,
      knowledge,
      statements,
    });
  }
  return { stage: stage.stage, sections: out };
}

/**
 * Questions per assessment stage (admin) and the delegate's answers (E1-4 and the assessment
 * groundwork). Admin routes are M.Bryan-only and audited; delegate routes resolve the delegate's
 * own registration from the session and never accept a delegate id from the client.
 */
/**
 * Which wave of a stage a request is about. Only the follow-up stage has more than one, so the
 * parameter is optional and defaults to the first: every URL that worked before still works.
 */
/**
 * The part of a response the exports show (2026-11-25). A submitted response is shown whole; one
 * with only some of its sections submitted is shown too, with the answers of those sections only
 * (a section still open is a draft, not an answer yet). Sections are counted as the delegate saw
 * them: a section for the other attendance format is not one they had to submit.
 */
export function submittedPartOf(
  response: {
    submittedAt: Date | null;
    sections: ReadonlyArray<{ sectionKey: string; submittedAt: Date }>;
  },
  questions: readonly AssessmentQuestionView[],
  sections: ReadonlyArray<{ id: string; audience: 'all' | 'physical' | 'virtual' }>,
  attendanceFormat: string,
) {
  const audienceOf = new Map(sections.map((x) => [x.id, x.audience]));
  const keys = new Set<string>();
  for (const q of questions) {
    const audience = q.sectionId ? audienceOf.get(q.sectionId) : 'all';
    if (audience && audience !== 'all' && audience !== attendanceFormat) continue;
    keys.add(sectionKeyOf(q.sectionId));
  }
  const done = new Set(response.sections.map((x) => x.sectionKey).filter((k) => keys.has(k)));
  const complete = response.submittedAt !== null;
  const last = response.sections.reduce<Date | null>(
    (at, x) => (!at || x.submittedAt > at ? x.submittedAt : at),
    null,
  );
  return {
    complete,
    done: complete ? keys.size : done.size,
    total: keys.size,
    /** When the response was submitted, or its latest section was. */
    at: response.submittedAt ?? last,
    shows: (sectionId: string | null) => complete || done.has(sectionKeyOf(sectionId)),
  };
}

/** Where a response stands, for the export's status column. */
export function progressLabel(part: { complete: boolean; done: number; total: number }): string {
  return part.complete ? 'Submitted' : `Partly submitted (${part.done} of ${part.total} sections)`;
}

/** Responses with something submitted: the whole response, or at least one section. */
const SOMETHING_SUBMITTED = {
  OR: [{ submittedAt: { not: null } }, { sections: { some: {} } }],
} satisfies Prisma.AssessmentResponseWhereInput;

/** A saved summary as the rows of the spreadsheet's Summary sheet (2026-11-25). */
export function aiSummaryRows(summary: AiSummaryView): string[][] {
  return [
    [AI_SUMMARY_TITLE],
    [summary.overview],
    [''],
    ...summary.findings.map((f) => [`• ${f}`]),
    [''],
    [
      `Written ${summary.generatedAt.slice(0, 16).replace('T', ' ')} UTC from ${summary.basedOn} submitted response${summary.basedOn === 1 ? '' : 's'}, using the figures only. Check it against the figures before sharing.`,
    ],
  ];
}

export function waveOf(req: { query: Record<string, unknown> }): number {
  const raw = req.query.wave;
  if (raw === undefined || raw === null || raw === '') return 1;
  const wave = Number(raw);
  if (!Number.isInteger(wave) || wave < 1 || wave > 4) {
    throw new HttpError(404, 'not_found', 'Unknown assessment wave.');
  }
  return wave;
}

export function assessmentRouter({
  prisma,
  config,
  middleware,
  now,
  ai = () => null,
  aiLimit,
}: Deps): Router {
  const router = Router();
  const clock = now ?? (() => new Date());
  const guard = middleware.requireRole(...EVENT_SETUP_ROLES);
  /** Who may act as a delegate here (answer, be reminded): the sign-in flag, as everywhere. */
  const eligibleStatuses = () =>
    config.allowTestRegistrations ? (['active', 'test'] as const) : (['active'] as const);
  /** Who the admin figures count (summary, paired results, responses): the event's own choice. */
  async function figureStatusesFor(eventId: string) {
    const event = await prisma().event.findUnique({
      where: { id: eventId },
      select: { countTestDelegates: true },
    });
    return figureStatuses(event ?? { countTestDelegates: false });
  }

  function stageOf(value: string): AssessmentStage {
    if (!(assessmentStages as readonly string[]).includes(value)) {
      throw new HttpError(404, 'not_found', 'Unknown assessment stage.');
    }
    return value as AssessmentStage;
  }

  function requireAdmin(res: Response) {
    const principal = principalOf(res);
    if (!canConfigureEvents(principal)) throw new HttpError(403, 'forbidden', 'Admins only.');
    return principal;
  }

  async function loadStage(eventId: string, stage: AssessmentStage, forWrite: boolean, wave = 1) {
    const config = await prisma().assessmentStageConfig.findUnique({
      where: { eventId_stage_wave: { eventId, stage, wave } },
      include: { event: { select: { id: true, status: true, timezone: true } } },
    });
    if (!config) throw new HttpError(404, 'not_found', 'Event not found.');
    if (forWrite && config.event.status === 'archived') {
      throw new HttpError(409, 'event_archived', 'An archived event cannot be changed.');
    }
    return config;
  }

  /** The saved AI summary of a stage for one scope (2026-11-25), or null. */
  async function aiSummaryOf(
    stageConfigId: string,
    scope: Awaited<ReturnType<typeof batchScopeOf>>,
  ): Promise<AiSummaryView | null> {
    const row = await prisma().aiSummary.findUnique({
      where: { stageConfigId_scopeKey: { stageConfigId, scopeKey: scope?.id ?? 'all' } },
    });
    if (!row) return null;
    return {
      overview: row.overview,
      findings: Array.isArray(row.findings) ? row.findings.map(String) : [],
      basedOn: row.basedOn,
      generatedAt: row.generatedAt.toISOString(),
      batchId: row.batchId,
    };
  }

  const stageFromReq = (req: Request, forWrite: boolean) =>
    loadStage(String(req.params.eventId), stageOf(String(req.params.stage)), forWrite, waveOf(req));

  const activeQuestions = (stageConfigId: string) => activeQuestionsOf(prisma(), stageConfigId);

  /**
   * One assessment's submissions as a designed PDF or Word document (2026-11-21): every
   * submitted response, delegate by delegate, each question as asked with its answer. Counted
   * delegates only (the event's test-delegate choice), and audited like the other exports.
   * Partly submitted responses are included with their submitted sections (2026-11-25).
   */
  async function sendAssessmentDocument(
    res: Response,
    actorUserId: string,
    stage: Awaited<ReturnType<typeof loadStage>>,
    format: 'pdf' | 'docx',
    scope: Awaited<ReturnType<typeof batchScopeOf>> = null,
  ) {
    const statuses = await figureStatusesFor(stage.eventId);
    const [event, questions, sections, responses, invitations, registered] = await Promise.all([
      prisma().event.findUniqueOrThrow({
        where: { id: stage.eventId },
        select: { name: true, timezone: true, eventType: true },
      }),
      activeQuestions(stage.id),
      activeSections(stage.id),
      prisma().assessmentResponse.findMany({
        where: {
          stageConfigId: stage.id,
          ...SOMETHING_SUBMITTED,
          delegate: { registrationStatus: { in: [...statuses] }, ...inBatch(scope) },
        },
        select: {
          submittedAt: true,
          sections: { select: { sectionKey: true, submittedAt: true } },
          delegate: {
            select: {
              name: true,
              organisation: true,
              jobTitle: true,
              department: true,
              attendanceFormat: true,
              batch: { select: { name: true } },
            },
          },
          answers: { select: { questionId: true, value: true, correct: true } },
        },
      }),
      stage.stage === 'follow_up'
        ? prisma().assessmentInvitation.count({
            where: {
              stageConfigId: stage.id,
              kind: 'invitation',
              status: 'sent',
              delegate: { registrationStatus: { in: [...statuses] }, ...inBatch(scope) },
            },
          })
        : Promise.resolve(null),
      prisma().delegate.count({
        where: {
          eventId: stage.eventId,
          registrationStatus: { in: [...statuses] },
          ...inBatch(scope),
        },
      }),
    ]);
    const versions = await versionIdsOf(stage.id, questions);
    const title = stageTitleOf(
      {
        stage: stage.stage,
        title: stage.title,
        waveLabel: waveLabel(stage.stage, stage.wave, stage.dueAfterDays),
      },
      event.eventType,
    );
    const { blocks, meta } = assessmentDocument({
      aiSummary: await aiSummaryOf(stage.id, scope),
      organiser: organiserName(),
      batch: scope?.name ?? null,
      batchOrder: scope
        ? undefined
        : (
            await prisma().eventBatch.findMany({
              where: { eventId: stage.eventId },
              orderBy: { order: 'asc' },
              select: { name: true },
            })
          ).map((b) => b.name),
      eventName: event.name,
      timezone: event.timezone,
      generatedAt: clock(),
      title,
      sections,
      questions,
      invited: invitations ?? registered,
      responses: responses.map((r) => {
        const byId = new Map(r.answers.map((a) => [a.questionId, a]));
        const part = submittedPartOf(r, questions, sections, r.delegate.attendanceFormat);
        return {
          delegate: r.delegate,
          submittedAt: part.at,
          progress: part.complete ? null : { done: part.done, total: part.total },
          sectionShown: part.shows,
          answerOf: (q: AssessmentQuestionView) =>
            part.shows(q.sectionId) ? answerTo(byId, versions.get(q.id), q.id) : undefined,
        };
      }),
    });
    await audit(prisma(), {
      action: 'assessment.exported',
      entityType: 'assessment_stage_config',
      entityId: stage.id,
      eventId: stage.eventId,
      actorUserId,
      newValue: {
        stage: stage.stage,
        wave: stage.wave,
        format,
        rows: responses.length,
        partial: responses.filter((r) => !r.submittedAt).length,
        batch: scope?.name ?? null,
      },
      ...clientOf(res),
    });
    await sendDocument(
      res,
      format,
      blocks,
      meta,
      `${event.name} ${title}${scope ? ` ${scope.name}` : ''} submissions`,
    );
  }

  async function activeSections(stageConfigId: string): Promise<AssessmentSectionView[]> {
    const rows = await prisma().assessmentSection.findMany({
      where: { stageConfigId },
      include: SECTION_INCLUDE,
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map(sectionViewOf);
  }

  const lists = async (stageConfigId: string) => ({
    sections: await activeSections(stageConfigId),
    questions: await activeQuestions(stageConfigId),
  });

  const versionIdsOf = (stageConfigId: string, questions: readonly AssessmentQuestionView[]) =>
    versionIdsFor(prisma(), stageConfigId, questions);

  /** The section id when it belongs to the stage; null for "no section"; 422 otherwise. */
  async function sectionFor(stageConfigId: string, sectionId: string | null | undefined) {
    if (!sectionId) return null;
    const section = await prisma().assessmentSection.findFirst({
      where: { id: sectionId, stageConfigId },
      select: { id: true },
    });
    if (!section) {
      throw new HttpError(422, 'validation_failed', 'sectionId: not a section of this stage.');
    }
    return section.id;
  }

  async function nextOrder(stageConfigId: string) {
    const last = await prisma().assessmentQuestion.aggregate({
      where: { stageConfigId, retiredAt: null },
      _max: { order: true },
    });
    return (last._max.order ?? 0) + 1;
  }

  // ---------------------------------------------------------------- admin: questions

  router.get('/events/:eventId/assessments/:stage/questions', guard, async (req, res) => {
    requireAdmin(res);
    const stage = await stageFromReq(req, false);
    res.json(await lists(stage.id));
  });

  router.post(
    '/events/:eventId/assessments/:stage/questions',
    guard,
    validated(questionCreateSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const input = req.body as z.infer<typeof questionCreateSchema>;
      const sectionId = await sectionFor(stage.id, input.sectionId);
      const order = await nextOrder(stage.id);
      await assertReferenceAllowed(stage, input.referenceQuestionKey ?? null);
      await assertConditionAllowed(
        stage.id,
        order,
        input.conditionalQuestionKey ?? null,
        input.conditionalValues,
      );
      const created = await prisma().$transaction(async (tx) => {
        const row = await tx.assessmentQuestion.create({
          data: {
            stageConfigId: stage.id,
            eventId: stage.eventId,
            sectionId,
            order,
            prompt: input.prompt,
            helpText: input.helpText ?? null,
            type: input.type,
            required: input.required,
            area: input.area ?? null,
            options: input.options ? (input.options as Prisma.InputJsonValue) : undefined,
            scale:
              input.type === 'rating'
                ? ((input.scale ?? { min: 1, max: 5 }) as Prisma.InputJsonValue)
                : undefined,
            maxWords: input.maxWords ?? null,
            referenceQuestionKey: input.referenceQuestionKey ?? null,
            conditionalQuestionKey: input.conditionalQuestionKey ?? null,
            conditionalValues: input.conditionalValues,
            showReferenceAnswer: input.showReferenceAnswer,
            visibleWhen: input.visibleWhen,
            allowDecline: input.allowDecline,
            supportFlag: input.supportFlag,
          },
          include: QUESTION_INCLUDE,
        });
        await audit(tx, {
          action: 'assessment.question_created',
          entityType: 'assessment_question',
          entityId: row.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          newValue: {
            stage: stage.stage,
            prompt: row.prompt,
            type: row.type,
            version: row.version,
            knowledge: isKnowledgeQuestion({
              type: row.type,
              options: (row.options as QuestionOption[] | null) ?? null,
            }),
          },
          ...clientOf(res),
        });
        return row;
      });
      res.status(201).json({ question: questionViewOf(created), ...(await lists(stage.id)) });
    },
  );

  /**
   * A question may only refer to an answer that already exists when it is asked: a question of
   * the same event, in an earlier stage. Anything else would leave the delegate's branch
   * undecidable at the moment the form is built (requirement 10.5).
   */
  async function assertReferenceAllowed(
    stage: { eventId: string; stage: AssessmentStage },
    questionKey: string | null,
  ) {
    if (!questionKey) return;
    const target = await prisma().assessmentQuestion.findFirst({
      where: { questionKey, eventId: stage.eventId },
      select: { stage: { select: { stage: true } } },
    });
    if (!target) {
      throw new HttpError(400, 'unknown_reference', 'That question is not part of this event.');
    }
    if (stageOrder[target.stage.stage] >= stageOrder[stage.stage]) {
      throw new HttpError(
        400,
        'reference_not_earlier',
        'A question can only refer to a stage that comes before this one.',
      );
    }
  }

  /** A conditional question must depend on an earlier choice in this exact assessment. */
  async function assertConditionAllowed(
    stageConfigId: string,
    questionOrder: number,
    questionKey: string | null,
    values: string[],
  ) {
    if (!questionKey) return;
    const source = await prisma().assessmentQuestion.findFirst({
      where: { stageConfigId, questionKey, retiredAt: null, order: { lt: questionOrder } },
      select: { type: true, options: true },
    });
    if (!source) {
      throw new HttpError(
        400,
        'condition_not_earlier',
        'Choose an earlier question from this assessment to control when this question appears.',
      );
    }
    const available =
      source.type === 'yes_no'
        ? ['true', 'false']
        : source.type === 'single_choice' || source.type === 'multiple_choice'
          ? ((source.options as QuestionOption[] | null) ?? []).map((option) => option.value)
          : [];
    if (available.length === 0) {
      throw new HttpError(
        400,
        'condition_not_choice',
        'The controlling question must have answer options.',
      );
    }
    if (values.length === 0 || values.some((value) => !available.includes(value))) {
      throw new HttpError(
        400,
        'condition_value_invalid',
        'Choose valid answers for this condition.',
      );
    }
  }

  router.patch(
    '/events/:eventId/assessments/:stage/questions/:questionId',
    guard,
    validated(questionPatchSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const current = await prisma().assessmentQuestion.findFirst({
        where: { id: String(req.params.questionId), stageConfigId: stage.id, retiredAt: null },
        include: QUESTION_INCLUDE,
      });
      if (!current) throw new HttpError(404, 'not_found', 'Question not found.');
      const patch = req.body as z.infer<typeof questionPatchSchema>;
      if (
        isLockedQuestion(current) &&
        (patch.prompt !== undefined ||
          patch.type !== undefined ||
          patch.options !== undefined ||
          patch.scale !== undefined)
      ) {
        throw new HttpError(
          409,
          'locked_question',
          current.builtin
            ? 'Built-in questions keep their wording and options; change whether they are required or add help text.'
            : 'A repeated question keeps the wording and options of the original so answers can be paired.',
        );
      }
      const sectionId =
        patch.sectionId === undefined
          ? current.sectionId
          : await sectionFor(stage.id, patch.sectionId);
      const merged = questionFieldsSchema.safeParse({
        prompt: patch.prompt ?? current.prompt,
        helpText: patch.helpText === undefined ? current.helpText : patch.helpText,
        type: patch.type ?? current.type,
        required: patch.required ?? current.required,
        area: patch.area === undefined ? current.area : patch.area,
        options:
          patch.options === undefined
            ? ((current.options as QuestionOption[] | null) ?? undefined)
            : (patch.options ?? undefined),
        scale:
          patch.scale === undefined
            ? ((current.scale as RatingScale | null) ?? undefined)
            : (patch.scale ?? undefined),
        maxWords: patch.maxWords === undefined ? current.maxWords : patch.maxWords,
        referenceQuestionKey:
          patch.referenceQuestionKey === undefined
            ? current.referenceQuestionKey
            : patch.referenceQuestionKey,
        showReferenceAnswer: patch.showReferenceAnswer ?? current.showReferenceAnswer,
        visibleWhen: patch.visibleWhen ?? current.visibleWhen,
        conditionalQuestionKey:
          patch.conditionalQuestionKey === undefined
            ? current.conditionalQuestionKey
            : patch.conditionalQuestionKey,
        conditionalValues: patch.conditionalValues ?? current.conditionalValues,
        allowDecline: patch.allowDecline ?? current.allowDecline,
        supportFlag: patch.supportFlag ?? current.supportFlag,
      });
      if (!merged.success) {
        const issue = merged.error.issues[0];
        throw new HttpError(
          422,
          'validation_failed',
          `${issue?.path.join('.')}: ${issue?.message}`,
        );
      }
      await assertReferenceAllowed(stage, merged.data.referenceQuestionKey ?? null);
      await assertConditionAllowed(
        stage.id,
        current.order,
        merged.data.conditionalQuestionKey ?? null,
        merged.data.conditionalValues,
      );
      const data = {
        prompt: merged.data.prompt,
        helpText: merged.data.helpText ?? null,
        type: merged.data.type,
        required: merged.data.required,
        area: merged.data.area ?? null,
        referenceQuestionKey: merged.data.referenceQuestionKey ?? null,
        showReferenceAnswer: merged.data.showReferenceAnswer,
        visibleWhen: merged.data.visibleWhen,
        conditionalQuestionKey: merged.data.conditionalQuestionKey ?? null,
        conditionalValues: merged.data.conditionalValues,
        allowDecline: merged.data.allowDecline,
        supportFlag: merged.data.supportFlag,
        options: merged.data.options
          ? (merged.data.options as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        scale:
          merged.data.type === 'rating'
            ? ((merged.data.scale ?? { min: 1, max: 5 }) as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        maxWords: merged.data.maxWords ?? null,
      };
      const answered = current._count.answers > 0;
      const saved = await prisma().$transaction(async (tx) => {
        let row;
        if (answered) {
          // Answers exist: keep the answered wording as it was and create the next version.
          await tx.assessmentQuestion.update({
            where: { id: current.id },
            data: { retiredAt: clock() },
          });
          row = await tx.assessmentQuestion.create({
            data: {
              stageConfigId: stage.id,
              eventId: stage.eventId,
              questionKey: current.questionKey,
              version: current.version + 1,
              order: current.order,
              sectionId,
              sourceQuestionKey: current.sourceQuestionKey,
              builtin: current.builtin,
              ...data,
            },
            include: QUESTION_INCLUDE,
          });
        } else {
          row = await tx.assessmentQuestion.update({
            where: { id: current.id },
            data: { ...data, sectionId },
            include: QUESTION_INCLUDE,
          });
        }
        await audit(tx, {
          action: answered ? 'assessment.question_versioned' : 'assessment.question_updated',
          entityType: 'assessment_question',
          entityId: row.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          oldValue: { id: current.id, version: current.version, prompt: current.prompt },
          newValue: { version: row.version, prompt: row.prompt, type: row.type },
          ...clientOf(res),
        });
        return row;
      });
      res.json({ question: questionViewOf(saved), ...(await lists(stage.id)) });
    },
  );

  router.delete(
    '/events/:eventId/assessments/:stage/questions/:questionId',
    guard,
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const current = await prisma().assessmentQuestion.findFirst({
        where: { id: String(req.params.questionId), stageConfigId: stage.id, retiredAt: null },
        include: QUESTION_INCLUDE,
      });
      if (!current) throw new HttpError(404, 'not_found', 'Question not found.');
      const keep = current._count.answers > 0;
      await prisma().$transaction(async (tx) => {
        if (keep) {
          await tx.assessmentQuestion.update({
            where: { id: current.id },
            data: { retiredAt: clock() },
          });
        } else {
          await tx.assessmentQuestion.delete({ where: { id: current.id } });
        }
        await audit(tx, {
          action: keep ? 'assessment.question_retired' : 'assessment.question_deleted',
          entityType: 'assessment_question',
          entityId: current.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          oldValue: {
            prompt: current.prompt,
            version: current.version,
            answers: current._count.answers,
          },
          ...clientOf(res),
        });
      });
      res.json(await lists(stage.id));
    },
  );

  router.put(
    '/events/:eventId/assessments/:stage/questions/order',
    guard,
    validated(questionOrderSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const { questionIds } = req.body as z.infer<typeof questionOrderSchema>;
      const active = await prisma().assessmentQuestion.findMany({
        where: { stageConfigId: stage.id, retiredAt: null },
        select: { id: true },
      });
      const ids = new Set(active.map((q) => q.id));
      if (questionIds.length !== ids.size || !questionIds.every((id) => ids.has(id))) {
        throw new HttpError(
          422,
          'validation_failed',
          'List every question of the stage exactly once.',
        );
      }
      await prisma().$transaction(async (tx) => {
        for (const [index, id] of questionIds.entries()) {
          await tx.assessmentQuestion.update({ where: { id }, data: { order: index + 1 } });
        }
        await audit(tx, {
          action: 'assessment.questions_reordered',
          entityType: 'assessment_stage_config',
          entityId: stage.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          newValue: { questionIds },
          ...clientOf(res),
        });
      });
      res.json(await lists(stage.id));
    },
  );

  // ---------------------------------------------------------------- admin: sections

  router.post(
    '/events/:eventId/assessments/:stage/sections',
    guard,
    validated(sectionFieldsSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const input = req.body as z.infer<typeof sectionFieldsSchema>;
      const last = await prisma().assessmentSection.aggregate({
        where: { stageConfigId: stage.id },
        _max: { order: true },
      });
      const section = await prisma().$transaction(async (tx) => {
        const row = await tx.assessmentSection.create({
          data: {
            stageConfigId: stage.id,
            eventId: stage.eventId,
            title: input.title,
            description: input.description ?? null,
            highlightDescription: input.highlightDescription,
            marking: input.marking,
            audience: input.audience,
            order: (last._max.order ?? 0) + 1,
          },
          include: SECTION_INCLUDE,
        });
        await audit(tx, {
          action: 'assessment.section_created',
          entityType: 'assessment_section',
          entityId: row.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          newValue: { stage: stage.stage, title: row.title, marking: row.marking },
          ...clientOf(res),
        });
        return row;
      });
      res.status(201).json({ section: sectionViewOf(section), ...(await lists(stage.id)) });
    },
  );

  router.post(
    '/events/:eventId/assessments/:stage/sections/mirror',
    guard,
    validated(sectionMirrorSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const input = req.body as z.infer<typeof sectionMirrorSchema>;
      const source = await prisma().assessmentSection.findFirst({
        where: { id: input.sourceSectionId, eventId: stage.eventId },
        select: { id: true, stageConfigId: true, title: true },
      });
      if (!source) {
        throw new HttpError(
          422,
          'validation_failed',
          'sourceSectionId: not a section of this event.',
        );
      }
      if (source.stageConfigId === stage.id) {
        throw new HttpError(
          422,
          'validation_failed',
          'A section cannot repeat a section of its own stage.',
        );
      }
      const already = await prisma().assessmentSection.findFirst({
        where: { stageConfigId: stage.id, sourceSectionId: source.id },
        select: { id: true },
      });
      if (already) {
        throw new HttpError(409, 'already_mirrored', 'This stage already repeats that section.');
      }
      const created = await prisma().$transaction(async (tx) => {
        const result = await mirrorSectionInto(tx, stage, source.id, { title: input.title });
        if (!result) throw new HttpError(422, 'validation_failed', 'Source section not found.');
        await audit(tx, {
          action: 'assessment.section_mirrored',
          entityType: 'assessment_section',
          entityId: result.section.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          newValue: { stage: stage.stage, sourceSectionId: source.id, questions: result.questions },
          ...clientOf(res),
        });
        return result.section;
      });
      const sections = await activeSections(stage.id);
      res.status(201).json({
        section: sections.find((s) => s.id === created.id) ?? null,
        ...(await lists(stage.id)),
      });
    },
  );

  router.post(
    '/events/:eventId/assessments/:stage/sections/builtin',
    guard,
    validated(builtinBlockSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const { kind } = req.body as z.infer<typeof builtinBlockSchema>;
      const present = await builtinKindsIn(prisma(), stage.id);
      if (present.includes(kind)) {
        throw new HttpError(409, 'already_present', 'This stage already has that block.');
      }
      const created = await prisma().$transaction(async (tx) => {
        const result = await createBuiltinBlock(tx, stage, kind);
        await audit(tx, {
          action: 'assessment.builtin_added',
          entityType: 'assessment_section',
          entityId: result.section.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          newValue: { stage: stage.stage, kind, questions: result.questions },
          ...clientOf(res),
        });
        return result.section;
      });
      const sections = await activeSections(stage.id);
      res.status(201).json({
        section: sections.find((s) => s.id === created.id) ?? null,
        ...(await lists(stage.id)),
      });
    },
  );

  router.patch(
    '/events/:eventId/assessments/:stage/sections/:sectionId',
    guard,
    validated(sectionPatchSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const current = await prisma().assessmentSection.findFirst({
        where: { id: String(req.params.sectionId), stageConfigId: stage.id },
      });
      if (!current) throw new HttpError(404, 'not_found', 'Section not found.');
      const patch = req.body as z.infer<typeof sectionPatchSchema>;
      await prisma().$transaction(async (tx) => {
        await tx.assessmentSection.update({
          where: { id: current.id },
          data: {
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.description !== undefined ? { description: patch.description ?? null } : {}),
            ...(patch.highlightDescription !== undefined
              ? { highlightDescription: patch.highlightDescription }
              : {}),
            ...(patch.marking !== undefined ? { marking: patch.marking } : {}),
            ...(patch.audience !== undefined ? { audience: patch.audience } : {}),
          },
        });
        await audit(tx, {
          action: 'assessment.section_updated',
          entityType: 'assessment_section',
          entityId: current.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          oldValue: { title: current.title, marking: current.marking },
          newValue: patch as Prisma.InputJsonValue,
          ...clientOf(res),
        });
      });
      res.json(await lists(stage.id));
    },
  );

  router.delete(
    '/events/:eventId/assessments/:stage/sections/:sectionId',
    guard,
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const current = await prisma().assessmentSection.findFirst({
        where: { id: String(req.params.sectionId), stageConfigId: stage.id },
        include: { _count: { select: { questions: true } } },
      });
      if (!current) throw new HttpError(404, 'not_found', 'Section not found.');
      await prisma().$transaction(async (tx) => {
        // Questions keep existing; they move to the untitled group (the foreign key is SET NULL).
        await tx.assessmentSection.delete({ where: { id: current.id } });
        await audit(tx, {
          action: 'assessment.section_deleted',
          entityType: 'assessment_section',
          entityId: current.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          oldValue: { title: current.title, questions: current._count.questions },
          ...clientOf(res),
        });
      });
      res.json(await lists(stage.id));
    },
  );

  router.put(
    '/events/:eventId/assessments/:stage/sections/order',
    guard,
    validated(sectionOrderSchema),
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, true);
      const { sectionIds } = req.body as z.infer<typeof sectionOrderSchema>;
      const existing = await prisma().assessmentSection.findMany({
        where: { stageConfigId: stage.id },
        select: { id: true },
      });
      const ids = new Set(existing.map((x) => x.id));
      if (sectionIds.length !== ids.size || !sectionIds.every((id) => ids.has(id))) {
        throw new HttpError(
          422,
          'validation_failed',
          'List every section of the stage exactly once.',
        );
      }
      await prisma().$transaction(async (tx) => {
        for (const [index, id] of sectionIds.entries()) {
          await tx.assessmentSection.update({ where: { id }, data: { order: index + 1 } });
        }
        await audit(tx, {
          action: 'assessment.sections_reordered',
          entityType: 'assessment_stage_config',
          entityId: stage.id,
          eventId: stage.eventId,
          actorUserId: principal.userId,
          newValue: { sectionIds },
          ...clientOf(res),
        });
      });
      res.json(await lists(stage.id));
    },
  );

  // ---------------------------------------------------------------- admin: summary and export

  router.get('/events/:eventId/assessments/:stage/summary', guard, async (req, res) => {
    requireAdmin(res);
    const stage = await stageFromReq(req, false);
    const summary = await stageSummaryFor(prisma(), stage, await figureStatusesFor(stage.eventId));
    res.json({ summary });
  });

  router.get('/events/:eventId/assessments/:stage/paired', guard, async (req, res) => {
    requireAdmin(res);
    const stage = await stageFromReq(req, false);
    res.json({
      paired: await pairedResultsFor(prisma(), stage, await figureStatusesFor(stage.eventId)),
    });
  });

  // A written summary of the results (2026-11-25), saved per batch scope and printed in the
  // exports of the same scope. Decision 2026-11-25: no delegate data leaves the platform, so it
  // is written from the figures of the summary above (counts, averages, option shares) and the
  // admins' own wording of the questions; never a name, an email or a typed answer.
  router.get('/events/:eventId/assessments/:stage/ai-summary', guard, async (req, res) => {
    requireAdmin(res);
    const stage = await stageFromReq(req, false);
    const scope = await batchScopeOf(prisma(), stage.eventId, req.query.batch);
    res.json({ enabled: ai() !== null, summary: await aiSummaryOf(stage.id, scope) });
  });

  router.post('/events/:eventId/assessments/:stage/ai-summary', guard, async (req, res) => {
    const principal = requireAdmin(res);
    const stage = await stageFromReq(req, false);
    const scope = await batchScopeOf(prisma(), stage.eventId, req.query.batch);
    const client = requireAi(ai);
    aiLimit?.(principal.userId);
    const statuses = await figureStatusesFor(stage.eventId);
    const reportScope = scope
      ? {
          delegateIds: (
            await prisma().delegate.findMany({
              where: {
                eventId: stage.eventId,
                batchId: scope.id,
                registrationStatus: { in: [...statuses] },
              },
              select: { id: true },
            })
          ).map((d) => d.id),
        }
      : undefined;
    const figures = await stageSummaryFor(prisma(), stage, statuses, reportScope);
    if (figures.submitted === 0) {
      throw new HttpError(
        409,
        'nothing_to_summarise',
        'No response has been submitted yet, so there is nothing to summarise.',
      );
    }
    const event = await prisma().event.findUniqueOrThrow({
      where: { id: stage.eventId },
      select: { eventType: true },
    });
    const title = stageTitleOf(
      {
        stage: stage.stage,
        title: stage.title,
        waveLabel: waveLabel(stage.stage, stage.wave, stage.dueAfterDays),
      },
      event.eventType,
    );
    const written = await writeSummary(
      client,
      figuresForSummary(title, figures, scope?.name ?? null),
    );
    const data = {
      overview: written.overview,
      findings: written.findings,
      basedOn: figures.submitted,
      model: client.model,
      createdByUserId: principal.userId,
      generatedAt: clock(),
    };
    const scopeKey = scope?.id ?? 'all';
    await prisma().aiSummary.upsert({
      where: { stageConfigId_scopeKey: { stageConfigId: stage.id, scopeKey } },
      create: {
        eventId: stage.eventId,
        stageConfigId: stage.id,
        batchId: scope?.id ?? null,
        scopeKey,
        ...data,
      },
      update: data,
    });
    await audit(prisma(), {
      action: 'assessment.ai_summary_written',
      entityType: 'assessment_stage_config',
      entityId: stage.id,
      eventId: stage.eventId,
      actorUserId: principal.userId,
      newValue: {
        stage: stage.stage,
        wave: stage.wave,
        batch: scope?.name ?? null,
        basedOn: figures.submitted,
        model: client.model,
      },
      ...clientOf(res),
    });
    res.json({ enabled: true, summary: await aiSummaryOf(stage.id, scope) });
  });

  // Delegates the stage applies to who have not submitted it, for reminders (E5-9).
  router.get('/events/:eventId/assessments/:stage/non-completers', guard, async (req, res) => {
    requireAdmin(res);
    const stage = await stageFromReq(req, false);
    const rows = await prisma().delegate.findMany({
      where: {
        eventId: stage.eventId,
        registrationStatus: { in: [...eligibleStatuses()] },
        assessmentResponses: { none: { stageConfigId: stage.id, submittedAt: { not: null } } },
      },
      select: {
        id: true,
        name: true,
        email: true,
        organisation: true,
        userAccountId: true,
        assessmentResponses: { where: { stageConfigId: stage.id }, select: { id: true } },
      },
      orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
    });
    const delegates: StageNonCompleter[] = rows.map((d) => ({
      id: d.id,
      name: d.name,
      email: d.email,
      organisation: d.organisation,
      signedUp: d.userAccountId !== null,
      started: d.assessmentResponses.length > 0,
    }));
    res.json({ delegates });
  });

  /** The stage's sections that hold questions, in display order, keyed for submissions. */
  async function sectionsForResponses(stageConfigId: string) {
    const [sections, questions] = await Promise.all([
      activeSections(stageConfigId),
      activeQuestions(stageConfigId),
    ]);
    const keys: Array<{
      key: string;
      title: string;
      description: string | null;
      marking: AssessmentSectionView['marking'];
    }> = [];
    if (questions.some((q) => !q.sectionId)) {
      keys.push({ key: GENERAL_SECTION, title: 'Questions', description: null, marking: 'none' });
    }
    for (const section of sections) {
      if (questions.some((q) => q.sectionId === section.id)) {
        keys.push({
          key: section.id,
          title: section.title,
          description: section.description,
          marking: section.marking,
        });
      }
    }
    return { keys, questions };
  }

  // Every delegate who started or submitted the stage, with their section progress.
  router.get('/events/:eventId/assessments/:stage/responses', guard, async (req, res) => {
    requireAdmin(res);
    const stage = await stageFromReq(req, false);
    const { keys } = await sectionsForResponses(stage.id);
    const valid = new Set(keys.map((k) => k.key));
    const rows = await prisma().assessmentResponse.findMany({
      where: {
        stageConfigId: stage.id,
        delegate: { registrationStatus: { in: [...(await figureStatusesFor(stage.eventId))] } },
      },
      select: {
        delegateId: true,
        submittedAt: true,
        updatedAt: true,
        delegate: { select: { name: true, email: true, organisation: true } },
        _count: { select: { answers: true } },
        sections: { select: { sectionKey: true } },
      },
      orderBy: [{ submittedAt: 'desc' }, { updatedAt: 'desc' }],
    });
    const responses: StageResponseListItem[] = rows.map((r) => ({
      delegateId: r.delegateId,
      name: r.delegate.name,
      email: r.delegate.email,
      organisation: r.delegate.organisation,
      submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
      updatedAt: r.updatedAt.toISOString(),
      sectionsSubmitted: r.sections.filter((x) => valid.has(x.sectionKey)).length,
      sectionsTotal: keys.length,
      answered: r._count.answers,
    }));
    res.json({ responses });
  });

  // One delegate's response: every section with its title, every question with its answer.
  // Viewing is audited (who looked at whose answers), never the answers themselves.
  router.get(
    '/events/:eventId/assessments/:stage/responses/:delegateId',
    guard,
    async (req, res) => {
      const principal = requireAdmin(res);
      const stage = await stageFromReq(req, false);
      const delegateId = String(req.params.delegateId);
      if (!/^[0-9a-f-]{36}$/i.test(delegateId)) {
        throw new HttpError(404, 'not_found', 'No response from this delegate.');
      }
      const response = await prisma().assessmentResponse.findFirst({
        where: { stageConfigId: stage.id, delegateId },
        select: {
          id: true,
          submittedAt: true,
          updatedAt: true,
          delegate: { select: { id: true, name: true, email: true, organisation: true } },
          answers: { select: { questionId: true, value: true, correct: true, score: true } },
          sections: { select: { sectionKey: true, submittedAt: true } },
        },
      });
      if (!response) throw new HttpError(404, 'not_found', 'No response from this delegate.');
      const { keys, questions } = await sectionsForResponses(stage.id);
      const versions = await versionIdsOf(stage.id, questions);
      const byId = new Map(response.answers.map((a) => [a.questionId, a]));
      const submitted = new Map(response.sections.map((x) => [x.sectionKey, x.submittedAt]));
      // A conditional question this delegate was never asked is left out, rather than shown
      // as unanswered (decision 2026-11-19).
      const asked = askedQuestionIds(
        questions,
        (id) => answerTo(byId, versions.get(id), id)?.value,
      );
      const detail: StageResponseDetail = {
        delegate: response.delegate,
        submittedAt: response.submittedAt ? response.submittedAt.toISOString() : null,
        updatedAt: response.updatedAt.toISOString(),
        sections: keys.map((k) => ({
          ...k,
          submittedAt: submitted.get(k.key)?.toISOString() ?? null,
          questions: questions
            .filter((q) => sectionKeyOf(q.sectionId) === k.key && asked.has(q.id))
            .map((q) => {
              const a = answerTo(byId, versions.get(q.id), q.id);
              return {
                id: q.id,
                prompt: q.prompt,
                type: q.type,
                required: q.required,
                isKnowledge: q.isKnowledge,
                answer: describeAnswer(q, a?.value),
                correct: a?.correct ?? null,
                score: a?.score ?? null,
              };
            }),
        })),
      };
      await audit(prisma(), {
        action: 'assessment.response_viewed',
        entityType: 'assessment_response',
        entityId: response.id,
        eventId: stage.eventId,
        actorUserId: principal.userId,
        newValue: { stage: stage.stage, delegateId: response.delegate.id },
        ...clientOf(res),
      });
      res.json({ response: detail });
    },
  );

  // Submitted responses of a stage as CSV, one row per delegate and one column per question
  // (E5-10: the summary of expectations and baseline results M.Bryan receives before the
  // conference). Knowledge questions add a "correct" column and a total. The download is
  // audited without any of its contents.
  // One row per submitted response, as a spreadsheet (xlsx) or as CSV for a data pipeline.
  // A partly submitted response has its row too, with the answers of its submitted sections and
  // a status column saying how far it got (2026-11-25).
  router.get('/events/:eventId/assessments/:stage/responses.:format', guard, async (req, res) => {
    const principal = requireAdmin(res);
    const format = String(req.params.format);
    if (format !== 'csv' && format !== 'xlsx' && !isDocumentFormat(format))
      throw new HttpError(404, 'not_found', 'No such format.');
    const stage = await stageFromReq(req, false);
    const scope = await batchScopeOf(prisma(), stage.eventId, req.query.batch);
    if (isDocumentFormat(format)) {
      await sendAssessmentDocument(res, principal.userId, stage, format, scope);
      return;
    }
    const [questions, sections, responses] = await Promise.all([
      activeQuestions(stage.id),
      activeSections(stage.id),
      prisma().assessmentResponse.findMany({
        // Counted delegates only, as the PDF and Word documents and the figures (2026-12-01).
        where: {
          stageConfigId: stage.id,
          ...SOMETHING_SUBMITTED,
          delegate: {
            registrationStatus: { in: [...(await figureStatusesFor(stage.eventId))] },
            ...inBatch(scope),
          },
        },
        orderBy: { submittedAt: 'asc' },
        select: {
          submittedAt: true,
          sections: { select: { sectionKey: true, submittedAt: true } },
          delegate: {
            select: {
              name: true,
              email: true,
              organisation: true,
              jobTitle: true,
              department: true,
              batch: { select: { name: true } },
              country: true,
              attendanceFormat: true,
              capacity: true,
            },
          },
          answers: { select: { questionId: true, value: true, correct: true } },
        },
      }),
    ]);
    const versions = await versionIdsOf(stage.id, questions);
    const knowledge = questions.filter((q) => q.isKnowledge);
    // Column headers carry the section title so the export reads section by section.
    const titleOf = new Map(sections.map((x) => [x.id, x.title]));
    const titled = (q: AssessmentQuestionView) => {
      const title = q.sectionId ? titleOf.get(q.sectionId) : undefined;
      return title ? `${title} · ${q.prompt}` : q.prompt;
    };
    const header = [
      'Name',
      'Email',
      'Organisation',
      'Job title',
      'Department',
      'Batch',
      'Country',
      'Attendance format',
      'Capacity',
      'Status',
      'Submitted at (UTC)',
      ...questions.map(titled),
      ...knowledge.map((q) => `${titled(q)} (correct?)`),
      ...(knowledge.length ? [`Knowledge score (of ${knowledge.length})`] : []),
    ];
    const rows: Array<Array<string | number>> = [];
    // Every batch: batch by batch, then by name (2026-11-22).
    const order = scope
      ? []
      : (
          await prisma().eventBatch.findMany({
            where: { eventId: stage.eventId },
            orderBy: { order: 'asc' },
            select: { name: true },
          })
        ).map((b) => b.name);
    const rank = (name: string | undefined) => {
      const i = name ? order.indexOf(name) : -1;
      return i < 0 ? order.length : i;
    };
    responses.sort(
      (a, b) =>
        rank(a.delegate.batch?.name) - rank(b.delegate.batch?.name) ||
        a.delegate.name.localeCompare(b.delegate.name, 'en', { sensitivity: 'base' }),
    );
    for (const r of responses) {
      const byId = new Map(r.answers.map((a) => [a.questionId, a]));
      const d = r.delegate;
      const part = submittedPartOf(r, questions, sections, d.attendanceFormat);
      const answerOf = (q: AssessmentQuestionView) =>
        part.shows(q.sectionId) ? answerTo(byId, versions.get(q.id), q.id) : undefined;
      const cells = [
        d.name,
        d.email,
        d.organisation ?? '',
        d.jobTitle ?? '',
        d.department ?? '',
        d.batch?.name ?? '',
        d.country ?? '',
        d.attendanceFormat,
        d.capacity,
        progressLabel(part),
        part.at?.toISOString() ?? '',
        ...questions.map((q) => describeAnswer(q, answerOf(q)?.value)),
        ...knowledge.map((q) => {
          const a = answerOf(q);
          return a ? (a.correct ? 'Yes' : 'No') : '';
        }),
        // A score is a number so a spreadsheet can total and chart it without retyping.
        ...(knowledge.length
          ? [knowledge.reduce((n, q) => n + (answerOf(q)?.correct ? 1 : 0), 0)]
          : []),
      ];
      rows.push(cells);
    }
    await audit(prisma(), {
      action: 'assessment.exported',
      entityType: 'assessment_stage_config',
      entityId: stage.id,
      eventId: stage.eventId,
      actorUserId: principal.userId,
      newValue: {
        stage: stage.stage,
        format,
        rows: responses.length,
        partial: responses.filter((r) => !r.submittedAt).length,
        questions: questions.length,
      },
      ...clientOf(res),
    });
    const name = `${stage.stage}-responses${scope ? `-${scope.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : ''}-${clock().toISOString().slice(0, 10)}`;
    res.setHeader('Content-Type', format === 'xlsx' ? MEDIA_TYPES.xlsx : 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.${format}"`);
    if (format === 'xlsx') {
      const written = await aiSummaryOf(stage.id, scope);
      res.send(
        await toXlsx(
          [
            { name: 'Responses', header, rows },
            ...(written ? [{ name: 'Summary', rows: aiSummaryRows(written) }] : []),
          ],
          { title: `${stage.stage} responses`, organiser: organiserName() },
        ),
      );
      return;
    }
    const lines = [header.map(csvCell).join(',')];
    for (const row of rows) lines.push(row.map((c) => csvCell(String(c))).join(','));
    res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
  });

  // ---------------------------------------------------------------- delegate: answering

  async function myRegistration(res: Response, eventId: string) {
    const principal = principalOf(res);
    if (principal.role !== 'delegate') {
      throw new HttpError(403, 'forbidden', 'Assessments are answered by delegates.');
    }
    if (!principal.identityId) {
      throw new HttpError(404, 'not_found', 'No event of yours has this id.');
    }
    const delegate = await prisma().delegate.findFirst({
      where: {
        eventId,
        identityId: principal.identityId,
        registrationStatus: { in: [...eligibleStatuses()] },
        event: { status: 'active' },
      },
      select: { id: true, eventId: true, attendanceFormat: true },
    });
    if (!delegate) throw new HttpError(404, 'not_found', 'No event of yours has this id.');
    return delegate;
  }

  /** What the built-in blocks need: reference answers and the plan status, once per request. */
  /** Transfer Planning hidden by the organisers (2026-11-08): a follow-up shows no plan. */
  /**
   * Whether Transfer Planning is hidden right now, and the follow-up wording of the
   * checklist-and-commitment form when the event uses it (2026-11-20).
   */
  async function planSetupFor(eventId: string) {
    const event = await prisma().event.findUnique({
      where: { id: eventId },
      select: {
        transferPlanVisibility: true,
        transferPlanShownFrom: true,
        transferPlanMode: true,
        transferPlanTemplate: true,
      },
    });
    const hidden = !event || !transferPlanVisible(event, clock());
    const commitment =
      event?.transferPlanMode === 'commitment'
        ? ((event.transferPlanTemplate as ChecklistTemplate | null) ?? DEFAULT_CHECKLIST_TEMPLATE)
            .followUp
        : undefined;
    return { hidden, commitment };
  }

  /**
   * The plans a follow-up asks about (2026-11-09): every plan of the delegate that is not
   * completed (a completed plan is finished and read-only), oldest first, with the actions
   * something has been written in. An empty action card has nothing to report on.
   */
  async function followUpPlans(eventId: string, delegateId: string) {
    const plans = await prisma().transferPlan.findMany({
      where: { eventId, delegateId, status: { not: 'completed' } },
      orderBy: { sequence: 'asc' },
      select: {
        id: true,
        sequence: true,
        title: true,
        status: true,
        version: true,
        actions: {
          orderBy: { order: 'asc' },
          select: {
            id: true,
            order: true,
            title: true,
            action: true,
            isPriority: true,
            progressStatus: true,
            targetOn: true,
            progress: {
              where: { followUpWave: { not: null } },
              orderBy: [{ followUpWave: 'asc' }, { recordedAt: 'asc' }],
              select: {
                followUpWave: true,
                waveLabel: true,
                status: true,
                note: true,
                occurredOn: true,
                recordedAt: true,
              },
            },
          },
        },
      },
    });
    return plans.map((p) => ({ ...p, actions: p.actions.filter((a) => a.action.trim() !== '') }));
  }

  async function contextFor(eventId: string, delegateId: string) {
    const [references, planStatus, plans, planSetup] = await Promise.all([
      referenceAnswersFor(prisma(), eventId, delegateId),
      planStatusFor(prisma(), eventId, delegateId),
      // The plans themselves, so a follow-up wave shows them beside its questions and the
      // delegate never retypes them (E12-2). Loaded once per request.
      followUpPlans(eventId, delegateId),
      planSetupFor(eventId),
    ]);
    const hasPreAnswer = Boolean(references[0]?.answer);
    const latest = plans.at(-1);
    const planSummary =
      latest && !planSetup.hidden
        ? {
            id: latest.id,
            status: latest.status,
            commitment: planSetup.commitment,
            plans: plans.map((p) => ({
              id: p.id,
              sequence: p.sequence,
              title: planTitleOf(p),
              status: p.status,
            })),
            actions: plans.flatMap((p) =>
              p.actions.map((a) => ({
                id: a.id,
                planId: p.id,
                planTitle: planTitleOf(p),
                order: a.order,
                title: a.title,
                action: a.action,
                isPriority: a.isPriority,
                progressStatus: a.progressStatus,
                targetDate: a.targetOn ? a.targetOn.toISOString().slice(0, 10) : null,
                followUps: a.progress.map((pr) => ({
                  wave: pr.followUpWave!,
                  waveLabel: pr.waveLabel,
                  status: pr.status,
                  note: pr.note ?? '',
                  occurredOn: pr.occurredOn ? pr.occurredOn.toISOString().slice(0, 10) : null,
                  recordedAt: pr.recordedAt.toISOString(),
                })),
              })),
            ),
          }
        : null;
    // Every question key this delegate's stages may refer to, answered once per request: which
    // questions they are asked, and which earlier answers are shown back, both depend on it.
    const referenced = await prisma().assessmentQuestion.findMany({
      where: { eventId, retiredAt: null, referenceQuestionKey: { not: null } },
      select: { referenceQuestionKey: true },
      distinct: ['referenceQuestionKey'],
    });
    const referenceAnswers = new Map<string, { prompt: string; answer: string | null }>();
    for (const { referenceQuestionKey: key } of referenced) {
      if (!key) continue;
      referenceAnswers.set(key, await answerToQuestionKey(eventId, delegateId, key));
    }
    return {
      references,
      planStatus,
      planSummary,
      referenceAnswers,
      hasPreAnswer,
    };
  }

  /** One delegate's answer to a question identified by key, whichever version they answered. */
  async function answerToQuestionKey(
    eventId: string,
    delegateId: string,
    questionKey: string,
  ): Promise<{ prompt: string; answer: string | null }> {
    const question = await prisma().assessmentQuestion.findFirst({
      where: { questionKey, eventId },
      orderBy: { version: 'desc' },
      select: { prompt: true },
    });
    const answer = await prisma().assessmentAnswer.findFirst({
      where: {
        question: { questionKey },
        response: { delegateId, stage: { eventId }, submittedAt: { not: null } },
      },
      orderBy: { createdAt: 'desc' },
      select: { value: true },
    });
    const text = typeof answer?.value === 'string' ? answer.value.trim() : null;
    return {
      prompt: question?.prompt ?? '',
      // A declined answer is not an expectation: it must not flip the delegate into the
      // "you recorded one" branch.
      answer: text && text !== PREFER_NOT_TO_ANSWER ? text : null,
    };
  }

  // Shared with the admin stage card, so both sides report the same state (a scheduled stage
  // opens by itself at its opening time).
  const windowState = stageWindowState;

  function feedbackFor(
    question: AssessmentQuestionView,
    answer: { correct: boolean | null },
  ): KnowledgeFeedback | null {
    // Right or wrong only (2026-11-10): the correct answer itself is never sent to the delegate.
    if (!question.isKnowledge || answer.correct === null) return null;
    return { correct: answer.correct };
  }

  /** The follow-up waves this delegate has been sent an invitation to. */
  async function invitedWaveIds(delegateId: string): Promise<Set<string>> {
    const rows = await prisma().assessmentInvitation.findMany({
      where: { delegateId, kind: 'invitation', status: 'sent' },
      select: { stageConfigId: true },
    });
    return new Set(rows.map((r) => r.stageConfigId));
  }

  async function myAssessments(delegate: {
    id: string;
    eventId: string;
    attendanceFormat: 'physical' | 'virtual';
  }): Promise<MyAssessment[]> {
    const at = clock();
    const { id: delegateId, eventId } = delegate;
    const context = await contextFor(eventId, delegateId);
    // A follow-up exists for a delegate once the organisers have sent them its invitation
    // (decision 2026-11-09); until then it is not listed and cannot be answered.
    const invited = await invitedWaveIds(delegateId);
    const stages = await prisma().assessmentStageConfig.findMany({
      where: { eventId, enabled: true },
      include: {
        questions: { where: { retiredAt: null }, include: QUESTION_INCLUDE },
        sections: { include: SECTION_INCLUDE, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }] },
        responses: {
          where: { delegateId },
          include: { answers: true, sections: { select: { sectionKey: true } } },
        },
      },
    });
    return stages
      .filter((s) => s.stage !== 'follow_up' || invited.has(s.id))
      .map((s) => ({ s, state: windowState(s, at) }))
      .filter((x) => x.state !== 'hidden')
      .sort((a, b) => stageOrder[a.s.stage] - stageOrder[b.s.stage] || a.s.wave - b.s.wave)
      .map(({ s, state }) => {
        const response = s.responses[0] ?? null;
        // Sections for other formats, and questions for the other branch, are left out.
        const sections = s.sections.filter((x) => audienceAllows(x, delegate.attendanceFormat));
        const views = sortQuestions(s.questions)
          .filter(
            (q) =>
              audienceAllows(q.section, delegate.attendanceFormat) &&
              questionIsVisible(
                q,
                Boolean(
                  q.referenceQuestionKey &&
                  context.referenceAnswers.get(q.referenceQuestionKey)?.answer,
                ),
              ),
          )
          .map(questionViewOf);
        // A knowledge section asks its questions in a random order, the same one for this
        // delegate every time (2026-11-10); the other sections keep the organisers' order.
        const knowledgeSections = new Set(
          sections.filter((x) => x.marking === 'knowledge').map((x) => x.id),
        );
        const ordered = views.flatMap((q, index) => {
          if (!q.sectionId || !knowledgeSections.has(q.sectionId)) return [q];
          // The first question of each knowledge section stands for the whole section.
          if (views.findIndex((x) => x.sectionId === q.sectionId) !== index) return [];
          return stableShuffle(
            views.filter((x) => x.sectionId === q.sectionId),
            `${delegateId}:${q.sectionId}`,
          );
        });
        views.length = 0;
        views.push(...ordered);
        const byId = new Map(views.map((q) => [q.id, q]));
        const answers: Record<string, unknown> = {};
        const feedback: Record<string, KnowledgeFeedback> = {};
        for (const a of response?.answers ?? []) {
          answers[a.questionId] = a.value;
          const question = byId.get(a.questionId);
          const fb = question ? feedbackFor(question, a) : null;
          if (fb) feedback[a.questionId] = fb;
        }
        return {
          stage: s.stage,
          wave: s.wave,
          waveLabel: waveLabel(s.stage, s.wave, s.dueAfterDays),
          status: state as 'upcoming' | 'open' | 'closed',
          opensAt: s.opensAt ? s.opensAt.toISOString() : null,
          closesAt: s.closesAt ? s.closesAt.toISOString() : null,
          confirmation: parseConfirmation(s.confirmation),
          title: s.title,
          description: s.description,
          sections: state === 'upcoming' ? [] : sections.map(sectionViewOf),
          questions: state === 'upcoming' ? [] : views.map(delegateViewOf),
          response: response
            ? {
                submittedAt: response.submittedAt ? response.submittedAt.toISOString() : null,
                updatedAt: response.updatedAt.toISOString(),
                answers,
                submittedSections: response.sections.map((x) => x.sectionKey),
                // The mark of each submitted marked section (2026-11-07), from the stored scores.
                sectionMarks: Object.fromEntries(
                  sections.flatMap((sec) => {
                    if (!response.sections.some((x) => x.sectionKey === sec.id)) return [];
                    const mark = sectionMarkOf(
                      sec.marking,
                      views.filter((q) => q.sectionId === sec.id),
                      (questionId) =>
                        response.answers.find((a) => a.questionId === questionId)?.score,
                    );
                    return mark ? [[sec.id, mark]] : [];
                  }),
                ),
              }
            : null,
          feedback,
          canAnswer: state === 'open' && !response?.submittedAt,
          context: {
            references: context.references,
            planStatus: context.planStatus,
            // Only a follow-up shows the plan back; the earlier stages have nothing to show yet.
            plan: s.stage === 'follow_up' ? context.planSummary : null,
            // The earlier answers this stage's questions show back, by question key.
            referenceAnswers: Object.fromEntries(
              views
                .filter((q) => q.showReferenceAnswer && q.referenceQuestionKey)
                .map((q) => [
                  q.referenceQuestionKey!,
                  context.referenceAnswers.get(q.referenceQuestionKey!) ?? {
                    prompt: '',
                    answer: null,
                  },
                ]),
            ),
          },
        };
      });
  }

  router.get('/me/events/:eventId/assessments', middleware.requireAuth, async (req, res) => {
    const delegate = await myRegistration(res, String(req.params.eventId));
    res.json({ assessments: await myAssessments(delegate) });
  });

  /**
   * Planned actions of the delegate's latest plan with no status yet in a follow-up wave: the
   * wave cannot be submitted while any remain (2026-11-08). Zero when the delegate has no plan.
   */
  async function planProgressMissing(
    eventId: string,
    delegateId: string,
    wave: number,
  ): Promise<number> {
    if ((await planSetupFor(eventId)).hidden) return 0;
    const plans = await followUpPlans(eventId, delegateId);
    return plans
      .flatMap((p) => p.actions)
      .filter((a) => !a.progress.some((pr) => pr.followUpWave === wave)).length;
  }

  /**
   * Where each action of the Transfer Plan stands, told in a follow-up wave (2026-11-08):
   * progress is measured in the 30, 60, 90-day and longer-term follow-ups, not on the plan page.
   * One record per action per wave, with the explanation the status asks for and the date of
   * the application or completion; the delegate may change it until the wave is submitted. The
   * action's current status follows, and earlier records stay as the history.
   */
  router.put(
    '/me/events/:eventId/assessments/follow_up/plan-progress',
    middleware.requireAuth,
    validated(followUpProgressSchema),
    async (req, res) => {
      const delegate = await myRegistration(res, String(req.params.eventId));
      const wave = waveOf(req);
      const input = req.body as z.infer<typeof followUpProgressSchema>;
      const config = await prisma().assessmentStageConfig.findUnique({
        where: { eventId_stage_wave: { eventId: delegate.eventId, stage: 'follow_up', wave } },
        select: {
          id: true,
          enabled: true,
          status: true,
          opensAt: true,
          closesAt: true,
          dueAfterDays: true,
          responses: { where: { delegateId: delegate.id }, select: { submittedAt: true } },
        },
      });
      if (!config || !config.enabled || windowState(config, clock()) !== 'open') {
        throw new HttpError(409, 'assessment_not_open', 'This follow-up is not open right now.');
      }
      if (!(await invitedWaveIds(delegate.id)).has(config.id)) {
        throw new HttpError(409, 'not_invited', 'This follow-up has not been sent to you yet.');
      }
      if (config.responses[0]?.submittedAt) {
        throw new HttpError(
          409,
          'already_submitted',
          'You have already submitted this follow-up; its statuses are kept as they were.',
        );
      }
      // Every open plan of the delegate, and every written action of each (2026-11-09).
      const plans = await followUpPlans(delegate.eventId, delegate.id);
      if (plans.length === 0) {
        throw new HttpError(404, 'not_found', 'You have no Transfer Plan for this event.');
      }
      const known = new Map(
        plans.flatMap((p) => p.actions.map((a) => [a.id, { ...a, planId: p.id }] as const)),
      );
      for (const item of input.actions) {
        if (!known.has(item.actionId)) {
          throw new HttpError(
            422,
            'validation_failed',
            'actions: an id does not belong to your plans.',
          );
        }
      }
      const covered = new Set(input.actions.map((a) => a.actionId));
      if ([...known.keys()].some((id) => !covered.has(id))) {
        throw new HttpError(
          422,
          'validation_failed',
          'actions: every action of your plans needs a status in this follow-up.',
        );
      }
      const label = waveLabel('follow_up', wave, config.dueAfterDays);
      const at = clock();
      const principal = principalOf(res);
      await prisma().$transaction(async (tx) => {
        for (const item of input.actions) {
          const data = {
            status: item.status,
            note: item.note || null,
            occurredOn: item.occurredOn ? new Date(`${item.occurredOn}T00:00:00.000Z`) : null,
            waveLabel: label,
            recordedAt: at,
            recordedByUserId: principal.userId,
          };
          await tx.transferPlanProgress.upsert({
            where: { actionId_followUpWave: { actionId: item.actionId, followUpWave: wave } },
            update: data,
            create: { ...data, actionId: item.actionId, followUpWave: wave },
          });
          await tx.transferPlanAction.update({
            where: { id: item.actionId },
            data: { progressStatus: item.status },
          });
        }
        for (const plan of plans) {
          await tx.transferPlan.update({
            where: { id: plan.id },
            data: { version: plan.version + 1, updatedByUserId: principal.userId },
          });
        }
        await audit(tx, {
          action: 'transfer_plan.follow_up_progress_recorded',
          entityType: 'transfer_plan',
          entityId: plans[plans.length - 1]!.id,
          eventId: delegate.eventId,
          actorUserId: principal.userId,
          newValue: {
            wave,
            plans: plans.map((p) => p.id),
            actions: input.actions.length,
            statuses: Object.fromEntries(
              input.actions.map((a) => [
                a.actionId,
                { from: known.get(a.actionId)!.progressStatus, to: a.status },
              ]),
            ),
          },
          ...clientOf(res),
        });
      });
      res.json({ assessments: await myAssessments(delegate) });
    },
  );

  router.put(
    '/me/events/:eventId/assessments/:stage',
    middleware.requireAuth,
    validated(responseSaveSchema),
    async (req, res) => {
      const delegate = await myRegistration(res, String(req.params.eventId));
      const stage = stageOf(String(req.params.stage));
      const { answers, submit, submitSection } = req.body as z.infer<typeof responseSaveSchema>;
      const config = await prisma().assessmentStageConfig.findUnique({
        where: { eventId_stage_wave: { eventId: delegate.eventId, stage, wave: waveOf(req) } },
        include: {
          questions: { where: { retiredAt: null }, include: QUESTION_INCLUDE },
          responses: {
            where: { delegateId: delegate.id },
            select: {
              id: true,
              submittedAt: true,
              answers: { select: { questionId: true, value: true, correct: true } },
              sections: { select: { sectionKey: true } },
            },
          },
        },
      });
      if (!config || !config.enabled || windowState(config, clock()) !== 'open') {
        throw new HttpError(409, 'assessment_not_open', 'This assessment is not open right now.');
      }
      if (config.stage === 'follow_up' && !(await invitedWaveIds(delegate.id)).has(config.id)) {
        throw new HttpError(409, 'not_invited', 'This follow-up has not been sent to you yet.');
      }
      const existing = config.responses[0] ?? null;
      if (existing?.submittedAt) {
        throw new HttpError(
          409,
          'already_submitted',
          'You have already submitted this assessment.',
        );
      }
      const context = await contextFor(delegate.eventId, delegate.id);
      const eligibleQuestions = config.questions.filter(
        (q) =>
          audienceAllows(q.section, delegate.attendanceFormat) &&
          questionIsVisible(
            q,
            Boolean(
              q.referenceQuestionKey &&
              context.referenceAnswers.get(q.referenceQuestionKey)?.answer,
            ),
          ),
      );
      const answerValues = new Map<string, unknown>(
        (existing?.answers ?? []).map((answer) => [answer.questionId, answer.value]),
      );
      for (const [questionId, value] of Object.entries(answers))
        answerValues.set(questionId, value);
      // A conditional question is asked only while its controlling answer matches (decision
      // 2026-11-19): the rest are neither required nor kept, so an answer given before the
      // controlling answer changed is dropped with the rest of the hidden branch.
      const eligibleIds = askedQuestionIds(eligibleQuestions, (id) => answerValues.get(id));
      const allById = new Map(
        eligibleQuestions.map((question) => [question.id, questionViewOf(question)]),
      );
      const byId = new Map(
        eligibleQuestions
          .filter((question) => eligibleIds.has(question.id))
          .map((question) => [question.id, questionViewOf(question)]),
      );
      // Sections are submitted one at a time (keyed by section id, or "general" for questions
      // outside any section); the response is submitted once every section with questions is.
      const sectionKeys = new Set<string>();
      for (const q of byId.values()) sectionKeys.add(sectionKeyOf(q.sectionId));
      if (submitSection !== undefined && !sectionKeys.has(submitSection)) {
        throw new HttpError(
          422,
          'validation_failed',
          'submitSection: not a section of this assessment.',
        );
      }
      const locked = new Set((existing?.sections ?? []).map((x) => x.sectionKey));
      if (submitSection !== undefined && locked.has(submitSection)) {
        throw new HttpError(409, 'already_submitted', 'You have already submitted this section.');
      }
      const stored = new Map((existing?.answers ?? []).map((a) => [a.questionId, a]));
      const problems: Record<string, string> = {};
      const kept: Array<{
        questionId: string;
        value: Prisma.InputJsonValue;
        correct: boolean | null;
        score: number | null;
      }> = [];
      // Answers of a submitted section, and knowledge answers (their result was shown at once),
      // are kept as stored; an attempt to change them is refused.
      for (const [questionId, previous] of stored) {
        const question = byId.get(questionId);
        if (!question) continue;
        const sectionLocked = locked.has(sectionKeyOf(question.sectionId));
        const knowledgeLocked = question.isKnowledge && previous.correct !== null;
        if (!sectionLocked && !knowledgeLocked) continue;
        const incoming = answers[questionId];
        // Compared by meaning (2026-11-24): the stored JSON has its keys in another order.
        if (!isBlankAnswer(incoming) && !sameAnswer(incoming, previous.value)) {
          problems[questionId] = sectionLocked
            ? 'This section is already submitted; its answers cannot be changed.'
            : 'You have already answered this question; it cannot be changed.';
        }
        const scored = answerScore(question, previous.value);
        kept.push({ questionId, value: previous.value as Prisma.InputJsonValue, ...scored });
      }
      for (const [questionId, value] of Object.entries(answers)) {
        if (kept.some((k) => k.questionId === questionId) || problems[questionId]) continue;
        const question = byId.get(questionId);
        if (!question) {
          if (allById.has(questionId)) continue;
          problems[questionId] = 'This question is no longer part of the assessment.';
          continue;
        }
        if (isBlankAnswer(value)) continue;
        const issue = answerIssue(question, value);
        if (issue) problems[questionId] = issue;
        else
          kept.push({
            questionId,
            value: value as Prisma.InputJsonValue,
            ...answerScore(question, value),
          });
      }
      const submitting = submit
        ? [...sectionKeys]
        : submitSection !== undefined
          ? [submitSection]
          : [];
      // A delegate who declines a question is not then pressed on what follows from it: the
      // questions after it in the same section, on the same reference and the same branch, stop
      // being required (requirement 10.5, "may also select I prefer not to answer and continue").
      const declined = [...byId.values()].filter(
        (q) =>
          q.allowDecline && kept.find((k) => k.questionId === q.id)?.value === PREFER_NOT_TO_ANSWER,
      );
      const followsADecline = (q: typeof byId extends Map<string, infer V> ? V : never) =>
        declined.some(
          (d) =>
            d.id !== q.id &&
            d.sectionId === q.sectionId &&
            d.referenceQuestionKey === q.referenceQuestionKey &&
            d.visibleWhen === q.visibleWhen &&
            d.order < q.order,
        );
      for (const question of byId.values()) {
        if (followsADecline(question)) continue;
        if (
          question.required &&
          submitting.includes(sectionKeyOf(question.sectionId)) &&
          !kept.some((k) => k.questionId === question.id) &&
          !problems[question.id]
        ) {
          problems[question.id] = 'This question needs an answer before you submit.';
        }
      }
      if (Object.keys(problems).length) {
        res.status(422).json({
          error: {
            code: 'answers_invalid',
            message: 'Some answers need attention.',
            requestId: String(res.getHeader('x-request-id') ?? ''),
          },
          problems,
        });
        return;
      }
      // A follow-up is submitted only once the delegate has said where each action of their
      // Transfer Plan stands in this wave (2026-11-08): the follow-ups are how progress is measured.
      if (config.stage === 'follow_up' && (submit || submitSection !== undefined)) {
        const missing = await planProgressMissing(delegate.eventId, delegate.id, config.wave);
        if (missing > 0) {
          throw new HttpError(
            422,
            'plan_progress_missing',
            `Record where each action of your Transfer Plan stands before submitting this follow-up (${missing} still to record).`,
          );
        }
      }
      const at = clock();
      const newKeys = submitting.filter((k) => !locked.has(k));
      const completes =
        (submit || submitSection !== undefined) &&
        [...sectionKeys].every((k) => locked.has(k) || newKeys.includes(k));
      await prisma().$transaction(async (tx) => {
        const response = existing
          ? await tx.assessmentResponse.update({
              where: { id: existing.id },
              data: { submittedAt: completes ? at : null },
            })
          : await tx.assessmentResponse.create({
              data: {
                stageConfigId: config.id,
                delegateId: delegate.id,
                submittedAt: completes ? at : null,
              },
            });
        await tx.assessmentAnswer.deleteMany({ where: { responseId: response.id } });
        if (kept.length) {
          await tx.assessmentAnswer.createMany({
            data: kept.map((k) => ({
              responseId: response.id,
              questionId: k.questionId,
              value: k.value,
              correct: k.correct,
              score: k.score,
            })),
          });
        }
        if (newKeys.length) {
          await tx.assessmentSectionSubmission.createMany({
            data: newKeys.map((sectionKey) => ({
              responseId: response.id,
              sectionKey,
              submittedAt: at,
            })),
          });
        }
        // A follow-up's flagged answers become support requests and barriers for the organisers
        // (brief 11.7; flags of 2026-11-09), once the section holding them is submitted.
        if (config.stage === 'follow_up' && newKeys.length) {
          await raiseFollowUpSupportRequests(tx, {
            eventId: delegate.eventId,
            delegateId: delegate.id,
            responseId: response.id,
            context: waveLabel(config.stage, config.wave, config.dueAfterDays),
            submittedKeys: newKeys,
            answers: kept.map((k) => {
              const question = byId.get(k.questionId);
              return {
                questionId: k.questionId,
                sectionKey: sectionKeyOf(question?.sectionId),
                supportFlag: question?.supportFlag ?? 'none',
                value: k.value,
              };
            }),
          });
        }
        await audit(tx, {
          action: completes
            ? 'assessment.submitted'
            : submitSection !== undefined
              ? 'assessment.section_submitted'
              : 'assessment.saved',
          entityType: 'assessment_response',
          entityId: response.id,
          eventId: delegate.eventId,
          actorUserId: principalOf(res).userId,
          newValue: {
            stage,
            delegateId: delegate.id,
            answered: kept.length,
            questions: byId.size,
            ...(submitSection !== undefined ? { section: submitSection } : {}),
            sectionsSubmitted: locked.size + newKeys.length,
            sectionsTotal: sectionKeys.size,
          },
          ...clientOf(res),
        });
      });
      res.json({ assessments: await myAssessments(delegate) });
    },
  );

  return router;
}
