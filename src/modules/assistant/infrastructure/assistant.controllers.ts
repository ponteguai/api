import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { UnauthenticatedError } from '../../../shared/domain/errors';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { HandleEvolutionWebhook } from '../application/inbound-use-cases';
import {
  ApproveOrderRequest,
  ConnectChannel,
  CreateAgent,
  CreateChannel,
  DeleteAgent,
  DeleteChannel,
  GetConversationMessages,
  ListAgents,
  ListChannels,
  ListConversations,
  ListOrderRequests,
  RejectOrderRequest,
  SendStaffMessage,
  SetConversationStatus,
  UpdateAgent,
  UpdateChannel,
} from '../application/management-use-cases';

const agentBody = {
  name: z.string(),
  systemPrompt: z.string().optional(),
  model: z.string().nullable().optional(),
  temperature: z.number().optional(),
  enabledTools: z.array(z.string()).optional(),
  active: z.boolean().optional(),
};
export const createAgentBody = z.object(agentBody).strict();
export const updateAgentBody = z.object({ ...agentBody, name: z.string().optional() }).strict();

export const createChannelBody = z
  .object({
    storeId: z.string(),
    name: z.string(),
    integration: z.string(),
    agentId: z.string().nullable().optional(),
    cloud: z.object({ accessToken: z.string().min(10), phoneNumberId: z.string().min(3), businessId: z.string().optional() }).strict().optional(),
  })
  .strict();
export const updateChannelBody = z.object({ name: z.string().optional(), agentId: z.string().nullable().optional() }).strict();

export const pageQuery = z.object({
  status: z.string().optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});
export const staffMessageBody = z.object({ text: z.string() }).strict();
export const conversationStatusBody = z.object({ status: z.string() }).strict();
export const approveOrderRequestBody = z.object({ unitPricesCents: z.array(z.number()), notifyCustomer: z.boolean().optional() }).strict();

@Controller('agents')
@UseGuards(TenantAccessGuard)
export class AgentsController {
  constructor(
    @Inject(ListAgents) private readonly list: ListAgents,
    @Inject(CreateAgent) private readonly create: CreateAgent,
    @Inject(UpdateAgent) private readonly update: UpdateAgent,
    @Inject(DeleteAgent) private readonly remove: DeleteAgent,
  ) {}

  @Get()
  agents(@TenantId() tenantId: string) {
    return this.list.execute(tenantId);
  }

  @Post()
  @Permission('channels:manage')
  add(@TenantId() tenantId: string, @Body() body: unknown) {
    return this.create.execute(tenantId, parseInput(createAgentBody, body));
  }

  @Patch(':agentId')
  @Permission('channels:manage')
  edit(@TenantId() tenantId: string, @Param('agentId') agentId: string, @Body() body: unknown) {
    return this.update.execute(tenantId, agentId, parseInput(updateAgentBody, body));
  }

  @Delete(':agentId')
  @HttpCode(204)
  @Permission('channels:manage')
  async delete(@TenantId() tenantId: string, @Param('agentId') agentId: string) {
    await this.remove.execute(tenantId, agentId);
  }
}

@Controller('channels')
@UseGuards(TenantAccessGuard)
export class ChannelsController {
  constructor(
    @Inject(ListChannels) private readonly list: ListChannels,
    @Inject(CreateChannel) private readonly create: CreateChannel,
    @Inject(UpdateChannel) private readonly update: UpdateChannel,
    @Inject(ConnectChannel) private readonly connectChannel: ConnectChannel,
    @Inject(DeleteChannel) private readonly remove: DeleteChannel,
  ) {}

  @Get()
  channels(@TenantId() tenantId: string) {
    return this.list.execute(tenantId);
  }

  // Returns the QR code (Baileys) once; scan it from WhatsApp > Linked devices
  @Post()
  @Permission('channels:manage')
  add(@TenantId() tenantId: string, @Body() body: unknown) {
    return this.create.execute(tenantId, parseInput(createChannelBody, body));
  }

