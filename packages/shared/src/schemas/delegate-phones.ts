import { z } from 'zod';

/**
 * Updating delegates' phone numbers from a list (2026-12-01): the rows of a CSV or XLSX file are
 * matched to the event's delegates by email and only the phone number changes. The file is read
 * in memory and discarded; the same file is sent again to apply what the preview showed.
 */
export const phoneUpdateRequestSchema = z.object({
  mode: z.enum(['preview', 'apply']),
  /** Columns to read; absent on the first preview, when they are found by their names. */
  emailColumn: z.string().max(200).optional(),
  phoneColumn: z.string().max(200).optional(),
  /** Whether a number already on record is replaced by a different one from the list. */
  replace: z.enum(['true', 'false']).default('true'),
});

export const phoneRowOutcomes = [
  /** The delegate has no number: it is added. */
  'add',
  /** A different number is on record and is replaced. */
  'replace',
  /** A different number is on record and is kept, because replacing is off. */
  'kept',
  /** The number is already on record. */
  'same',
  /** The same delegate and number, earlier in the file. */
  'repeat',
  /** No delegate of the event has this address. */
  'not_found',
  /** The row has no phone number: nothing changes. */
  'phone_blank',
  'phone_invalid',
  'email_missing',
  'email_invalid',
  /** The list gives this delegate different numbers: none is used. */
  'conflict',
] as const;
export type PhoneRowOutcome = (typeof phoneRowOutcomes)[number];

export const phoneUpdateResultSchema = z.object({
  applied: z.boolean(),
  headers: z.array(z.string()),
  /** Null until a column is found or chosen; then there are no rows yet. */
  emailColumn: z.string().nullable(),
  phoneColumn: z.string().nullable(),
  counts: z.record(z.enum(phoneRowOutcomes), z.number().int()),
  rows: z.array(
    z.object({
      /** Row in the file, the header being row 1 (blank rows are not counted). */
      row: z.number().int(),
      email: z.string(),
      /** The delegate's name on the platform, when found. */
      name: z.string().nullable(),
      current: z.string().nullable(),
      /** The number as it will be saved, or the cell as given when it is not a number. */
      phone: z.string(),
      outcome: z.enum(phoneRowOutcomes),
    }),
  ),
});
export type PhoneUpdateResult = z.infer<typeof phoneUpdateResultSchema>;
