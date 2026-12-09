export const EMAIL_PROVIDER_NAMES = ['brevo', 'mailjet', 'resend', 'sendpulse', 'smtp'] as const;
export type EmailProviderName = (typeof EMAIL_PROVIDER_NAMES)[number];

/** Default failover order: same as the nheva stack, with SendPulse and a generic SMTP server as extra options. */
export const DEFAULT_EMAIL_ORDER: readonly EmailProviderName[] = ['brevo', 'mailjet', 'resend', 'sendpulse', 'smtp'];

export interface SmtpConfig {
  name: EmailProviderName;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

/** The environment variables that matter for e-mail providers. */
export interface EmailEnv {
  EMAIL_PROVIDERS?: string;
  BREVO_SMTP_HOST?: string;
  BREVO_SMTP_PORT?: string;
  BREVO_SMTP_USER?: string;
  BREVO_SMTP_PASS?: string;
  MAILJET_SMTP_HOST?: string;
  MAILJET_SMTP_PORT?: string;
  MAILJET_API_KEY?: string;
  MAILJET_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
  SENDPULSE_SMTP_HOST?: string;
  SENDPULSE_SMTP_PORT?: string;
  SENDPULSE_SMTP_USER?: string;
  SENDPULSE_SMTP_PASS?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_SECURE?: string;
}

export function parseProviderOrder(raw: string | undefined): EmailProviderName[] {
  if (!raw?.trim()) return [...DEFAULT_EMAIL_ORDER];
  const names = raw.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((name) => !(EMAIL_PROVIDER_NAMES as readonly string[]).includes(name));
  if (unknown.length > 0) throw new Error(`unknown e-mail providers: ${unknown.join(', ')}. Available: ${EMAIL_PROVIDER_NAMES.join(', ')}`);
  return [...new Set(names)] as EmailProviderName[];
}

function port(raw: string | undefined, fallback: number, variable: string): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${variable} must be a port number`);
  return value;
}

/**
 * Providers that have credentials, in failover order. A provider without credentials is skipped silently,
 * so one deployment can enable any subset.
 */
export function buildSmtpConfigs(env: EmailEnv): SmtpConfig[] {
  const candidates: Record<EmailProviderName, () => SmtpConfig | null> = {
    brevo: () =>
      env.BREVO_SMTP_USER && env.BREVO_SMTP_PASS
        ? { name: 'brevo', host: env.BREVO_SMTP_HOST || 'smtp-relay.brevo.com', port: port(env.BREVO_SMTP_PORT, 587, 'BREVO_SMTP_PORT'), secure: false, user: env.BREVO_SMTP_USER, pass: env.BREVO_SMTP_PASS }
        : null,
    mailjet: () =>
      env.MAILJET_API_KEY && env.MAILJET_SECRET_KEY
        ? { name: 'mailjet', host: env.MAILJET_SMTP_HOST || 'in-v3.mailjet.com', port: port(env.MAILJET_SMTP_PORT, 587, 'MAILJET_SMTP_PORT'), secure: false, user: env.MAILJET_API_KEY, pass: env.MAILJET_SECRET_KEY }
        : null,
    // Resend's SMTP username is always the literal "resend"
    resend: () => (env.RESEND_API_KEY ? { name: 'resend', host: 'smtp.resend.com', port: 465, secure: true, user: 'resend', pass: env.RESEND_API_KEY } : null),
    sendpulse: () =>
      env.SENDPULSE_SMTP_USER && env.SENDPULSE_SMTP_PASS
        ? { name: 'sendpulse', host: env.SENDPULSE_SMTP_HOST || 'smtp.sendpulse.com', port: port(env.SENDPULSE_SMTP_PORT, 465, 'SENDPULSE_SMTP_PORT'), secure: true, user: env.SENDPULSE_SMTP_USER, pass: env.SENDPULSE_SMTP_PASS }
        : null,
    smtp: () => {
      if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return null;
      const smtpPort = port(env.SMTP_PORT, 587, 'SMTP_PORT');
      const secure = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : smtpPort === 465;
      return { name: 'smtp', host: env.SMTP_HOST, port: smtpPort, secure, user: env.SMTP_USER, pass: env.SMTP_PASS };
    },
  };

  return parseProviderOrder(env.EMAIL_PROVIDERS).flatMap((name) => {
    const config = candidates[name]();
    return config ? [config] : [];
  });
}
