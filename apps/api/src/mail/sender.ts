import { addressOf, type MailConfig } from './config.js';
import type { MailMessage } from './mailer.js';
import type { EmailBranding } from './templates/layout.js';

/** "Name" from "Name <addr>"; empty for a bare address. */
export function displayNameOf(from: string): string {
  const match = /^([^<]*)</.exec(from);
  return (match?.[1] ?? '').trim().replace(/^"|"$/g, '');
}

/** The addresses an event may send from: MAIL_FROM's own first, then MAIL_ALLOWED_SENDERS. */
export function approvedSenders(config: MailConfig): string[] {
  const all = [addressOf(config.from), ...(config.allowedSenders ?? [])];
  return [...new Set(all.map((a) => a.toLowerCase()))];
}

/** The From and Reply-To of an event's email; spread into `mailer.send` (2026-12-01). */
export function senderOf(branding: EmailBranding): Pick<MailMessage, 'from' | 'replyTo'> {
  return { from: branding.from, replyTo: branding.replyTo };
}
