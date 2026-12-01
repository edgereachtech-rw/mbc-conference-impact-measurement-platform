'use client';

import type { PhoneRowOutcome, PhoneUpdateResult } from '@mbc/shared';
import { Loader2Icon } from 'lucide-react';
import { useId, useState } from 'react';

import { Dialog } from '@/components/console/dialog';
import { consoleButton } from '@/components/console/page';
import { NativeSelect } from '@/components/imports/native-select';
import { apiUpload } from '@/lib/api';
import { describeError } from '@/lib/imports';

/** What happens to a row, in the order the groups are shown: problems first. */
const OUTCOMES: Array<{ outcome: PhoneRowOutcome; label: string; problem: boolean }> = [
  { outcome: 'not_found', label: 'No delegate with this email', problem: true },
  { outcome: 'conflict', label: 'Different numbers for one delegate', problem: true },
  { outcome: 'phone_invalid', label: 'Not one valid phone number', problem: true },
  { outcome: 'email_invalid', label: 'Email is not valid', problem: true },
  { outcome: 'email_missing', label: 'Email is missing', problem: true },
  { outcome: 'phone_blank', label: 'No phone number in the list', problem: true },
  { outcome: 'add', label: 'Number added', problem: false },
  { outcome: 'replace', label: 'Number replaced', problem: false },
  { outcome: 'kept', label: 'Existing number kept', problem: false },
  { outcome: 'same', label: 'Already up to date', problem: false },
  { outcome: 'repeat', label: 'Repeated row', problem: false },
];
const LABEL = Object.fromEntries(OUTCOMES.map((o) => [o.outcome, o.label])) as Record<
  PhoneRowOutcome,
  string
>;
const ORDER = new Map(OUTCOMES.map((o, i) => [o.outcome, i]));
const SHOWN = 100;

interface Props {
  eventId: string;
  onClose: () => void;
  /** Called once numbers were saved, so the list behind can reload. */
  onUpdated: () => void;
}

/**
 * Updating delegates' phone numbers from a list (2026-12-01): choose a file, see what each row
 * would do, then apply. Rows are matched by email on the server; only phone numbers change.
 */
