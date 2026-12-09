// Throwaway PostgreSQL for machines without Docker. Run by `stack:up` as a detached process:
//   node --import tsx stack/embedded-pg.ts <port> <dataDir> <pgInstallDir>
// `embedded-postgres` and `pg` are resolved from <pgInstallDir> (npm install embedded-postgres pg), not from this repo.
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [portArg, dataDir, installDir] = process.argv.slice(2);
if (!portArg || !dataDir || !installDir) throw new Error('usage: embedded-pg.ts <port> <dataDir> <installDir>');

const resolver = createRequire(join(installDir, 'noop.js'));
const { default: EmbeddedPostgres } = (await import(pathToFileURL(resolver.resolve('embedded-postgres')).href)) as {
  default: new (options: Record<string, unknown>) => {
    initialise(): Promise<void>;
    start(): Promise<void>;
    stop(): Promise<void>;
    createDatabase(name: string): Promise<void>;
  };
};

rmSync(dataDir, { recursive: true, force: true });
const server = new EmbeddedPostgres({ databaseDir: dataDir, user: 'platform_owner', password: 'platform_owner', port: Number(portArg), persistent: false });
await server.initialise();
await server.start();
await server.createDatabase('platform');
console.log('PG CREATED');

const shutdown = async () => {
  await server.stop().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
setInterval(() => undefined, 1 << 30);
