import type { StackState } from './state.js';

export interface InboxMessage {
  receivedAt: string;
  envelopeTo: string[];
  from: string;
  to: string;
  subject: string;
  replyTo: string | null;
  text: string;
  html: string;
}

/** Every e-mail the API delivered to this address (the fake SMTP server's inbox). */
export async function inboxFor(state: Pick<StackState, 'urls'>, address: string): Promise<InboxMessage[]> {
  const response = await fetch(`${state.urls.smtpInbox}/__messages?to=${encodeURIComponent(address)}`);
  return (await response.json()) as InboxMessage[];
}
