import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DocumentDownloads } from './document-downloads';

describe('DocumentDownloads', () => {
  it('offers the same records as a PDF and as a Word document', () => {
    render(<DocumentDownloads path="/events/e1/attendance/register" label="Attendance register" />);
    const group = screen.getByRole('group', { name: 'Download attendance register' });
    expect(
      within(group)
        .getAllByRole('link')
        .map((a) => [a.textContent?.trim(), a.getAttribute('href')]),
    ).toEqual([
      ['PDF', '/api/v1/events/e1/attendance/register.pdf'],
      ['Word', '/api/v1/events/e1/attendance/register.docx'],
    ]);
  });

  it('offers a register as Excel and CSV too (2026-12-01)', () => {
    render(<DocumentDownloads path="/events/e1/delegates/register" label="Delegate list" tables />);
    expect(
      screen.getAllByRole('link').map((a) => [a.textContent?.trim(), a.getAttribute('href')]),
    ).toEqual([
      ['Excel', '/api/v1/events/e1/delegates/register.xlsx'],
      ['CSV', '/api/v1/events/e1/delegates/register.csv'],
      ['PDF', '/api/v1/events/e1/delegates/register.pdf'],
      ['Word', '/api/v1/events/e1/delegates/register.docx'],
    ]);
  });
});
