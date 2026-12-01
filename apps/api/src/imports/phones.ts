import {
  cleanPhone,
  phoneRowOutcomes,
  type PhoneRowOutcome,
  type PhoneUpdateResult,
} from '@mbc/shared';

import { normaliseEmail } from '../lib/email.js';
import { headerKey, SYNONYMS } from './mapping.js';
import type { ParsedFile } from './parse.js';

/**
 * Matching a list of phone numbers to an event's delegates by email (2026-12-01). Pure: the
 * preview and the update run the same function.
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BLANK = new Set(['', 'null', 'n/a', 'na', 'none', 'nil', '-']);

/** The columns by their names; any other name is chosen by the admin. */
export function suggestPhoneColumns(headers: readonly string[]): {
  email: string | null;
  phone: string | null;
} {
  const find = (names: readonly string[]) => {
    for (const name of names) {
      const hit = headers.find((h) => headerKey(h) === headerKey(name));
      if (hit) return hit;
    }
    return null;
  };
  return { email: find(SYNONYMS.email), phone: find(SYNONYMS.phone) };
}

export interface PhoneDelegate {
  id: string;
  name: string;
  phone: string | null;
  /** The address of the registration, normalised. */
  email: string;
  /** Other addresses the person is or was known by, normalised. */
  otherEmails: string[];
}

export interface PhoneMatch {
  rows: PhoneUpdateResult['rows'];
  counts: PhoneUpdateResult['counts'];
  updates: Array<{ delegateId: string; from: string | null; to: string }>;
}

export function matchPhones(
  file: Pick<ParsedFile, 'rows'>,
  columns: { email: string; phone: string },
  delegates: readonly PhoneDelegate[],
  replace: boolean,
): PhoneMatch {
  const byEmail = new Map<string, PhoneDelegate>();
  for (const d of delegates) for (const email of d.otherEmails) byEmail.set(email, d);
  // The registration's own address wins over another person's previous one.
  for (const d of delegates) byEmail.set(d.email, d);

  const read = file.rows.map((raw, i) => {
    const email = normaliseEmail(raw[columns.email] ?? '');
    const cell = (raw[columns.phone] ?? '').trim();
    const blank = BLANK.has(cell.toLowerCase());
    return {
      row: i + 2,
      email,
      cell: blank ? '' : cell,
      phone: blank ? null : cleanPhone(cell),
      delegate: byEmail.get(email),
    };
  });
  // A delegate the list gives two different numbers: the list is not clear, so neither is used.
  const numbers = new Map<string, Set<string>>();
  for (const r of read) {
    if (!r.delegate || !r.phone) continue;
    const set = numbers.get(r.delegate.id) ?? new Set<string>();
    set.add(r.phone);
    numbers.set(r.delegate.id, set);
  }

  const seen = new Set<string>();
  const updates: PhoneMatch['updates'] = [];
  const counts = Object.fromEntries(phoneRowOutcomes.map((o) => [o, 0])) as PhoneMatch['counts'];
  const rows = read.map((r) => {
    const d = r.delegate;
    let outcome: PhoneRowOutcome;
    if (!r.email) outcome = 'email_missing';
    else if (!EMAIL.test(r.email)) outcome = 'email_invalid';
    else if (!d) outcome = 'not_found';
    else if (!r.cell) outcome = 'phone_blank';
    else if (!r.phone) outcome = 'phone_invalid';
    else if ((numbers.get(d.id)?.size ?? 0) > 1) outcome = 'conflict';
    else if (seen.has(d.id)) outcome = 'repeat';
    else {
      seen.add(d.id);
      if (d.phone === r.phone) outcome = 'same';
      else if (!d.phone) outcome = 'add';
      else outcome = replace ? 'replace' : 'kept';
      if (outcome === 'add' || outcome === 'replace') {
        updates.push({ delegateId: d.id, from: d.phone, to: r.phone });
      }
    }
    counts[outcome] += 1;
    return {
      row: r.row,
      email: r.email,
      name: d?.name ?? null,
      current: d?.phone ?? null,
      phone: r.phone ?? r.cell,
      outcome,
    };
  });
  return { rows, counts, updates };
}
