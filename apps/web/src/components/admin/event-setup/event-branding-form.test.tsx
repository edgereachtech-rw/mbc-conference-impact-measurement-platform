import { EMPTY_EVENT_BRANDING, type EventBrandingView, type EventDetail } from '@mbc/shared';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventBrandingForm } from './event-branding-form';

const event = { id: 'e1', status: 'active' } as unknown as EventDetail;
const view: EventBrandingView = {
  branding: EMPTY_EVENT_BRANDING,
  organiser: 'Acme Learning',
  defaults: {
    contactEmail: 'help@example.com',
    senderName: 'Platform',
    senderAddress: 'noreply@example.com',
  },
  senders: ['noreply@example.com', 'events@example.com'],
};

function stubApi(served: EventBrandingView = view) {
  const saved: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      let body: unknown = served;
      if (init?.method === 'PUT') {
        const branding = JSON.parse(String(init.body));
        saved.push(branding);
        body = { ...served, branding: { ...EMPTY_EVENT_BRANDING, ...branding } };
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return saved;
}

afterEach(() => vi.unstubAllGlobals());

describe('EventBrandingForm', () => {
  it('shows what stands in for a blank field and saves what is entered', async () => {
    const saved = stubApi();
    const user = userEvent.setup();
    render(<EventBrandingForm event={event} />);
    await screen.findByText(/Empty: help@example.com/);
    expect(screen.getByText('Acme Learning')).toBeTruthy();

    await user.type(screen.getByLabelText('Contact address'), 'team@event.example');
    await user.selectOptions(screen.getByLabelText('Sender address'), 'events@example.com');
    await user.type(screen.getByLabelText('LinkedIn'), 'https://linkedin.com/x');
    await user.click(screen.getByRole('button', { name: 'Add a link' }));
    await user.type(screen.getByLabelText('Link 1 name'), 'Slides');
    await user.type(screen.getByLabelText('Link 1 address'), 'https://event.example/slides');
    await user.click(screen.getByRole('button', { name: 'Save branding and contact' }));
    await screen.findByRole('status');
    expect(saved).toEqual([
      expect.objectContaining({
        contactEmail: 'team@event.example',
        senderAddress: 'events@example.com',
        replyTo: '',
        headerColor: null,
        socialLinks: [{ network: 'linkedin', url: 'https://linkedin.com/x' }],
        resourceLinks: [{ label: 'Slides', url: 'https://event.example/slides' }],
      }),
    ]);
  });

  it('marks what is wrong without sending it', async () => {
    const saved = stubApi();
    const user = userEvent.setup();
    render(<EventBrandingForm event={event} />);
    await user.type(await screen.findByLabelText('Logo image link'), 'https://e.com/logo.svg');
    await user.type(screen.getByLabelText('Facebook'), 'facebook.com/x');
    await user.click(screen.getByRole('button', { name: 'Save branding and contact' }));
    await screen.findByRole('alert');
    expect(screen.getByText(/Use a PNG or JPG image/)).toBeTruthy();
    expect(screen.getByText('Enter a full link, starting with https://')).toBeTruthy();
    expect(saved).toEqual([]);
  });

  it('is read-only on an archived event', async () => {
    stubApi();
    render(<EventBrandingForm event={{ ...event, status: 'archived' } as EventDetail} />);
    const input = await screen.findByLabelText('Contact address');
    expect((input as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save branding and contact' })).toBeNull();
  });
});
