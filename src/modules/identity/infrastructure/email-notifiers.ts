import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { StaffAlert, StaffAlerts } from '../../../shared/application/staff-alerts.port';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { renderStaffAlert, renderTeamInvitation } from '../../../shared/domain/email-templates';
import type { TenantRepository } from '../../tenancy/application/ports';
import type { MembershipRepository, TeamNotifier } from '../application/ports';

const MAX_ALERT_RECIPIENTS = 10;

type Log = (message: string, error?: unknown) => void;
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** E-mails an invitation link. Without APP_URL there is no page to link to, so nothing is sent. */
export class EmailTeamNotifier implements TeamNotifier {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly tenants: TenantRepository,
    private readonly memberships: MembershipRepository,
    private readonly sender: EmailSender,
    private readonly appUrl: string | null,
    private readonly log: Log,
  ) {}

  async invitationCreated(info: Parameters<TeamNotifier['invitationCreated']>[0]): Promise<void> {
    if (!this.appUrl) return;
    try {
      const { tenantName, inviterName, inviterEmail } = await this.runner.run(info.tenantId, async () => {
        const members = await this.memberships.list();
        const inviter = members.find((member) => member.userId === info.inviterUserId);
        return {
          tenantName: (await this.tenants.findName(info.tenantId)) ?? 'a equipe',
          inviterName: inviter?.name ?? null,
          inviterEmail: inviter?.email ?? null,
        };
      });
      const email = renderTeamInvitation({
        tenantName,
        inviterName,
        role: info.role,
        acceptUrl: `${this.appUrl}/invite?token=${encodeURIComponent(info.token)}`,
        expiresAt: info.expiresAt,
      });
      // A reply to the invitation should reach the person who sent it
      const result = await this.sender.send({ to: info.email, ...email, ...(inviterEmail ? { replyTo: inviterEmail } : {}) });
      if (!result.success) this.log(`invitation e-mail not delivered: ${result.error}`);
    } catch (error) {
      this.log(`invitation e-mail failed: ${describe(error)}`);
    }
  }
}

/** E-mails each owner and admin of a tenant separately, so recipients do not see each other's addresses. */
export class EmailStaffAlerts implements StaffAlerts {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly memberships: MembershipRepository,
    private readonly sender: EmailSender,
    private readonly appUrl: string | null,
    private readonly log: Log,
  ) {}

  async notify(tenantId: string, alert: StaffAlert): Promise<void> {
    try {
      const members = await this.runner.run(tenantId, () => this.memberships.list());
      const recipients = members
        .filter((member) => (member.role === 'owner' || member.role === 'admin') && member.email)
        .slice(0, MAX_ALERT_RECIPIENTS)
        .map((member) => member.email as string);
      if (recipients.length === 0) return;

      const email = renderStaffAlert({
        title: alert.title,
        lines: alert.lines,
        actionUrl: this.appUrl && alert.actionPath ? `${this.appUrl}${alert.actionPath}` : null,
        actionLabel: alert.actionLabel,
      });
      const results = await Promise.all(recipients.map((to) => this.sender.send({ to, ...email })));
      const failed = results.filter((result) => !result.success).length;
      if (failed > 0) this.log(`staff alert not delivered to ${failed} of ${results.length} recipients`);
    } catch (error) {
      this.log(`staff alert failed: ${describe(error)}`);
    }
  }
}
