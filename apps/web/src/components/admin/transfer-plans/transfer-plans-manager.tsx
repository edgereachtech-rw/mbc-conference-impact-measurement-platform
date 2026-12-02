'use client';

import {
  actionProgressLabels,
  actionProgressStatuses,
  appliedStatuses,
  evidenceSupportLabels,
  evidenceSupports,
  measureStatusLabels,
  measureSummaries,
  measureSummaryLabels,
  planActionFieldLabels,
  planOutcomeLabels,
  planTitleOf,
  reminderFrequencyLabels,
  dateIn,
  startDatePassed,
  transferPlanStatusLabels,
  type ActionProgressStatus,
  type EventDetail,
  type PlanActionView,
  type TransferPlanAdminDetail,
  type TransferPlanListItem,
  type TransferPlanView,
  eventNounOf,
  type EventType,
} from '@mbc/shared';
import { DownloadIcon, EyeIcon, Loader2Icon } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';

import { EvidenceLine, MeasureLine, measureNameFor } from '@/components/account/measures-evidence';
import { Dialog } from '@/components/console/dialog';
import {
  consoleButton,
  Panel,
  StatePanel,
  StatTile,
  StatusPill,
  TableScroll,
} from '@/components/console/page';
import { NativeSelect } from '@/components/imports/native-select';
import { useDownloadBatch, withBatch } from '@/components/admin/download-batch';
import { apiFetch, apiUrl } from '@/lib/api';
import { formatDateShort, formatInstant } from '@/lib/events';
import { describeError } from '@/lib/imports';
import { downloadWorkbook, workbookProblem } from '@/lib/workbook';

interface TransferPlansManagerProps {
  event: EventDetail;
  /** The plans with their figures, or the sessions and reference questions (2026-12-02). */
  section: 'plans' | 'settings';
}

interface ListResponse {
  plans: TransferPlanListItem[];
  sessions: Array<{
    id: string;
    date: string;
    title: string;
    startTime: string;
    endTime: string;
    order: number;
    isFinal: boolean;
  }>;
}
interface ReferencesResponse {
  /** Question keys in the order they are shown; the first is the evaluation's expectation. */
  references: string[];
  questions: Array<{ questionKey: string; prompt: string; type: string }>;
}

/**
 * Transfer plans for the organisers (backlog E9-9, E9-12, E12-12): counts, the Transfer
 * Planning sessions and which one opens submission, which pre-event answers come back as
 * references, and every delegate's plan with its progress; one plan in full, current or as
 * submitted, with its history. Admins only; the API audits every plan viewed.
 */
