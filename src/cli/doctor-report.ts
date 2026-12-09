import { isSensitiveKey, REDACTED, scrubString } from '../shared/infrastructure/observability/redaction';

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'SKIP';

export interface CheckOutcome {
  status: CheckStatus;
  detail: string;
  /** Longer instructions (e.g. the dashboard steps to finish a setup), printed under the line, one step per entry. */
  hints?: string[];
}

export interface CheckResult extends CheckOutcome {
  name: string;
}

export interface Check {
  name: string;
  run(): Promise<CheckOutcome>;
}

export interface DoctorReport {
  ok: boolean;
  summary: Record<CheckStatus, number>;
  results: CheckResult[];
}

const ALWAYS_SECRET = /^(DATABASE_URL|DATABASE_MIGRATION_URL|REDIS_URL|MASTER_KEY|SENTRY_DSN|SMTP_PASS|SMTP_USER|BREVO_SMTP_PASS|BREVO_SMTP_USER|MAILJET_API_KEY|MAILJET_SECRET_KEY|RESEND_API_KEY|SENDPULSE_SMTP_PASS|SENDPULSE_SMTP_USER)$/;

/**
 * Everything the doctor prints passes through this: the values of secret-looking environment variables (and the password
 * inside connection strings) are masked literally, then the generic patterns (bearer tokens, provider keys, ...) apply.
 * Library and server error messages echo what they were given, so this is not optional.
 */
export function createRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 6) continue;
    if (isSensitiveKey(key) || ALWAYS_SECRET.test(key)) {
      secrets.add(value);
      try {
        const url = new URL(value);
        if (url.password) secrets.add(decodeURIComponent(url.password));
      } catch {
        // not a URL
      }
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    let result = text;
    for (const secret of ordered) result = result.split(secret).join(REDACTED);
    return scrubString(result);
  };
}

/** Runs every check, converting a throw into FAIL (a broken check must never hide the others). */
export async function runChecks(checks: Check[], redact: (text: string) => string): Promise<DoctorReport> {
  const results: CheckResult[] = [];
  for (const check of checks) {
    let outcome: CheckOutcome;
    try {
      outcome = await check.run();
    } catch (error) {
      outcome = { status: 'FAIL', detail: `check crashed: ${error instanceof Error ? error.message : 'unknown error'}` };
    }
    results.push({
      name: check.name,
      status: outcome.status,
      detail: redact(outcome.detail).replace(/\s+/g, ' ').trim().slice(0, 400),
      ...(outcome.hints?.length ? { hints: outcome.hints.map((hint) => redact(hint).replace(/\s+/g, ' ').trim().slice(0, 300)) } : {}),
    });
  }
  const summary: Record<CheckStatus, number> = { PASS: 0, WARN: 0, FAIL: 0, SKIP: 0 };
  for (const result of results) summary[result.status] += 1;
  return { ok: summary.FAIL === 0, summary, results };
}

export function formatReport(report: DoctorReport): string {
  const width = Math.max(...report.results.map((result) => result.name.length));
  const lines = report.results.flatMap((result) => [
    `${result.status.padEnd(4)}  ${result.name.padEnd(width)}  ${result.detail}`,
    ...(result.hints ?? []).map((hint) => `      ${''.padEnd(width)}  - ${hint}`),
  ]);
  const { PASS, WARN, FAIL, SKIP } = report.summary;
  lines.push('', `${PASS} passed, ${WARN} warning(s), ${FAIL} failed, ${SKIP} skipped`);
  return lines.join('\n');
}
