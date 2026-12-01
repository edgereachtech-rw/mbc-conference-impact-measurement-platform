import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PhoneUpdateDialog } from './phone-update-dialog';

const COUNTS = {
  add: 0,
  replace: 0,
  kept: 0,
  same: 0,
  repeat: 0,
  not_found: 0,
  phone_blank: 0,
  phone_invalid: 0,
  email_missing: 0,
  email_invalid: 0,
  conflict: 0,
};
const ROWS = [
  {
    row: 2,
    email: 'ann@x.io',
    name: 'Ann',
    current: null,
    phone: '+2348031234567',
    outcome: 'add',
  },
  { row: 3, email: 'new@x.io', name: null, current: null, phone: '080', outcome: 'not_found' },
];

function stub() {
  const bodies: FormData[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData;
      bodies.push(form);
      const phoneColumn = form.get('phoneColumn');
      return new Response(
        JSON.stringify({
          applied: form.get('mode') === 'apply',
          headers: ['Email', 'Line'],
          emailColumn: 'Email',
          phoneColumn,
          counts: phoneColumn ? { ...COUNTS, add: 1, not_found: 1 } : COUNTS,
          rows: phoneColumn ? ROWS : [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return bodies;
}

afterEach(() => vi.unstubAllGlobals());

describe('PhoneUpdateDialog', () => {
  it('previews a list, asks for the missing column, and applies what was shown', async () => {
    const bodies = stub();
    const onUpdated = vi.fn();
    const user = userEvent.setup();
    render(<PhoneUpdateDialog eventId="e1" onClose={vi.fn()} onUpdated={onUpdated} />);
    const apply = () =>
      screen.getByRole('button', { name: /Update \d+ phone number/ }) as HTMLButtonElement;
    expect(apply().disabled).toBe(true);

    await user.upload(
      screen.getByLabelText('List (.xlsx or .csv)'),
      new File(['Email,Line'], 'list.csv', { type: 'text/csv' }),
    );
    expect(bodies[0]?.get('mode')).toBe('preview');
    await user.selectOptions(await screen.findByLabelText('Phone column'), 'Line');
    expect(await screen.findByText('Ann')).toBeTruthy();
    // Problems come first.
    const rows = screen.getByRole('list', { name: 'Rows' });
    expect(rows.querySelector('li')?.textContent).toMatch(/new@x\.io.*No delegate with this email/);
    expect(onUpdated).not.toHaveBeenCalled();

    await user.click(apply());
    expect((await screen.findByRole('status')).textContent).toMatch(/1 phone number updated/);
    expect(bodies.at(-1)?.get('mode')).toBe('apply');
    expect(bodies.at(-1)?.get('phoneColumn')).toBe('Line');
    expect(bodies.at(-1)?.get('replace')).toBe('true');
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });
});
