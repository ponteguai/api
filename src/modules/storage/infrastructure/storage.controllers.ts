import { Body, Controller, Get, Header, HttpCode, Inject, Options, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { NotFoundError, UnauthenticatedError, ValidationError } from '../../../shared/domain/errors';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { STORAGE_PORT, type StoragePort } from '../application/ports';
import { CreateStoreUpload } from '../application/use-cases';
import { matchesImageSignature, parseObjectKey, type ImageContentType } from '../domain/upload-policy';
import { LocalStorage } from './local-storage';

export const uploadRequestBody = z
  .object({
    contentType: z.string(),
    sizeBytes: z.number(),
    purpose: z.enum(['product', 'logo', 'banner']),
  })
  .strict();

@Controller('stores/:storeId/uploads')
@UseGuards(TenantAccessGuard)
export class StoreUploadsController {
  constructor(@Inject(CreateStoreUpload) private readonly createUpload: CreateStoreUpload) {}

  // Returns a ticket: the browser then PUTs the file straight to `uploadUrl` with the given headers
  @Post()
  @Header('Cache-Control', 'no-store')
  @Permission('catalog:write')
  create(@TenantId() tenantId: string, @Param('storeId') storeId: string, @Body() body: unknown) {
    return this.createUpload.execute(tenantId, storeId, parseInput(uploadRequestBody, body));
  }
}

const grantQuery = z.object({ expires: z.coerce.number().int(), maxBytes: z.coerce.number().int().positive(), sig: z.string().max(200) });

/**
 * Development storage endpoints (STORAGE_PROVIDER=local, never in production): the signed upload target and the public
 * file route. When another provider is active these routes answer 404.
 */
@Controller('dev-uploads')
export class LocalUploadsController {
  private readonly local: LocalStorage | null;

  constructor(@Inject(STORAGE_PORT) storage: StoragePort | null) {
    this.local = storage instanceof LocalStorage ? storage : null;
  }

  @Options('*key')
  @HttpCode(204)
  preflight(@Res({ passthrough: true }) response: Response): void {
    this.requireLocal();
    this.cors(response);
    response.setHeader('Access-Control-Allow-Methods', 'PUT, GET, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Cache-Control, x-upsert');
  }

  @Put('*key')
  @HttpCode(204)
  async upload(@Req() request: Request, @Query() query: unknown, @Res({ passthrough: true }) response: Response): Promise<void> {
    const local = this.requireLocal();
    this.cors(response);
    const key = this.keyOf(request);
    const parsed = parseObjectKey(key);
    if (!parsed) throw new NotFoundError('Upload');
    const grant = parseInput(grantQuery, query);
    const contentType = (request.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!local.verifyGrant({ key, contentType, maxBytes: grant.maxBytes, expires: grant.expires, signature: grant.sig })) {
      throw new UnauthenticatedError('Upload link is invalid or expired');
    }
    const declared = Number(request.header('content-length'));
    if (Number.isFinite(declared) && declared > grant.maxBytes) throw new ValidationError(`images can have at most ${grant.maxBytes} bytes`);

    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of request) {
      const part = chunk as Buffer;
      received += part.length;
      if (received > grant.maxBytes) throw new ValidationError(`images can have at most ${grant.maxBytes} bytes`);
      chunks.push(part);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length === 0) throw new ValidationError('empty upload');
    if (!matchesImageSignature(parsed.contentType, bytes)) throw new ValidationError('the file content does not match its declared image type');
    await local.write(key, bytes);
  }

  @Get('*key')
  async serve(@Req() request: Request, @Res() response: Response): Promise<void> {
    const local = this.requireLocal();
    this.cors(response);
    const file = await local.read(this.keyOf(request));
    if (!file) throw new NotFoundError('File');
    const contentType: ImageContentType = file.contentType;
    response
      .status(200)
      .setHeader('Content-Type', contentType)
      .setHeader('X-Content-Type-Options', 'nosniff')
      .setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
      .setHeader('Cache-Control', 'public, max-age=300')
      .setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
      .send(file.bytes);
  }

  private requireLocal(): LocalStorage {
    if (!this.local) throw new NotFoundError('Route');
    return this.local;
  }

  private cors(response: Response): void {
    // The signed URL is the credential; the file route is public by design
    response.setHeader('Access-Control-Allow-Origin', '*');
  }

  private keyOf(request: Request): string {
    const prefix = '/dev-uploads/';
    const index = request.path.indexOf(prefix);
    let raw = index === -1 ? '' : request.path.slice(index + prefix.length);
    try {
      raw = decodeURIComponent(raw);
    } catch {
      throw new NotFoundError('Upload');
    }
    return raw;
  }
}
