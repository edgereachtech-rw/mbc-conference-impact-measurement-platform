import type { Response } from 'express';

import { csvCell } from '../imports/service.js';
import { organiserName } from '../mail/branding.js';
import { fileNameOf } from './submissions.js';
import { MEDIA_TYPES, toXlsx, type Sheet } from './xlsx.js';

/** The formats a register downloads in as a table (2026-12-01). */
export const tableFormats = ['xlsx', 'csv'] as const;
export type TableFormat = (typeof tableFormats)[number];
export const isTableFormat = (value: string): value is TableFormat =>
  (tableFormats as readonly string[]).includes(value);

/**
 * Sends a table as an Excel workbook or as CSV. The CSV holds the main table alone, one header
 * and its rows, so it loads anywhere; `extra` sheets (a summary) are in the workbook only.
 */
export async function sendTable(
  res: Response,
  format: TableFormat,
  table: Sheet & { header: readonly string[] },
  name: string,
  extra: readonly Sheet[] = [],
) {
  res.setHeader('Content-Type', MEDIA_TYPES[format]);
  res.setHeader('Content-Disposition', `attachment; filename="${fileNameOf(name)}.${format}"`);
  res.setHeader('Cache-Control', 'no-store');
  if (format === 'xlsx') {
    res.send(await toXlsx([table, ...extra], { title: name, organiser: organiserName() }));
    return;
  }
  const lines = [table.header, ...table.rows].map((row) =>
    row.map((c) => csvCell(String(c ?? ''))).join(','),
  );
  res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
}
