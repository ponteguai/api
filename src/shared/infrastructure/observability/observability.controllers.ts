import { createHash, timingSafeEqual } from 'node:crypto';
import { Controller, Get, Header, Headers, Inject, NotFoundException, Res } from '@nestjs/common';
import type { Response } from 'express';
import { UnauthenticatedError } from '../../domain/errors';
import { ENV, type Env } from '../config/env';
import { ReadinessService } from './health';
import { MetricsService } from './metrics';

@Controller('health')
export class HealthController {
  constructor(@Inject(ReadinessService) private readonly readiness: ReadinessService) {}

  /** The process is up. Never touches dependencies: a database outage must not make the orchestrator restart the API. */
  @Get()
  @Header('Cache-Control', 'no-store')
  alias() {
    return { status: 'ok' };
  }

  @Get('live')
  @Header('Cache-Control', 'no-store')
  live() {
    return { status: 'ok' };
  }

  /** Can this instance serve traffic: database, Redis (when configured), migrations. 503 when not. */
  @Get('ready')
  @Header('Cache-Control', 'no-store')
  async ready(@Res({ passthrough: true }) response: Response) {
    const report = await this.readiness.check();
    response.status(report.ready ? 200 : 503);
    return { status: report.ready ? 'ready' : 'not_ready', checks: report.checks };
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest();

@Controller('metrics')
export class MetricsController {
  constructor(
    @Inject(MetricsService) private readonly metrics: MetricsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Prometheus scrape endpoint. Disabled (404) without METRICS_TOKEN; otherwise needs `Authorization: Bearer <token>`. */
  @Get()
  async scrape(@Headers('authorization') authorization: string | undefined, @Res({ passthrough: true }) response: Response): Promise<string> {
    const expected = this.env.METRICS_TOKEN;
    if (!expected) throw new NotFoundException();
    const supplied = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
    // Hashing first makes the comparison constant-time regardless of the supplied length
    if (!supplied || !timingSafeEqual(digest(supplied), digest(expected))) throw new UnauthenticatedError('Invalid metrics token');
    response.setHeader('Content-Type', this.metrics.contentType);
    response.setHeader('Cache-Control', 'no-store');
    return this.metrics.render();
  }
}
