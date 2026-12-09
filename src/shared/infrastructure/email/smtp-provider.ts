import nodemailer, { type Transporter } from 'nodemailer';
import type { EmailMessage } from '../../application/email-sender.port';
import { singleLine } from '../../domain/email-templates';
import type { SmtpConfig } from './provider-config';

/** One e-mail service. `send` throws when the service does not accept the message. */
export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<void>;
}

export interface SenderDefaults {
  /** Verified sender address (must be authorized at every provider). */
  from: string;
  fromName: string;
  replyTo?: string;
}

// Headers that change who receives or sends the message must never come from callers
const FORBIDDEN_HEADERS = new Set(['to', 'cc', 'bcc', 'from', 'sender', 'reply-to', 'subject', 'return-path']);

export function safeHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers)
    .filter(([name]) => /^[A-Za-z0-9-]{1,60}$/.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase()))
    .map(([name, value]) => [name, singleLine(value, 500)] as const);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

type TransportFactory = (config: SmtpConfig) => Transporter;

// Short timeouts: a slow provider must not hold up the failover chain
const defaultTransport: TransportFactory = (config) =>
  nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    connectionTimeout: 3_000,
    greetingTimeout: 3_000,
    socketTimeout: 8_000,
  });

export class SmtpEmailProvider implements EmailProvider {
  readonly name: string;
  private readonly transport: Transporter;

  constructor(
    config: SmtpConfig,
    private readonly defaults: SenderDefaults,
    createTransport: TransportFactory = defaultTransport,
  ) {
    this.name = config.name;
    this.transport = createTransport(config);
  }

  async send(message: EmailMessage): Promise<void> {
    await this.transport.sendMail({
      from: { name: singleLine(message.fromName ?? this.defaults.fromName, 100), address: this.defaults.from },
      to: message.to,
      subject: singleLine(message.subject, 200),
      html: message.html,
      text: message.text,
      replyTo: message.replyTo ?? this.defaults.replyTo,
      headers: safeHeaders(message.headers),
    });
  }
}
