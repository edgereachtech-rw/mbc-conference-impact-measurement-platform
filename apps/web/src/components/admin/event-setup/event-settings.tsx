'use client';

import type { EventDetail, EventProfileFields } from '@mbc/shared';
import { Loader2Icon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { ActionQrCodes } from '@/components/admin/event-setup/action-qr-codes';
import { DocumentDownloads } from '@/components/admin/document-downloads';
import { DownloadBatchPicker, DownloadBatchProvider } from '@/components/admin/download-batch';
import { AttendanceManager } from '@/components/admin/attendance/attendance-manager';
import { EventWorkspace } from '@/components/admin/event-workspace';
import { OnboardingSender } from '@/components/admin/onboarding-sender';
import { BatchesEditor } from '@/components/admin/event-setup/batches-editor';
import { EventEmails } from '@/components/admin/event-setup/event-emails';
import { FeedbackManager } from '@/components/admin/feedback/feedback-manager';
import { ReflectionsManager } from '@/components/admin/reflections/reflections-manager';
import { ReportWorkspace } from '@/components/admin/reports/report-workspace';
import { SupportManager } from '@/components/admin/support/support-manager';
import { FollowUpsSection } from '@/components/admin/transfer-plans/follow-ups-section';
import { TransferPlansManager } from '@/components/admin/transfer-plans/transfer-plans-manager';
import { consoleButton } from '@/components/console/page';
import { apiFetch } from '@/lib/api';
import { TabStrip, useTabState } from '@/components/console/tabs';
import { SignInLinkSetting } from './sign-in-link-setting';
import { TestDelegatesSetting } from './test-delegates-setting';
import { TransferPlanModeSetting } from './transfer-plan-mode-setting';
import { TransferPlanVisibilitySetting } from './transfer-plan-visibility-setting';
import { describeError } from '@/lib/imports';

import { AssessmentConfig } from './assessment-config';
import { DatePicker } from './date-picker';
import { EventProfileForm } from './event-profile-form';
import { PublishPanel } from './publish-panel';
import { SessionsEditor } from './sessions-editor';

type Tab =
  | 'profile'
  | 'dates'
  | 'sessions'
  | 'assessments'
  | 'publish'
  | 'delegates'
  | 'attendance'
  | 'reflections'
  | 'feedback'
  | 'transfer-plans'
  | 'support'
  | 'reports'
  | 'qr-codes'
  | 'emails';

const TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: 'profile', label: 'Event profile' },
  { id: 'dates', label: 'Event dates' },
  { id: 'sessions', label: 'Sessions and schedule' },
  { id: 'assessments', label: 'Assessment configuration' },
  { id: 'publish', label: 'Review and publication' },
  { id: 'delegates', label: 'Delegates' },
  { id: 'attendance', label: 'Attendance' },
  { id: 'reflections', label: 'Daily reflections' },
  { id: 'feedback', label: 'Session feedback' },
  { id: 'transfer-plans', label: 'Transfer plans' },
  { id: 'support', label: 'Support' },
  { id: 'reports', label: 'Reports' },
  { id: 'qr-codes', label: 'QR codes' },
  { id: 'emails', label: 'Emails' },
];

const TAB_IDS = TABS.map((t) => t.id);

interface EventSettingsProps {
  initialEvent: EventDetail;
}

/**
 * The event management sections (brief section 7) as tabs, plus the delegates and the messages
 * sent to them as a tab of their own. Every save goes to the admin-only API and the returned
 * event replaces the local copy; the page header is refreshed so the name and status it shows
 * stay in step.
 */
