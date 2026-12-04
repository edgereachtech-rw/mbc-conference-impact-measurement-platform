'use client';

import {
  eventBrandingSchema,
  MAX_RESOURCE_LINKS,
  socialNetworkLabels,
  socialNetworks,
  type EventBranding,
  type EventBrandingView,
  type EventDetail,
  type EventResourceLink,
  type SocialNetworkName,
} from '@mbc/shared';
import { Loader2Icon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';

import { consoleButton, StatePanel } from '@/components/console/page';
import { NativeSelect } from '@/components/imports/native-select';
import { apiFetch } from '@/lib/api';
import { describeError } from '@/lib/imports';

/**
 * Each event's own sender, contact, logo, colours and links (2026-12-01). A blank field keeps the
 * platform's setting, which is shown as the field's hint. The organiser's name is the one in the
 * event profile.
 */
export function EventBrandingForm({ event }: { event: EventDetail }) {
  const [view, setView] = useState<EventBrandingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    apiFetch<EventBrandingView>(`/events/${event.id}/branding`).then(
      (r) => {
        if (cancelled) return;
        setError(null);
        setView(r);
      },
      (e: unknown) => {
        if (!cancelled) setError(describeError(e, 'The branding could not be loaded.').message);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [event.id, attempt]);

  if (error) {
    return (
      <StatePanel
        kind="error"
        title="Branding unavailable"
        description={error}
        action={
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            className={consoleButton({ variant: 'secondary' })}
          >
            Try again
          </button>
        }
      />
    );
  }
  if (!view) return <StatePanel kind="loading" title="Loading the branding…" />;
  return <Fields event={event} view={view} onSaved={setView} />;
}

type TextKey = 'contactEmail' | 'replyTo' | 'senderName' | 'senderAddress' | 'logoUrl';
type ColourKey = 'headerColor' | 'accentColor';

interface Draft {
  text: Record<TextKey, string>;
  colours: Record<ColourKey, string | null>;
  social: Record<SocialNetworkName, string>;
  resources: EventResourceLink[];
}

const draftOf = (b: EventBranding): Draft => ({
  text: {
    contactEmail: b.contactEmail ?? '',
    replyTo: b.replyTo ?? '',
    senderName: b.senderName ?? '',
    senderAddress: b.senderAddress ?? '',
    logoUrl: b.logoUrl ?? '',
  },
  colours: { headerColor: b.headerColor, accentColor: b.accentColor },
  social: Object.fromEntries(
    socialNetworks.map((n) => [n, b.socialLinks.find((l) => l.network === n)?.url ?? '']),
  ) as Record<SocialNetworkName, string>,
  resources: b.resourceLinks.map((l) => ({ ...l })),
});

/** What is sent: networks without a link and wholly empty resource rows are left out. */
const payloadOf = (d: Draft) => ({
  ...d.text,
  ...d.colours,
  socialLinks: socialNetworks
    .map((network) => ({ network, url: d.social[network].trim() }))
    .filter((l) => l.url),
  resourceLinks: d.resources
    .map((l) => ({ label: l.label.trim(), url: l.url.trim() }))
    .filter((l) => l.label || l.url),
});

const inputClass =
  'h-11 w-full min-w-0 rounded-none border border-corp-line bg-white px-3 text-base md:text-sm disabled:bg-corp-surface';
const labelClass = 'text-sm font-semibold text-corp-ink';

function Fields({
  event,
  view,
  onSaved,
}: {
  event: EventDetail;
  view: EventBrandingView;
  onSaved: (view: EventBrandingView) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(() => draftOf(view.branding));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const readOnly = event.status === 'archived';
  const disabled = busy || readOnly;
  const { defaults } = view;

  function change(next: Partial<Draft>) {
    setDraft((d) => ({ ...d, ...next }));
    setNotice(null);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (disabled) return;
    const payload = payloadOf(draft);
    const checked = eventBrandingSchema.safeParse(payload);
    if (!checked.success) {
      const found: Record<string, string> = {};
      for (const issue of checked.error.issues) {
        const [field, index] = issue.path;
        // A social link is named by its network, a resource by its row.
        const key =
          field === 'socialLinks' && typeof index === 'number'
            ? `social-${payload.socialLinks[index]?.network}`
            : String(field);
        found[key] ??= issue.message;
      }
      setIssues(found);
      setNotice({ ok: false, text: 'Not saved. Correct the marked fields and save again.' });
      return;
    }
    setIssues({});
    setBusy(true);
    try {
      const saved = await apiFetch<EventBrandingView>(`/events/${event.id}/branding`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      onSaved(saved);
      setDraft(draftOf(saved.branding));
      setNotice({ ok: true, text: 'Saved. Emails and delegate pages use this from now on.' });
    } catch (err) {
      setNotice({
        ok: false,
        text: describeError(err, 'The branding could not be saved.').message,
      });
    } finally {
      setBusy(false);
    }
  }

  const field = (
    key: string,
    title: string,
    hint: string,
    control: (attrs: {
      id: string;
      'aria-describedby': string;
      'aria-invalid': boolean;
    }) => ReactNode,
  ) => (
    <div className="min-w-0 space-y-1">
      <label htmlFor={`${id}-${key}`} className={labelClass}>
        {title}
      </label>
      {control({
        id: `${id}-${key}`,
        'aria-describedby': `${id}-${key}-hint`,
        'aria-invalid': Boolean(issues[key]),
      })}
      <p
        id={`${id}-${key}-hint`}
        className={
          issues[key]
            ? 'text-xs font-semibold text-brand-danger'
            : 'text-xs break-words text-corp-muted'
        }
      >
        {issues[key] ?? hint}
      </p>
    </div>
  );

  const text = (key: TextKey, title: string, hint: string, type: 'email' | 'url' | 'text') =>
    field(key, title, hint, (attrs) => (
      <input
        {...attrs}
        type="text"
        inputMode={type}
        autoComplete="off"
        value={draft.text[key]}
        disabled={disabled}
        onChange={(e) => change({ text: { ...draft.text, [key]: e.target.value } })}
        className={inputClass}
      />
    ));

  const colour = (key: ColourKey, title: string, hint: string) =>
    field(key, title, hint, (attrs) => (
      <div className="flex items-center gap-2">
        <input
          {...attrs}
          type="color"
          value={draft.colours[key] ?? '#000000'}
          disabled={disabled}
          onChange={(e) =>
            change({ colours: { ...draft.colours, [key]: e.target.value.toUpperCase() } })
          }
          className="h-11 w-14 rounded-none border border-corp-line bg-white"
        />
        <span className="font-mono text-xs text-corp-muted">
          {draft.colours[key] ?? 'platform’s'}
        </span>
        {draft.colours[key] ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => change({ colours: { ...draft.colours, [key]: null } })}
            className={consoleButton({ variant: 'ghost', size: 'sm' })}
          >
            Reset
          </button>
        ) : null}
      </div>
    ));

  // An address since taken off the approved list stays visible, so it can be changed.
  const savedSender = draft.text.senderAddress;
  const senders = view.senders.filter((a) => a !== defaults.senderAddress);
  const setResource = (at: number, patch: Partial<EventResourceLink>) =>
    change({ resources: draft.resources.map((l, i) => (i === at ? { ...l, ...patch } : l)) });

  return (
    <form
      aria-label="Branding and contact"
      noValidate
      onSubmit={(e) => void save(e)}
      className="space-y-8"
    >
      <div>
        <h2 className="font-corporate text-h3 text-corp-ink">Branding and contact</h2>
        <p className="mt-1 text-sm text-corp-muted">
          For this event only. Leave a field empty to keep the platform&rsquo;s setting. Sign-in and
          account emails keep the platform&rsquo;s name and look, because one sign-in can open
          several events.
        </p>
        <p className="mt-2 text-sm text-corp-text">
          Organiser: <strong>{view.organiser}</strong>. It is shown in emails, cards and downloads;
          change it under Event profile.
        </p>
      </div>

      <fieldset className="space-y-4">
        <legend className="mb-3 font-semibold text-corp-ink">Contact and sender</legend>
        <div className="grid gap-4 md:grid-cols-2">
          {text(
            'contactEmail',
            'Contact address',
            `Shown in emails and on the event page. Empty: ${defaults.contactEmail}`,
            'email',
          )}
          {text(
            'replyTo',
            'Replies go to',
            `Empty: the contact address, ${draft.text.contactEmail.trim() || defaults.contactEmail}`,
            'email',
          )}
          {text('senderName', 'Sender name', `Empty: ${defaults.senderName}`, 'text')}
          {field(
            'senderAddress',
            'Sender address',
            'Only approved addresses are listed. More are added on the server (MAIL_ALLOWED_SENDERS).',
            (attrs) => (
              <NativeSelect
                {...attrs}
                value={savedSender}
                disabled={disabled}
                onChange={(e) => change({ text: { ...draft.text, senderAddress: e.target.value } })}
              >
                <option value="">Platform setting ({defaults.senderAddress})</option>
                {senders.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
                {savedSender && !senders.includes(savedSender) ? (
                  <option value={savedSender}>{savedSender} (no longer approved)</option>
                ) : null}
              </NativeSelect>
            ),
          )}
        </div>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 font-semibold text-corp-ink">Logo and colours</legend>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="min-w-0 space-y-2 md:col-span-2">
            {text(
              'logoUrl',
              'Logo image link',
              'A public https link to a PNG or JPG. Used in emails, on the event page and on the attendance card. Empty: the platform’s logo',
              'url',
            )}
            {view.branding.logoUrl && view.branding.logoUrl === draft.text.logoUrl.trim() ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={view.branding.logoUrl}
                alt="The saved logo"
                referrerPolicy="no-referrer"
                className="max-h-20 max-w-[200px] border border-corp-line object-contain p-2"
                style={{ backgroundColor: draft.colours.headerColor ?? undefined }}
              />
            ) : null}
          </div>
          {colour('headerColor', 'Email header colour', 'The band behind the logo.')}
          {colour(
            'accentColor',
            'Email button colour',
            'Dark enough for white text. A colour set on one email under Emails comes first.',
          )}
        </div>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 font-semibold text-corp-ink">Social pages</legend>
        <p className="text-sm text-corp-muted">
          Shown in the email footer and on the event page. Empty ones are left out.
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          {socialNetworks.map((network) => (
            <div key={network}>
              {field(`social-${network}`, socialNetworkLabels[network], '', (attrs) => (
                <input
                  {...attrs}
                  type="text"
                  inputMode="url"
                  placeholder="https://"
                  value={draft.social[network]}
                  disabled={disabled}
                  onChange={(e) =>
                    change({ social: { ...draft.social, [network]: e.target.value } })
                  }
                  className={inputClass}
                />
              ))}
            </div>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 font-semibold text-corp-ink">Resource links</legend>
        <p className="text-sm text-corp-muted">
          Pictures, presentations, certificates. Delegates see them on the event page.
        </p>
        {draft.resources.map((l, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[1fr_2fr_auto] sm:items-center">
            <input
              aria-label={`Link ${i + 1} name`}
              placeholder="Name"
              maxLength={120}
              value={l.label}
              disabled={disabled}
              onChange={(e) => setResource(i, { label: e.target.value })}
              className={inputClass}
            />
            <input
              aria-label={`Link ${i + 1} address`}
              inputMode="url"
              placeholder="https://"
              value={l.url}
              disabled={disabled}
              onChange={(e) => setResource(i, { url: e.target.value })}
              className={inputClass}
            />
            <button
              type="button"
              aria-label={`Remove link ${i + 1}`}
              disabled={disabled}
              onClick={() => change({ resources: draft.resources.filter((_, at) => at !== i) })}
              className={consoleButton({ variant: 'ghost' })}
            >
              <Trash2Icon aria-hidden="true" />
            </button>
          </div>
        ))}
        {issues.resourceLinks ? (
          <p className="text-xs font-semibold text-brand-danger">
            {issues.resourceLinks}. Each link needs a name and a full address.
          </p>
        ) : null}
        {!readOnly && draft.resources.length < MAX_RESOURCE_LINKS ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => change({ resources: [...draft.resources, { label: '', url: '' }] })}
            className={consoleButton({ variant: 'secondary' })}
          >
            <PlusIcon aria-hidden="true" />
            Add a link
          </button>
        ) : null}
      </fieldset>

      {notice ? (
        <p
          role={notice.ok ? 'status' : 'alert'}
          className={`text-sm font-semibold ${notice.ok ? 'text-corp-green-text' : 'text-brand-danger'}`}
        >
          {notice.text}
        </p>
      ) : null}
      {!readOnly ? (
        <button type="submit" disabled={disabled} className={consoleButton({ variant: 'accent' })}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
          Save branding and contact
        </button>
      ) : null}
    </form>
  );
}