export function PhoneUpdateDialog({ eventId, onClose, onUpdated }: Props) {
  const id = useId();
  const [file, setFile] = useState<File | null>(null);
  const [emailColumn, setEmailColumn] = useState('');
  const [phoneColumn, setPhoneColumn] = useState('');
  const [replace, setReplace] = useState(true);
  const [result, setResult] = useState<PhoneUpdateResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function send(
    mode: 'preview' | 'apply',
    chosen: { file: File; emailColumn: string; phoneColumn: string; replace: boolean },
  ) {
    setBusy(true);
    setProblem(null);
    const body = new FormData();
    body.append('mode', mode);
    body.append('replace', String(chosen.replace));
    if (chosen.emailColumn) body.append('emailColumn', chosen.emailColumn);
    if (chosen.phoneColumn) body.append('phoneColumn', chosen.phoneColumn);
    body.append('file', chosen.file);
    try {
      const answer = await apiUpload<PhoneUpdateResult>(
        `/events/${eventId}/delegates/phones`,
        body,
      );
      setResult(answer);
      setEmailColumn(answer.emailColumn ?? '');
      setPhoneColumn(answer.phoneColumn ?? '');
      if (answer.applied) onUpdated();
    } catch (e) {
      // A preview that failed must not leave an older one on screen to be applied.
      if (mode === 'preview') setResult((r) => (r ? { ...r, rows: [], phoneColumn: null } : null));
      setProblem(
        describeError(
          e,
          mode === 'apply'
            ? 'The phone numbers could not be updated. Nothing was changed.'
            : 'The list could not be read.',
        ).message,
      );
    } finally {
      setBusy(false);
    }
  }

  function chooseFile(next: File | null) {
    setFile(next);
    setResult(null);
    setEmailColumn('');
    setPhoneColumn('');
    setProblem(null);
    if (next) {
      void send('preview', { file: next, emailColumn: '', phoneColumn: '', replace });
    }
  }
  function chooseColumns(email: string, phone: string) {
    setEmailColumn(email);
    setPhoneColumn(phone);
    if (file) void send('preview', { file, emailColumn: email, phoneColumn: phone, replace });
  }
  function chooseReplace(on: boolean) {
    setReplace(on);
    if (file) void send('preview', { file, emailColumn, phoneColumn, replace: on });
  }

  const ready = Boolean(result?.emailColumn && result.phoneColumn);
  const toSave = result ? result.counts.add + result.counts.replace : 0;
  const rows = result
    ? [...result.rows].sort(
        (a, b) => (ORDER.get(a.outcome) ?? 0) - (ORDER.get(b.outcome) ?? 0) || a.row - b.row,
      )
    : [];
  const label = 'text-sm font-semibold text-corp-ink';

  return (
    <Dialog
      title="Update phone numbers"
      description="Upload a list with an email and a phone number on each row. Delegates are found by their email, and only their phone number changes."
      onClose={onClose}
      closeDisabled={busy}
      footer={
        result?.applied ? (
          <button type="button" onClick={onClose} className={consoleButton({ variant: 'accent' })}>
            Done
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className={consoleButton({ variant: 'secondary' })}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !file || !ready || toSave === 0}
              onClick={() =>
                file ? void send('apply', { file, emailColumn, phoneColumn, replace }) : undefined
              }
              className={consoleButton({ variant: 'accent' })}
            >
              {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              Update {toSave} phone number{toSave === 1 ? '' : 's'}
            </button>
          </>
        )
      }
    >
      <div className="space-y-4" data-no-ai>
        {problem ? (
          <p role="alert" className="text-sm font-semibold text-brand-danger">
            {problem}
          </p>
        ) : null}
        {result?.applied ? (
          <p
            role="status"
            className="border border-corp-green-line bg-corp-green-soft px-4 py-3 text-sm text-corp-green-text"
          >
            {toSave} phone number{toSave === 1 ? '' : 's'} updated. The rows below show what
            happened to each line of the list.
          </p>
        ) : (
          <>
            <div className="space-y-1">
              <label htmlFor={`${id}-file`} className={label}>
                List (.xlsx or .csv)
              </label>
              <input
                id={`${id}-file`}
                type="file"
                accept=".csv,.xlsx"
                disabled={busy}
                onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
                className="block w-full border border-corp-line bg-white p-2 text-sm"
              />
              <p className="text-xs text-corp-muted">
                In Excel, format the phone column as Text so numbers keep their first 0 or their +.
              </p>
            </div>
            {result ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor={`${id}-email`} className={label}>
                    Email column
                  </label>
                  <NativeSelect
                    id={`${id}-email`}
                    value={emailColumn}
                    disabled={busy}
                    onChange={(e) => chooseColumns(e.target.value, phoneColumn)}
                    className="rounded-none"
                  >
                    <option value="">Choose a column</option>
                    {result.headers.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${id}-phone`} className={label}>
                    Phone column
                  </label>
                  <NativeSelect
                    id={`${id}-phone`}
                    value={phoneColumn}
                    disabled={busy}
                    onChange={(e) => chooseColumns(emailColumn, e.target.value)}
                    className="rounded-none"
                  >
                    <option value="">Choose a column</option>
                    {result.headers.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              </div>
            ) : null}
            <label className="flex min-h-tap items-center gap-2 text-sm text-corp-ink">
              <input
                type="checkbox"
                checked={replace}
                disabled={busy}
                onChange={(e) => chooseReplace(e.target.checked)}
                className="size-5 accent-corp-green"
              />
              Replace numbers already on record when the list has a different one
            </label>
          </>
        )}

        {result && ready ? (
          <>
            <ul className="flex flex-wrap gap-2 text-sm" aria-label="Summary">
              {OUTCOMES.filter((o) => result.counts[o.outcome] > 0).map((o) => (
                <li
                  key={o.outcome}
                  className={
                    o.problem
                      ? 'border border-corp-accent bg-corp-accent-soft px-2 py-1'
                      : 'border border-corp-line bg-corp-surface px-2 py-1'
                  }
                >
                  {o.label}: <strong>{result.counts[o.outcome]}</strong>
                </li>
              ))}
            </ul>
            {rows.length === 0 ? (
              <p className="text-sm text-corp-text">The list has no rows.</p>
            ) : (
              <ul className="divide-y divide-corp-line border border-corp-line" aria-label="Rows">
                {rows.slice(0, SHOWN).map((r) => (
                  <li key={r.row} className="px-3 py-2 text-sm">
                    <p className="font-semibold break-words text-corp-ink">
                      {r.name ?? (r.email || '(no email)')}
                    </p>
                    {r.name ? (
                      <p className="text-xs break-words text-corp-muted">{r.email}</p>
                    ) : null}
                    <p className="text-xs text-corp-text">
                      Row {r.row} · {LABEL[r.outcome]}
                      {r.outcome === 'replace' || r.outcome === 'kept'
                        ? ` · on record ${r.current}, list ${r.phone}`
                        : r.phone
                          ? ` · ${r.phone}`
                          : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {rows.length > SHOWN ? (
              <p className="text-xs text-corp-muted">
                The first {SHOWN} of {rows.length} rows, rows with a problem first.
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
