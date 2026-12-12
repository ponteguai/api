import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AdminRateLimitGuard } from '../../../shared/infrastructure/http/rate-limit';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import {
  CreateAnnouncement,
  GetAnnouncement,
  ListAnnouncements,
  PreviewAnnouncement,
  SendAnnouncement,
  SendTestAnnouncement,
  UpdateAnnouncement,
} from '../../announcements/application/announcement-use-cases';
import { createAnnouncementSchema, sendAnnouncementSchema, updateAnnouncementSchema } from '../../announcements/domain/announcement';
import { parseIdempotencyKey } from '../../billing/application/plan-admin-use-cases';
import type { User } from '../../identity/domain/identity';
import { CurrentUser } from '../../identity/infrastructure/auth-context';
import { PlatformAdminGuard } from './platform-admin.guard';

export const announcementsQuery = z.object({ status: z.string().max(20).optional(), limit: z.string().max(5).optional(), offset: z.string().max(9).optional() });
export const createAnnouncementBody = createAnnouncementSchema;
export const updateAnnouncementBody = updateAnnouncementSchema;
export const sendAnnouncementBody = sendAnnouncementSchema;

/** Service notices (maintenance, new prices) e-mailed to the companies' owners. Drafts are edited, previewed, tested, then sent once. */
@Controller('admin/announcements')
@UseGuards(AdminRateLimitGuard, PlatformAdminGuard)
export class AdminAnnouncementsController {
  constructor(
    @Inject(ListAnnouncements) private readonly list: ListAnnouncements,
    @Inject(GetAnnouncement) private readonly get: GetAnnouncement,
    @Inject(CreateAnnouncement) private readonly create: CreateAnnouncement,
    @Inject(UpdateAnnouncement) private readonly update: UpdateAnnouncement,
    @Inject(PreviewAnnouncement) private readonly preview: PreviewAnnouncement,
    @Inject(SendTestAnnouncement) private readonly sendTest: SendTestAnnouncement,
    @Inject(SendAnnouncement) private readonly send: SendAnnouncement,
  ) {}

  @Get()
  async listAnnouncements(@Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.list.execute(parseInput(announcementsQuery, query)));
  }

  @Get(':announcementId')
  getAnnouncement(@Param('announcementId') announcementId: string) {
    return this.get.execute(announcementId);
  }

  @Post()
  @HttpCode(201)
  async createAnnouncement(
    @Body() body: unknown,
    @CurrentUser() admin: User,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.create.execute(parseInput(createAnnouncementBody, body), admin.clerkUserId, parseIdempotencyKey(idempotencyKey));
    if (result.replayed) response.setHeader('Idempotent-Replayed', 'true');
    return result.announcement;
  }

  @Patch(':announcementId')
  updateAnnouncement(@Param('announcementId') announcementId: string, @Body() body: unknown) {
    return this.update.execute(announcementId, parseInput(updateAnnouncementBody, body));
  }

  @Post(':announcementId/preview')
  @HttpCode(200)
  previewAnnouncement(@Param('announcementId') announcementId: string) {
    return this.preview.execute(announcementId);
  }

  @Post(':announcementId/test')
  @HttpCode(200)
  testAnnouncement(@Param('announcementId') announcementId: string, @CurrentUser() admin: User) {
    return this.sendTest.execute(announcementId, admin);
  }

  @Post(':announcementId/send')
  @HttpCode(200)
  async sendAnnouncement(@Param('announcementId') announcementId: string, @CurrentUser() admin: User, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const result = await this.send.execute(announcementId, admin.clerkUserId, parseInput(sendAnnouncementBody, body));
    if (result.replayed) response.setHeader('Idempotent-Replayed', 'true');
    return result.announcement;
  }
}
