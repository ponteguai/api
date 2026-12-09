// TEST-ONLY entrypoint for the MCP end-to-end run (see session.ts). It boots the real application module but swaps the Clerk
// OAuth verifier for one that accepts tokens signed with MCP_E2E_SECRET, so a script can act as an AI client without a Clerk
// account. It is not part of any build: `scripts/` is outside tsconfig.build.json and the Docker image, and nothing in the
// production code can select the fake verifier (no environment switch exists for it).
//
//   MCP_E2E_SECRET=... MCP_ENABLED=true MCP_RESOURCE_URL=http://localhost:3202/mcp PORT=3202 ... node --import tsx scripts/mcp-e2e/server.ts
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { MCP_TOKEN_VERIFIER } from '../../src/modules/mcp/application/ports';
import { FakeMcpTokenVerifier } from '../../src/modules/mcp/testing/fake-token-verifier';
import { loadEnv } from '../../src/shared/infrastructure/config/env';
import { AllExceptionsFilter } from '../../src/shared/infrastructure/http/all-exceptions.filter';
import { API_PREFIX, UNVERSIONED_ROUTES } from '../../src/shared/infrastructure/http/api-version';
import { applyRequestObservability } from '../../src/shared/infrastructure/observability/http-setup';
import { createLogger } from '../../src/shared/infrastructure/observability/logger';
import { MetricsService } from '../../src/shared/infrastructure/observability/metrics';

async function main(): Promise<void> {
  const secret = process.env.MCP_E2E_SECRET;
  if (!secret || secret.length < 16) throw new Error('MCP_E2E_SECRET (16+ characters) is required');
  const env = loadEnv();
  if (env.MCP_ENABLED !== 'true' || !env.MCP_RESOURCE_URL) throw new Error('this entrypoint only makes sense with MCP_ENABLED=true and MCP_RESOURCE_URL');

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MCP_TOKEN_VERIFIER)
    .useValue(new FakeMcpTokenVerifier(secret, env.MCP_RESOURCE_URL))
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: ['error', 'warn'], rawBody: true });
  app.setGlobalPrefix(API_PREFIX, { exclude: UNVERSIONED_ROUTES });
  applyRequestObservability(app, { logger: createLogger({ level: env.LOG_LEVEL, nodeEnv: env.NODE_ENV }), metrics: app.get(MetricsService) });
  app.useBodyParser('json', { limit: '256kb' });
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.listen(env.PORT);
  console.log(`mcp-e2e API listening on ${env.PORT}, MCP at ${env.MCP_RESOURCE_URL}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
