import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { databaseProbe, listMigrationFiles, migrationsProbe, ReadinessService } from './health';

const url = process.env.TEST_DATABASE_URL;

describe('readiness against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  before(() => {
    pool = new Pool({ connectionString: url, max: 2 });
  });
  after(() => pool.end());

  it('is ready as the runtime role: it can reach the database and read which migrations were applied', async () => {
    const files = listMigrationFiles();
    assert.ok(files.length >= 14 && files.includes('0014_migrations_readable.sql'));
    const report = await new ReadinessService([databaseProbe(pool), migrationsProbe(pool, files)], 15_000).check();
    assert.equal(report.ready, true, JSON.stringify(report));
    assert.equal(report.checks.migrations!.detail, `applied ${files.length}/${files.length}`);
  });

  it('reports pending migrations when the code is ahead of the schema', async () => {
    const report = await new ReadinessService([migrationsProbe(pool, [...listMigrationFiles(), '9999_not_applied_yet.sql'])], 15_000).check();
    assert.equal(report.ready, false);
    assert.equal(report.checks.migrations!.detail, 'pending-1');
  });
});
