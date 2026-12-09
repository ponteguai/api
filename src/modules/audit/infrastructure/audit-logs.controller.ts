import { Controller, Get, Header, Inject, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { ExportAuditLogs, ListAuditLogs, type StoredAuditLog } from '../application/audit';
import { auditLogsToCsv } from '../domain/csv';

export const auditLogsQuery = z.object({
  actor: z.string().max(100).optional(),
  actorType: z.string().max(20).optional(),
  action: z.string().max(80).optional(),
  entityType: z.string().max(40).optional(),
  entityId: z.string().max(100).optional(),
  storeId: z.string().max(36).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  limit: z.string().max(5).optional(),
  offset: z.string().max(9).optional(),
});

/** What the API shows of a stored entry: everything but the internal tenant column. */
export const toAuditLogView = ({ tenantId: _tenantId, ...row }: StoredAuditLog) => row;

@Controller('audit-logs')
@UseGuards(TenantAccessGuard)
@Permission('audit:read')
export class AuditLogsController {
  constructor(
    @Inject(ListAuditLogs) private readonly list: ListAuditLogs,
    @Inject(ExportAuditLogs) private readonly exportLogs: ExportAuditLogs,
  ) {}

  @Get()
  async index(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.list.execute(tenantId, parseInput(auditLogsQuery, query)).then((page) => ({ ...page, items: page.items.map(toAuditLogView) })));
  }

  // CSV of the matching entries (newest first, capped); the export itself is written to the audit log
  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async export(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    const { rows, truncated } = await this.exportLogs.execute(tenantId, parseInput(auditLogsQuery, { ...(query as object), limit: undefined, offset: undefined }));
    response.setHeader('Content-Disposition', 'attachment; filename="audit-log.csv"');
    response.setHeader('X-Export-Truncated', String(truncated));
    return auditLogsToCsv(rows);
  }
}
