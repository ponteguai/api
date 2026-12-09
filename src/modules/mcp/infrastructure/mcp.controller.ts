import { All, Controller, Inject, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { McpHttpGateway } from './mcp-http';

/**
 * The authenticated MCP endpoint and its RFC 9728 metadata. Both live OUTSIDE the `/v1` prefix (their URLs are fixed by the
 * OAuth discovery standard), take no Clerk session and no `x-tenant-id`: the only credential is the OAuth access token,
 * checked by the gateway. They answer 404 unless `MCP_ENABLED=true`. Documented in the README, not in the dashboard OpenAPI.
 */
@Controller()
export class McpController {
  constructor(@Inject(McpHttpGateway) private readonly gateway: McpHttpGateway) {}

  @All('mcp')
  async mcp(@Req() request: Request, @Res() response: Response): Promise<void> {
    await this.gateway.handleMcp(request, response);
  }

  @All('.well-known/oauth-protected-resource/mcp')
  metadata(@Req() request: Request, @Res() response: Response): void {
    this.gateway.handleMetadata(request, response);
  }
}
