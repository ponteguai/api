import type { GetPlatformHealth, HealthReason } from './admin-health';

export interface PlatformAlert {
  title: string;
  lines: string[];
}

export interface HealthMonitorDeps {
  health: Pick<GetPlatformHealth, 'execute'>;
  /** Delivers the alert (e-mail). Must not reject; a failure is the sender's to log. */
  send: (alert: PlatformAlert) => Promise<void>;
  log: (message: string, error?: unknown) => void;
  /** A problem that lasts is repeated after this long. */
  reminderMs: number;
  /** Consecutive checks a problem must show up in before anyone is told (filters out blips). */
  confirmChecks?: number;
  now?: () => Date;
}

interface Tracked {
  reason: HealthReason;
  seen: number;
  announcedAt: Date | null;
}

const keyOf = (reason: HealthReason) => `${reason.code}:${reason.integration ?? ''}`;
const line = (reason: HealthReason) => `- ${reason.severity === 'down' ? 'FORA DO AR' : 'Atenção'}: ${reason.message}`;

/**
 * Watches the platform health report and tells the operators when something stays wrong, once, then again as a reminder
 * while it lasts, and once more when it recovers. State is per process: one monitor per deployment is enough, and a restart
 * only means a problem that is still there is announced again after `confirmChecks` checks.
 */
export class HealthMonitor {
  private readonly tracked = new Map<string, Tracked>();
  private readonly clock: () => Date;
  private readonly confirmChecks: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly deps: HealthMonitorDeps) {
    this.clock = deps.now ?? (() => new Date());
    this.confirmChecks = deps.confirmChecks ?? 2;
  }

  /** One pass: reads the health report, updates what is wrong and sends what is new, repeated or recovered. */
  async check(): Promise<void> {
    let reasons: HealthReason[];
    try {
      reasons = (await this.deps.health.execute()).reasons;
    } catch (error) {
      this.deps.log('health monitor: could not read the platform health', error);
      return;
    }
    const now = this.clock();
    const current = new Map(reasons.map((reason) => [keyOf(reason), reason]));
    const fresh: HealthReason[] = [];
    const reminders: HealthReason[] = [];
    const recovered: HealthReason[] = [];

    for (const [key, reason] of current) {
      const entry = this.tracked.get(key) ?? { reason, seen: 0, announcedAt: null };
      entry.reason = reason;
      entry.seen += 1;
      if (entry.announcedAt === null && entry.seen >= this.confirmChecks) {
        entry.announcedAt = now;
        fresh.push(reason);
      } else if (entry.announcedAt !== null && now.getTime() - entry.announcedAt.getTime() >= this.deps.reminderMs) {
        entry.announcedAt = now;
        reminders.push(reason);
      }
      this.tracked.set(key, entry);
    }
    for (const [key, entry] of this.tracked) {
      if (current.has(key)) continue;
      this.tracked.delete(key);
      if (entry.announcedAt !== null) recovered.push(entry.reason);
    }

    if (fresh.length > 0 || reminders.length > 0) {
      const all = [...fresh, ...reminders];
      await this.deps.send({
        title: `[Ponteguai] ${fresh.length > 0 ? 'Alerta' : 'Lembrete'}: ${all.length} problema(s) na plataforma`,
        lines: [...all.map(line), reminders.length > 0 && fresh.length === 0 ? 'O problema continua.' : ''].filter(Boolean),
      });
    }
    if (recovered.length > 0) {
      await this.deps.send({
        title: `[Ponteguai] Recuperado: ${recovered.length} problema(s) resolvido(s)`,
        lines: recovered.map((reason) => `- ${reason.message}`),
      });
    }
  }

  /** Runs `check` every `intervalMs` (the first one after `firstAfterMs`). Overlapping runs are skipped. */
  start(intervalMs: number, firstAfterMs = 30_000): void {
    if (this.timer) return;
    const tick = () => {
      if (this.running) return;
      this.running = true;
      this.check()
        .catch((error: unknown) => this.deps.log('health monitor failed', error))
        .finally(() => {
          this.running = false;
        });
    };
    const first = setTimeout(() => {
      tick();
      this.timer = setInterval(tick, intervalMs);
      this.timer.unref();
    }, firstAfterMs);
    first.unref();
    // `stop` clears whichever of the two is pending
    this.timer = first;
  }

  stop(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    clearInterval(this.timer);
    this.timer = null;
  }
}
