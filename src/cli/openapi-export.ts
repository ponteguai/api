import 'reflect-metadata';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildAdminOpenApi } from '../modules/dashboard/infrastructure/admin-openapi';
import { buildPublicOpenApi } from '../modules/storefront/infrastructure/public-openapi';

/** Deterministic, commit-friendly output: no server URL (it depends on the deployment), stable key order, trailing newline. */
export function renderOpenApiFiles(): Record<string, string> {
  const render = (document: unknown) => `${JSON.stringify(document, null, 2)}\n`;
  return {
    'dashboard.json': render(buildAdminOpenApi(null)),
    'public.json': render(buildPublicOpenApi(null)),
  };
}

function main(): void {
  const check = process.argv.includes('--check');
  const directory = path.resolve(process.cwd(), 'openapi');
  const stale: string[] = [];

  for (const [name, content] of Object.entries(renderOpenApiFiles())) {
    const file = path.join(directory, name);
    if (check) {
      let current: string | null = null;
      try {
        current = readFileSync(file, 'utf8');
      } catch {
        current = null;
      }
      if (current?.replace(/\r\n/g, '\n') !== content) stale.push(`openapi/${name}`);
    } else {
      mkdirSync(directory, { recursive: true });
      writeFileSync(file, content, 'utf8');
      console.log(`wrote openapi/${name}`);
    }
  }

  if (stale.length > 0) {
    console.error(`${stale.join(', ')} ${stale.length > 1 ? 'are' : 'is'} out of date: run "pnpm openapi:export" and commit the result`);
    process.exit(1);
  }
  if (check) console.log('openapi/*.json are up to date');
}

if (require.main === module) main();