  @Patch(':channelId')
  @Permission('channels:manage')
  edit(@TenantId() tenantId: string, @Param('channelId') channelId: string, @Body() body: unknown) {
    return this.update.execute(tenantId, channelId, parseInput(updateChannelBody, body));
  }

  @Post(':channelId/connect')
  @HttpCode(200)
  @Permission('channels:manage')
  connect(@TenantId() tenantId: string, @Param('channelId') channelId: string) {
    return this.connectChannel.execute(tenantId, channelId);
  }

  @Delete(':channelId')
  @HttpCode(204)
  @Permission('channels:manage')
  async delete(@TenantId() tenantId: string, @Param('channelId') channelId: string) {
    await this.remove.execute(tenantId, channelId);
  }
}

@Controller('conversations')
@UseGuards(TenantAccessGuard)
export class ConversationsController {
  constructor(
    @Inject(ListConversations) private readonly list: ListConversations,
    @Inject(GetConversationMessages) private readonly messages: GetConversationMessages,
    @Inject(SendStaffMessage) private readonly send: SendStaffMessage,
    @Inject(SetConversationStatus) private readonly setStatus: SetConversationStatus,
  ) {}

  @Get()
  async conversations(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.list.execute(tenantId, parseInput(pageQuery, query)));
  }

  @Get(':conversationId/messages')
  history(@TenantId() tenantId: string, @Param('conversationId') conversationId: string, @Query('limit') limit?: string) {
    return this.messages.execute(tenantId, conversationId, limit ? Number(limit) : undefined);
  }

  // Answering as a person takes the conversation over from the agent
  @Post(':conversationId/messages')
  @Permission('conversations:write')
  reply(@TenantId() tenantId: string, @Param('conversationId') conversationId: string, @Body() body: unknown) {
    return this.send.execute(tenantId, conversationId, parseInput(staffMessageBody, body).text);
  }

  @Patch(':conversationId')
  @HttpCode(204)
  @Permission('conversations:write')
  async status(@TenantId() tenantId: string, @Param('conversationId') conversationId: string, @Body() body: unknown) {
    await this.setStatus.execute(tenantId, conversationId, parseInput(conversationStatusBody, body).status);
  }
}

@Controller('order-requests')
@UseGuards(TenantAccessGuard)
export class OrderRequestsController {
  constructor(
    @Inject(ListOrderRequests) private readonly list: ListOrderRequests,
    @Inject(ApproveOrderRequest) private readonly approve: ApproveOrderRequest,
    @Inject(RejectOrderRequest) private readonly reject: RejectOrderRequest,
  ) {}

  @Get()
  async requests(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.list.execute(tenantId, parseInput(pageQuery, query)));
  }

  @Post(':requestId/approve')
  @Permission('orders:write')
  accept(@TenantId() tenantId: string, @Param('requestId') requestId: string, @Body() body: unknown) {
    return this.approve.execute(tenantId, requestId, parseInput(approveOrderRequestBody, body));
  }

  @Post(':requestId/reject')
  @HttpCode(204)
  @Permission('orders:write')
  async decline(@TenantId() tenantId: string, @Param('requestId') requestId: string) {
    await this.reject.execute(tenantId, requestId);
  }
}

@Controller('webhooks/evolution')
export class EvolutionWebhookController {
  constructor(@Inject(HandleEvolutionWebhook) private readonly handler: HandleEvolutionWebhook) {}

  @Post(':channelId')
  @HttpCode(200)
  async receive(@Param('channelId') channelId: string, @Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    if (!authorization?.startsWith('Bearer ')) throw new UnauthenticatedError('Invalid webhook credentials');
    const outcome = await this.handler.execute({ channelId, secret: authorization.slice('Bearer '.length).trim(), payload: body });
    return { received: true, handled: outcome.handled };
  }
}
