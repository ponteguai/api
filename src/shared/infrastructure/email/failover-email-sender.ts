import type { EmailMessage, EmailSendResult, EmailSender } from '../../application/email-sender.port';
import type { IntegrationStatusRecorder } from '../../application/integration-status.port';
import type { EmailProvider } from './smtp-provider';

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const MAX_RECIPIENTS = 20;

/** Reports each send of `provider` as the `email` integration's outcome; the failure message names the provider. */
export function recordEmailOutcomes(provider: EmailProvider, recorder: IntegrationStatusRecorder): EmailProvider {
  return {
    name: provider.name,
    async send(message) {
      try {
        await provider.send(message);
        recorder.recordSuccess('email');
      } catch (error) {
        recorder.recordFailure('email', new Error(`${provider.name}: ${error instanceof Error ? error.message : 'send failed'}`));
        throw error;
      }
    },
  };
}

/**
 * Tries providers in order and returns the first success (like the nheva SMTP chain).
 * A provider that failed recently is tried after the healthy ones, so a provider outage costs one timeout, not one per message.
 * Never throws: failures are reported in the result.
 */
export class FailoverEmailSender implements EmailSender {
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly providers: readonly EmailProvider[],
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now,
    private readonly cooldownMs = 60_000,
  ) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const recipients = Array.isArray(message.to) ? message.to : [message.to];
    if (recipients.length === 0 || recipients.length > MAX_RECIPIENTS || !recipients.every((address) => EMAIL_RE.test(address))) {
      return { success: false, provider: 'none', error: 'invalid recipients' };
    }
    if (this.providers.length === 0) return { success: false, provider: 'none', error: 'no e-mail provider is configured' };

    const failed: string[] = [];
    for (const provider of this.ordered()) {
      try {
        await provider.send(message);
        this.failedAt.delete(provider.name);
        return { success: true, provider: provider.name };
      } catch (error) {
        this.failedAt.set(provider.name, this.now());
        failed.push(provider.name);
        // Provider errors can echo addresses; log only the provider and the message
        this.log(`[email] ${provider.name} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { success: false, provider: 'none', error: `all providers failed (${failed.join(', ')})` };
  }

  private ordered(): EmailProvider[] {
    const now = this.now();
    const recentlyFailed = (provider: EmailProvider) => {
      const at = this.failedAt.get(provider.name);
      return at !== undefined && now - at < this.cooldownMs;
    };
    return [...this.providers.filter((p) => !recentlyFailed(p)), ...this.providers.filter(recentlyFailed)];
  }
}