export function TransferPlansManager({ event, section }: TransferPlansManagerProps) {
  const [list, setList] = useState<ListResponse | null>(null);
  const [refs, setRefs] = useState<ReferencesResponse | null>(null);
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [status, setStatus] = useState<'all' | 'draft' | 'submitted' | 'completed'>('all');
  const [search, setSearch] = useState('');
  const [progressFilter, setProgressFilter] = useState<'all' | ActionProgressStatus>('all');
  /** Only plans with an action whose start date passed while not started (2026-12-02). */
  const [lateOnly, setLateOnly] = useState(false);
  /** The plan being read: a delegate may have several (2026-11-06). */
  const [viewing, setViewing] = useState<{ delegateId: string; planId: string } | null>(null);
  const [exportProblem, setExportProblem] = useState<string | null>(null);
  const readOnly = event.status === 'archived';
  const refresh = useCallback(() => setVersion((n) => n + 1), []);
  const id = useId();
  /** The checklist-and-commitment form (2026-11-20): the training named and ticks, exported by name. */
  const commitmentMode = event.transferPlanMode === 'commitment';
  /** The batch the list and its downloads cover (2026-11-22); '' for everyone. */
  const batch = useDownloadBatch();

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      apiFetch<ListResponse>(withBatch(`/events/${event.id}/transfer-plans`, batch)),
      apiFetch<ReferencesResponse>(`/events/${event.id}/reference-questions`),
    ]).then(
      ([l, r]) => {
        if (cancelled) return;
        setList(l);
        setRefs(r);
        setError(null);
      },
      (e: unknown) => {
        if (!cancelled) setError(describeError(e, 'The transfer plans could not be loaded.'));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [event.id, version, batch]);

  if (error) {
    return (
      <StatePanel
        kind="error"
        title="Transfer plans unavailable"
        description={error.message}
        requestId={error.requestId}
        action={
          <button
            type="button"
            onClick={refresh}
            className={consoleButton({ variant: 'secondary' })}
          >
            Try again
          </button>
        }
      />
    );
  }
  if (!list || !refs) return <StatePanel kind="loading" title="Loading transfer plans…" />;

  const submitted = list.plans.filter((p) => p.status !== 'draft').length;
  const completed = list.plans.filter((p) => p.status === 'completed').length;
  const applied = list.plans.reduce(
    (n, p) => n + appliedStatuses.reduce((m, s) => m + (p.progress[s] ?? 0), 0),
    0,
  );
  const actions = list.plans.reduce((n, p) => n + p.actions, 0);
  const late = list.plans.reduce((n, p) => n + (p.startPassed ?? 0), 0);
  const lateDelegates = new Set(
    list.plans.filter((p) => (p.startPassed ?? 0) > 0).map((p) => p.delegate.id),
  ).size;
  const needle = search.trim().toLowerCase();
  const rows = list.plans.filter((p) => {
    if (status !== 'all' && p.status !== status) return false;
    if (progressFilter !== 'all' && !(p.progress[progressFilter] > 0)) return false;
    if (lateOnly && !(p.startPassed ?? 0)) return false;
    if (!needle) return true;
    return [
      p.delegate.name,
      p.delegate.email,
      p.delegate.organisation ?? '',
      p.priorityAction ?? '',
    ]
      .join(' ')
      .toLowerCase()
      .includes(needle);
  });

  async function exportWorkbook() {
    const header = [
      'Delegate',
      'Email',
      'Organisation',
      'Format',
      'Status',
      'Submitted at',
      'Actions',
      'First priority',
      ...actionProgressStatuses.map((s) => actionProgressLabels[s]),
      ...measureSummaries.map((s) => `Actions: ${measureSummaryLabels[s].toLowerCase()}`),
      ...evidenceSupports.map((s) => `Evidence ${evidenceSupportLabels[s].toLowerCase()}`),
      'Actions with a reminder',
      'Start dates passed',
      'Updated at',
    ];
    // Counts stay numbers so the spreadsheet can total and chart them without retyping.
    const sheetRows = rows.map((p) => [
      p.delegate.name,
      p.delegate.email,
      p.delegate.organisation,
      p.delegate.attendanceFormat,
      p.status,
      p.submittedAt,
      p.actions,
      p.priorityAction,
      ...actionProgressStatuses.map((s) => p.progress[s] ?? 0),
      ...measureSummaries.map((s) => p.measures?.[s] ?? 0),
      ...evidenceSupports.map((s) => p.evidence?.[s] ?? 0),
      p.remindersOn,
      p.startPassed ?? 0,
      p.updatedAt,
    ]);
    setExportProblem(null);
    try {
      await downloadWorkbook({
        filename: `${event.slug}-transfer-plans`,
        title: `${event.name}: transfer plans`,
        sheets: [{ name: 'Transfer plans', header, rows: sheetRows }],
      });
    } catch (err) {
      setExportProblem(workbookProblem(err));
    }
  }

  if (section === 'settings') {
    return (
      <div className="space-y-6">
        <Panel>
          <h3 className="font-semibold text-corp-ink">Transfer Planning sessions</h3>
          {list.sessions.length === 0 ? (
            <p className="mt-1 text-sm text-corp-muted">
              No session of type Transfer Planning is scheduled, so delegates can submit at any
              time. Add the sessions under Sessions and schedule and mark the final one there.
            </p>
          ) : (
            <ul className="mt-2 space-y-1 text-sm text-corp-text">
              {list.sessions.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center gap-2">
                  <span>
                    {formatDateShort(s.date)}, {s.startTime}–{s.endTime}: {s.title}
                  </span>
                  {s.isFinal ? (
                    <StatusPill tone="positive">Submission opens here</StatusPill>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <ReferencesPanel
          eventId={event.id}
          refs={refs}
          readOnly={readOnly}
          onSaved={(references) => {
            setRefs({ ...refs, references });
            setNotice('Reference questions saved.');
          }}
        />
        {notice ? (
          <p role="status" className="text-sm font-semibold text-corp-green-text">
            {notice}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label="Plans started"
          value={list.plans.length}
          hint={`by ${new Set(list.plans.map((p) => p.delegate.id)).size} delegates; one may keep several`}
        />
        <StatTile
          label="Plans submitted"
          value={submitted}
          tone={submitted > 0 ? 'positive' : 'neutral'}
          hint={`${completed} of them completed, with a result and evidence on every action`}
        />
        <StatTile
          label="Actions applied"
          value={applied}
          hint={`of ${actions} planned actions, in their latest status`}
        />
        <StatTile
          label="Start date passed"
          value={late}
          tone={late > 0 ? 'attention' : 'neutral'}
          hint={`Actions still not started after their start date, by ${lateDelegates} delegate${lateDelegates === 1 ? '' : 's'}`}
        />
      </div>

      <Panel flush>
        <div className="flex flex-col gap-3 border-b border-corp-line p-4 md:flex-row md:items-end">
          <div className="min-w-0 flex-1 space-y-1">
            <label htmlFor={`${id}-search`} className="text-sm font-semibold text-corp-ink">
              Search
            </label>
            <input
              id={`${id}-search`}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Name, email, organisation or action"
              className="h-11 w-full rounded-none border border-corp-line bg-white px-3 text-base md:text-sm"
            />
          </div>
          <div className="space-y-1 md:w-40">
            <label htmlFor={`${id}-status`} className="text-sm font-semibold text-corp-ink">
              Status
            </label>
            <NativeSelect
              id={`${id}-status`}
              value={status}
              onChange={(e) => setStatus(e.target.value as typeof status)}
              className="rounded-none border-corp-line"
            >
              <option value="all">All</option>
              <option value="draft">Draft</option>
              <option value="submitted">Submitted</option>
              <option value="completed">Completed</option>
            </NativeSelect>
          </div>
          <div className="space-y-1 md:w-52">
            <label htmlFor={`${id}-progress`} className="text-sm font-semibold text-corp-ink">
              With an action
            </label>
            <NativeSelect
              id={`${id}-progress`}
              value={progressFilter}
              onChange={(e) => setProgressFilter(e.target.value as typeof progressFilter)}
              className="rounded-none border-corp-line"
            >
              <option value="all">In any status</option>
              {actionProgressStatuses.map((s) => (
                <option key={s} value={s}>
                  {actionProgressLabels[s]}
                </option>
              ))}
            </NativeSelect>
          </div>
          <label className="flex min-h-tap items-center gap-2 text-sm text-corp-ink md:self-end">
            <input
              type="checkbox"
              checked={lateOnly}
              onChange={(e) => setLateOnly(e.target.checked)}
              className="size-5 accent-corp-green"
            />
            Start date passed
          </label>
          <button
            type="button"
            onClick={() => void exportWorkbook()}
            disabled={rows.length === 0}
            className={consoleButton({ variant: 'ghost' })}
          >
            <DownloadIcon aria-hidden="true" /> Export to Excel
          </button>
          {/* Every submitted plan as a designed document, delegate by delegate (2026-11-21). */}
          {(['pdf', 'docx'] as const).map((format) => (
            <a
              key={format}
              href={apiUrl(
                withBatch(`/events/${event.id}/transfer-plans/submissions.${format}`, batch),
              )}
              download
              className={consoleButton({ variant: 'ghost' })}
            >
              <DownloadIcon aria-hidden="true" /> Submitted plans (
              {format === 'pdf' ? 'PDF' : 'Word'})
            </a>
          ))}
          {commitmentMode ? (
            <a
              href={apiUrl(withBatch(`/events/${event.id}/transfer-plans/commitments.csv`, batch))}
              download
              className={consoleButton({ variant: 'ghost' })}
            >
              <DownloadIcon aria-hidden="true" /> Download commitments by name (CSV)
            </a>
          ) : null}
        </div>
        {exportProblem ? (
          <p role="alert" className="px-4 pb-3 text-sm font-semibold text-brand-danger">
            {exportProblem}
          </p>
        ) : null}
        {rows.length === 0 ? (
          <p className="p-4 text-sm text-corp-muted">
            {list.plans.length === 0
              ? 'No delegate has opened a plan yet.'
              : 'No plan matches these filters.'}
          </p>
        ) : (
          <TableScroll>
            <table className="w-full text-sm">
              <thead className="bg-corp-surface text-left text-xs font-semibold tracking-[0.08em] text-corp-muted uppercase">
                <tr>
                  <th className="px-4 py-2">Delegate</th>
                  <th className="px-4 py-2">Status</th>
                  {commitmentMode ? <th className="px-4 py-2">Training</th> : null}
                  <th className="px-4 py-2">{commitmentMode ? 'Commitment' : 'First priority'}</th>
                  <th className="px-4 py-2">Progress</th>
                  <th className="px-4 py-2">Start date passed</th>
                  <th className="px-4 py-2">
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-corp-line">
                {rows.map((p) => (
                  <tr key={p.planId}>
                    <td className="px-4 py-2">
                      <p className="font-semibold text-corp-ink">{p.delegate.name}</p>
                      <p className="text-xs text-corp-muted">
                        {p.delegate.organisation ?? p.delegate.email}
                      </p>
                      <p className="text-xs text-corp-text">{planTitleOf(p)}</p>
                    </td>
                    <td className="px-4 py-2">
                      <StatusPill tone={p.status === 'draft' ? 'neutral' : 'positive'}>
                        {transferPlanStatusLabels[p.status]}
                      </StatusPill>
                      {p.status === 'completed' ? (
                        <p className="mt-1 text-xs font-semibold text-corp-ink">
                          {planOutcomeLabels[p.outcome]}
                        </p>
                      ) : null}
                      {p.status === 'completed' && p.completedAt ? (
                        <p className="mt-1 text-xs text-corp-muted">
                          {formatInstant(p.completedAt, event.timezone)}
                        </p>
                      ) : p.submittedAt ? (
                        <p className="mt-1 text-xs text-corp-muted">
                          {formatInstant(p.submittedAt, event.timezone)}
                        </p>
                      ) : null}
                      <p className="mt-1 text-xs text-corp-muted">
                        Updated {formatInstant(p.updatedAt, event.timezone)}
                      </p>
                    </td>
                    {commitmentMode ? (
                      <td className="max-w-xs px-4 py-2 text-corp-text">
                        <p className="line-clamp-2">{p.trainingName || '—'}</p>
                        <p className="text-xs text-corp-muted">
                          {p.ticked?.length ?? 0} action{p.ticked?.length === 1 ? '' : 's'} ticked
                        </p>
                      </td>
                    ) : null}
                    <td className="max-w-xs px-4 py-2 text-corp-text">
                      <p className="line-clamp-2">{p.priorityAction ?? '—'}</p>
                      <p className="text-xs text-corp-muted">
                        {p.actions} action{p.actions === 1 ? '' : 's'}
                      </p>
                    </td>
                    <td className="px-4 py-2 text-xs text-corp-text">
                      {actionProgressStatuses
                        .filter((s) => p.progress[s] > 0)
                        .map((s) => `${p.progress[s]} ${actionProgressLabels[s].toLowerCase()}`)
                        .join(' · ') || '—'}
                    </td>
                    <td className="px-4 py-2">
                      {p.startPassed ? (
                        <StatusPill tone="attention">
                          {p.startPassed} action{p.startPassed === 1 ? '' : 's'}
                        </StatusPill>
                      ) : (
                        <span className="text-corp-muted">—</span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => setViewing({ delegateId: p.delegate.id, planId: p.planId })}
                        className={consoleButton({ variant: 'ghost', size: 'sm' })}
                      >
                        <EyeIcon aria-hidden="true" /> View
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </Panel>

      {viewing ? (
        <PlanDialog
          eventId={event.id}
          delegateId={viewing.delegateId}
          planId={viewing.planId}
          timezone={event.timezone}
          eventType={event.eventType}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </div>
  );
}

function ReferencesPanel({
  eventId,
  refs,
  readOnly,
  onSaved,
}: {
  eventId: string;
  refs: ReferencesResponse;
  readOnly: boolean;
  onSaved: (references: string[]) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string[]>(refs.references);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const changed = draft.join(',') !== refs.references.join(',');
  const toggle = (questionKey: string, on: boolean) =>
    setDraft((d) => {
      const without = d.filter((k) => k !== questionKey);
      if (!on) return without;
      // Kept in question order so the list reads like the pre-conference form.
      const order = new Map(refs.questions.map((q, i) => [q.questionKey, i]));
      return [...without, questionKey].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    });

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      const result = await apiFetch<{ references: string[] }>(
        `/events/${eventId}/reference-questions`,
        { method: 'PUT', body: JSON.stringify({ questionKeys: draft }) },
      );
      onSaved(result.references);
    } catch (e) {
      setProblem(describeError(e, 'The reference questions could not be saved.').message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel>
      <h3 className="font-semibold text-corp-ink">Pre-event answers shown beside the plan</h3>
      <p className="mt-1 text-sm text-corp-muted">
        Tick the pre-conference questions whose answers delegates should see again while planning.
        The first ticked question is the expectation the end-of-conference evaluation asks about
        (“what you hoped to gain”).
      </p>
      {problem ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-brand-danger">
          {problem}
        </p>
      ) : null}
      {refs.questions.length === 0 ? (
        <p className="mt-3 text-sm text-corp-muted">
          The pre-conference assessment has no questions yet.
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-corp-line" aria-labelledby={`${id}-refs`}>
          <span id={`${id}-refs`} className="sr-only">
            Pre-conference questions
          </span>
          {refs.questions.map((q) => {
            const index = draft.indexOf(q.questionKey);
            return (
              <li key={q.questionKey}>
                <label className="flex min-h-tap items-center gap-3 py-2 text-sm text-corp-ink">
                  <input
                    type="checkbox"
                    checked={index >= 0}
                    disabled={busy || readOnly}
                    onChange={(e) => toggle(q.questionKey, e.target.checked)}
                    className="size-5 shrink-0 accent-corp-green"
                  />
                  <span className="min-w-0 flex-1">{q.prompt}</span>
                  {index === 0 ? (
                    <StatusPill tone="positive">Expectation</StatusPill>
                  ) : index > 0 ? (
                    <StatusPill tone="neutral">{index + 1}</StatusPill>
                  ) : null}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {!readOnly ? (
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            disabled={busy || !changed}
            onClick={() => void save()}
            className={consoleButton({ variant: 'accent', size: 'sm' })}
          >
            {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            Save references
          </button>
        </div>
      ) : null}
    </Panel>
  );
}

function PlanDialog({
  eventId,
  delegateId,
  planId,
  timezone,
  onClose,
  eventType,
}: {
  eventId: string;
  delegateId: string;
  /** Which of the delegate's plans to read (2026-11-06). */
  planId: string;
  timezone: string;
  /** The event's kind, for "Before the training" (2026-11-19). */
  eventType?: EventType;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<TransferPlanAdminDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'current' | 'submitted'>('current');
  const today = dateIn(new Date(), timezone);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ plan: TransferPlanAdminDetail }>(
      `/events/${eventId}/transfer-plans/${delegateId}?plan=${encodeURIComponent(planId)}`,
    ).then(
      (r) => {
        if (!cancelled) setDetail(r.plan);
      },
      (e: unknown) => {
        if (!cancelled) setError(describeError(e, 'The plan could not be loaded.').message);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [eventId, delegateId, planId]);

  const plan: TransferPlanView | null =
    detail && view === 'submitted' && detail.snapshot ? detail.snapshot : (detail?.plan ?? null);

  return (
    <Dialog
      title={detail ? detail.delegate.name : 'Transfer plan'}
      description={
        detail
          ? [detail.delegate.organisation, detail.delegate.email].filter(Boolean).join(' · ')
          : undefined
      }
      onClose={onClose}
      footer={
        <button type="button" onClick={onClose} className={consoleButton({ variant: 'ghost' })}>
          Close
        </button>
      }
    >
      {error ? (
        <p role="alert" className="text-sm font-semibold text-brand-danger">
          {error}
        </p>
      ) : null}
      {!detail && !error ? <StatePanel kind="loading" title="Loading the plan…" /> : null}
      {detail && plan ? (
        <div className="space-y-5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={detail.plan.status === 'draft' ? 'neutral' : 'positive'}>
              {detail.plan.status === 'completed'
                ? `Completed ${formatInstant(detail.plan.completedAt, timezone)}`
                : detail.plan.status === 'submitted'
                  ? `Submitted ${formatInstant(detail.plan.submittedAt, timezone)}`
                  : 'Draft'}
            </StatusPill>
            {detail.plan.status === 'completed' ? (
              <StatusPill tone="positive">{planOutcomeLabels[detail.plan.outcome]}</StatusPill>
            ) : null}
            <span className="text-xs text-corp-muted">
              {planTitleOf(detail.plan)} · last changed{' '}
              {formatInstant(detail.plan.updatedAt, timezone)} · version {detail.plan.version}
            </span>
            {detail.snapshot ? (
              <div role="group" aria-label="Version" className="ml-auto flex gap-1">
                <button
                  type="button"
                  aria-pressed={view === 'current'}
                  onClick={() => setView('current')}
                  className={consoleButton({
                    variant: view === 'current' ? 'dark' : 'ghost',
                    size: 'sm',
                  })}
                >
                  Current
                </button>
                <button
                  type="button"
                  aria-pressed={view === 'submitted'}
                  onClick={() => setView('submitted')}
                  className={consoleButton({
                    variant: view === 'submitted' ? 'dark' : 'ghost',
                    size: 'sm',
                  })}
                >
                  As submitted
                </button>
              </div>
            ) : null}
          </div>

          {detail.references.length > 0 ? (
            <section aria-label="Pre-event answers" className="border-l-4 border-corp-accent pl-3">
              <p className="font-semibold text-corp-ink">Before the {eventNounOf(eventType)}</p>
              <dl className="mt-1 space-y-1">
                {detail.references.map((r) => (
                  <div key={r.questionKey}>
                    <dt className="text-xs text-corp-muted">{r.prompt}</dt>
                    <dd className="text-corp-text">{r.answer ?? 'No answer recorded.'}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ) : null}

          {plan.actions.length === 0 ? (
            <p className="text-corp-muted">No action written yet.</p>
          ) : (
            // One line per action, opened on demand (2026-12-02): every field of every action
            // at once made the plan hard to read.
            <ol className="space-y-2">
              {plan.actions.map((a, i) => (
                <li key={a.id} className="border border-corp-line">
                  <details>
                    <summary className="flex min-h-tap cursor-pointer flex-wrap items-center gap-2 p-3">
                      <span className="font-semibold text-corp-ink">
                        {i + 1}. {a.title.trim() || a.action.trim() || 'No action written'}
                      </span>
                      {a.isPriority ? (
                        <StatusPill tone="positive">First priority</StatusPill>
                      ) : null}
                      <StatusPill tone="neutral">
                        {actionProgressLabels[a.progressStatus]}
                      </StatusPill>
                      {view === 'current' &&
                      detail.plan.status !== 'completed' &&
                      startDatePassed(a, today) ? (
                        <StatusPill tone="attention">
                          Start date passed ({formatDateShort(a.startOn!)})
                        </StatusPill>
                      ) : null}
                    </summary>
                    <div className="border-t border-corp-line p-3">
                      <ActionSummary action={a} timezone={timezone} />
                    </div>
                  </details>
                </li>
              ))}
            </ol>
          )}

          <section aria-label="Reminders">
            <p className="font-semibold text-corp-ink">Reminders</p>
            <p className="text-corp-text">
              Each action carries its own reminder, shown with the action above.{' '}
              {detail.reminders.filter((r) => r.status === 'sent').length} sent.
            </p>
          </section>

          <details>
            <summary className="cursor-pointer font-semibold text-corp-green-text">
              History ({detail.history.length})
            </summary>
            <ul className="mt-2 space-y-1 text-xs text-corp-muted">
              {detail.history.map((h, i) => (
                <li key={i}>
                  {formatInstant(h.at, timezone)} · {h.action.replace('transfer_plan.', '')}
                  {h.by ? ` · ${h.by}` : ''}
                </li>
              ))}
            </ul>
          </details>
        </div>
      ) : null}
    </Dialog>
  );
}

function ActionSummary({ action, timezone }: { action: PlanActionView; timezone: string }) {
  const fields = Object.keys(planActionFieldLabels) as Array<keyof typeof planActionFieldLabels>;
  return (
    <div className="space-y-2">
      {action.title.trim() && action.action.trim() ? (
        <p className="font-semibold text-corp-ink">{action.action}</p>
      ) : null}
      {action.reminder && action.reminder.frequency !== 'none' ? (
        <p className="text-xs text-corp-muted">
          Reminder: {reminderFrequencyLabels[action.reminder.frequency]}
          {action.reminder.startOn ? ` from ${formatDateShort(action.reminder.startOn)}` : ''}
          {action.reminder.endOn ? ` until ${formatDateShort(action.reminder.endOn)}` : ''}
          {action.reminder.nextReminderAt
            ? `; next ${formatInstant(action.reminder.nextReminderAt, timezone)}`
            : ''}
          .
        </p>
      ) : null}
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
        {fields
          .filter((f) => f !== 'action' && f !== 'measureStatus' && action[f])
          .map((f) => (
            <div key={f}>
              <dt className="text-xs text-corp-muted">{planActionFieldLabels[f].label}</dt>
              <dd className="text-corp-text">
                {f === 'startOn' || f === 'targetOn' || f === 'reviewOn'
                  ? formatDateShort(String(action[f]))
                  : String(action[f])}
              </dd>
            </div>
          ))}
      </dl>
      {action.measureStatus && action.measureStatus !== 'identified' ? (
        <p className="text-xs text-corp-muted">
          Business measure: {measureStatusLabels[action.measureStatus].toLowerCase()}
        </p>
      ) : null}
      {(action.measures ?? []).length > 0 ? (
        <section aria-label="Measures" className="space-y-2">
          <p className="text-xs font-semibold text-corp-muted">Business measures</p>
          <ul className="space-y-2">
            {action.measures.map((m) => (
              <li key={m.id}>
                <MeasureLine measure={m} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {(action.evidenceRecords ?? []).length > 0 ? (
        <section aria-label="Evidence" className="space-y-2">
          <p className="text-xs font-semibold text-corp-muted">
            Evidence (self-reported unless marked supported by another source)
          </p>
          <ul className="space-y-2">
            {action.evidenceRecords.map((e) => (
              <li key={e.id}>
                <EvidenceLine record={e} measureName={measureNameFor(action, e)} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {action.progress.length > 0 ? (
        <details>
          <summary className="cursor-pointer text-xs font-semibold text-corp-green-text">
            Progress from the follow-ups ({action.progress.length})
          </summary>
          <ul className="mt-1 space-y-1 text-xs text-corp-text">
            {action.progress.map((p) => (
              <li key={p.id}>
                {p.waveLabel ? <span className="text-corp-muted">{p.waveLabel} · </span> : null}
                <span className="font-semibold">{actionProgressLabels[p.status]}</span>{' '}
                <span className="text-corp-muted">{formatInstant(p.recordedAt, timezone)}</span>
                {p.occurredOn ? ` · on ${formatDateShort(p.occurredOn)}` : ''}
                {p.note ? ` · ${p.note}` : ''}
                {p.newTargetOn ? ` · new target ${formatDateShort(p.newTargetOn)}` : ''}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
