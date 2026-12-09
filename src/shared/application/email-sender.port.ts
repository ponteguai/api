export interface EmailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  /** Reply-To header; defaults to the deployment's support address. */
  replyTo?: string;
  /** Display name for the From header; defaults to the deployment's sender name. */
  fromName?: string;
  /** Extra headers, e.g. `List-Unsubscribe` on marketing messages. */
  headers?: Record<string, string>;
}

export interface EmailSendResult {
  success: boolean;
  /** Provider that accepted the message, or `none` when every provider failed. */
  provider: string;
  error?: string;
}

/** Sends transactional e-mail. Implementations never throw: they report the outcome in the result. */
export interface EmailSender {
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export const EMAIL_SENDER = Symbol('EmailSender');