export function EventSettings({ initialEvent }: EventSettingsProps) {
  const router = useRouter();
  const [event, setEvent] = useState(initialEvent);
  // In the address bar, so a refresh or a shared link lands on the same section (2026-11-03).
  const [tab, setTab] = useTabState<Tab>(TAB_IDS, 'profile');
  const [dates, setDates] = useState(() => event.dates.map((d) => d.date));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; requestId?: string } | null>(null);
  const readOnly = event.status === 'archived';

  function saved(next: EventDetail) {
    setEvent(next);
    setDates(next.dates.map((d) => d.date));
    setFailure(null);
    router.refresh();
  }

  async function saveProfile(profile: EventProfileFields) {
    setBusy(true);
    setFailure(null);
    try {
      const result = await apiFetch<{ event: EventDetail }>(`/events/${event.id}`, {
        method: 'PATCH',
        body: JSON.stringify(profile),
      });
      saved(result.event);
    } catch (e) {
      setFailure(describeError(e, 'The profile could not be saved.'));
    } finally {
      setBusy(false);
    }
  }

  async function saveDates() {
    setBusy(true);
    setFailure(null);
    try {
      const result = await apiFetch<{ event: EventDetail }>(`/events/${event.id}/dates`, {
        method: 'PUT',
        body: JSON.stringify({ dates }),
      });
      saved(result.event);
    } catch (e) {
      setFailure(describeError(e, 'The dates could not be saved.'));
    } finally {
      setBusy(false);
    }
  }

  const locked: Record<string, number> = {};
  for (const s of event.sessions) locked[s.date] = (locked[s.date] ?? 0) + 1;
  const datesChanged = dates.join(',') !== event.dates.map((d) => d.date).join(',');

  return (
    <section aria-label="Event configuration" className="space-y-4">
      <TabStrip label="Event sections" tabs={TABS} current={tab} onChoose={setTab} />
      {readOnly ? (
        <p
          role="note"
          className="rounded-none border border-corp-line bg-corp-accent-soft px-4 py-3 text-sm text-corp-ink"
        >
          This event is archived and read-only. Restore it to draft under Review and publication to
          make changes.
        </p>
      ) : null}
      <DownloadBatchProvider eventId={event.id}>
        <div
          role="tabpanel"
          id={`panel-${tab}`}
          aria-labelledby={`tab-${tab}`}
          className="rounded-none border border-corp-line bg-white p-4 md:p-6"
        >
          {/* On an event in batches, every download of these tabs can cover one batch (2026-11-22). */}
          {(
            [
              'delegates',
              'attendance',
              'reflections',
              'feedback',
              'transfer-plans',
              'support',
            ] as const
          ).includes(tab as 'delegates') ? (
            <div className="mb-6">
              <DownloadBatchPicker />
            </div>
          ) : null}
          {tab === 'profile' ? (
            <EventProfileForm
              key={event.updatedAt}
              mode="edit"
              code={event.code}
              initial={event}
              busy={busy || readOnly}
              submitLabel="Save profile"
              error={failure}
              onSubmit={(profile) => void saveProfile(profile)}
            />
          ) : null}
          {tab === 'dates' ? (
            <div className="space-y-4">
              <DatePicker value={dates} onChange={setDates} locked={locked} disabled={readOnly} />
              {failure ? (
                <div
                  role="alert"
                  className="rounded-none border border-brand-danger/40 bg-white p-3 text-sm"
                >
                  <p className="font-semibold text-brand-danger">{failure.message}</p>
                  {failure.requestId ? (
                    <p className="mt-1 text-xs text-corp-muted">Request id {failure.requestId}</p>
                  ) : null}
                </div>
              ) : null}
              {!readOnly ? (
                <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                  <button
                    type="button"
                    disabled={busy || !datesChanged}
                    onClick={() => setDates(event.dates.map((d) => d.date))}
                    className={consoleButton({ variant: 'ghost' })}
                  >
                    Discard changes
                  </button>
                  <button
                    type="button"
                    disabled={busy || !datesChanged || dates.length === 0}
                    onClick={() => void saveDates()}
                    className={consoleButton({ variant: 'accent' })}
                  >
                    {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
                    Save dates
                  </button>
                </div>
              ) : null}
              <BatchesEditor event={event} readOnly={readOnly} onSaved={saved} />
            </div>
          ) : null}
          {tab === 'sessions' ? <SessionsEditor event={event} onSaved={saved} /> : null}
          {tab === 'assessments' ? <AssessmentConfig event={event} onSaved={saved} /> : null}
          {tab === 'publish' ? <PublishPanel event={event} onSaved={saved} /> : null}
          {tab === 'delegates' ? (
            <div className="space-y-8">
              <OnboardingSender eventId={event.id} timezone={event.timezone} />
              <TestDelegatesSetting event={event} onSaved={saved} />
              <SignInLinkSetting event={event} onSaved={saved} />
              <DocumentDownloads
                path={`/events/${event.id}/delegates/register`}
                label="Delegate list"
                tables
              />
              <EventWorkspace eventId={event.id} eventName={event.name} timezone={event.timezone} />
            </div>
          ) : null}
          {tab === 'attendance' ? (
            <div className="space-y-6">
              <DocumentDownloads
                path={`/events/${event.id}/attendance/register`}
                label="Attendance register"
                tables
              />
              <AttendanceManager event={event} />
            </div>
          ) : null}
          {tab === 'reflections' ? (
            <div className="space-y-6">
              <DocumentDownloads
                path={`/events/${event.id}/reflections/submissions`}
                label="All reflections"
              />
              <ReflectionsManager event={event} />
            </div>
          ) : null}
          {tab === 'feedback' ? <FeedbackManager event={event} /> : null}
          {tab === 'transfer-plans' ? (
            <div className="space-y-8">
              <TransferPlanModeSetting event={event} onSaved={saved} />
              <TransferPlanVisibilitySetting event={event} onSaved={saved} />
              <TransferPlansManager event={event} />
              <FollowUpsSection event={event} onSaved={saved} />
            </div>
          ) : null}
          {tab === 'support' ? (
            <div className="space-y-6">
              <DocumentDownloads
                path={`/events/${event.id}/support-requests/submissions`}
                label="Support requests and barriers"
              />
              <SupportManager event={event} />
            </div>
          ) : null}
          {tab === 'qr-codes' ? <ActionQrCodes event={event} /> : null}
          {tab === 'emails' ? <EventEmails event={event} /> : null}
          {tab === 'reports' ? (
            <ReportWorkspace
              eventId={event.id}
              timezone={event.timezone}
              kinds={['conference', 'follow_up', 'organisation', 'sponsor']}
              readOnly={event.status === 'archived'}
            />
          ) : null}
        </div>
      </DownloadBatchProvider>
    </section>
  );
}
