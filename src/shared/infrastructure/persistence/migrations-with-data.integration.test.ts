import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';

/**
 * A migration that changes data on a table with FORCE ROW LEVEL SECURITY only works in production when it relaxes the
 * policy itself: the production migration role is a plain table owner, which the forced policy still applies to (it has no
 * tenant scope, so it sees no row). CI and local databases migrate as a superuser, which bypasses RLS and hides the problem.
 * This test migrates a scratch database to 0008 as a superuser, fills it with stores, hands the tables to a role that does
 * not bypass RLS and runs 0009 as that role, like production does.
 */
const adminUrl = process.env.DATABASE_MIGRATION_URL;
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

function urlFor(database: string, role?: { name: string; password: string }): string {
  const url = new URL(adminUrl!);
  url.pathname = '/' + database;
  if (role) {
    url.username = role.name;
    url.password = role.password;
  }
  return url.toString();
}

describe('migration 0009 on a database that already has stores (owner without RLS bypass)', { skip: adminUrl ? false : 'DATABASE_MIGRATION_URL is not set' }, () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const database = `mig_${suffix}`;
  const role = { name: `mig_owner_${suffix}`, password: 'mig_owner' };
  let admin: Client;
  let skipReason: string | null = null;

  before(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    const runtimeRole = await admin.query("select 1 from pg_roles where rolname = 'platform_app'");
    if (runtimeRole.rowCount === 0) {
      skipReason = 'the runtime role platform_app does not exist (create it as docker/initdb/01-roles.sql does)';
      return;
    }
    await admin.query(`create database ${database}`);
    await admin.query(`create role ${role.name} login nosuperuser nobypassrls password '${role.password}'`);
  });

  after(async () => {
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.query(`drop role if exists ${role.name}`);
    await admin.end();
  });

  it('moves the first origin to the main address and keeps the next ones, even though the migration role is subject to RLS', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith('.sql')).sort();
    const before0009 = files.filter((file) => file < '0009');
    const migration0009 = files.find((file) => file.startsWith('0009_'));
    assert.ok(migration0009, 'migration 0009 exists');

    const owner = new Client({ connectionString: urlFor(database) });
    await owner.connect();
    try {
      // What migrate.ts sets up before the first file (0001 comments on this table)
      await owner.query('create schema if not exists migrations');
      await owner.query('create table if not exists migrations.applied (name text primary key, applied_at timestamptz not null default now())');
      for (const file of before0009) {
        await owner.query('begin');
        await owner.query(await readFile(path.join(MIGRATIONS_DIR, file), 'utf8'));
        await owner.query('commit');
      }

      // As a superuser, which bypasses RLS: the way a seeded database gets its rows
      const tenant = (await owner.query<{ id: string }>("insert into tenants (name) values ('Loja Teste') returning id")).rows[0]!.id;
      const origins = ['https://a.example.com', 'https://b.example.com', 'https://c.example.com', 'https://d.example.com'];
      await owner.query('insert into stores (tenant_id, name, slug, allowed_origins) values ($1, $2, $3, $4)', [tenant, 'Com origens', 'com-origens', origins]);
      await owner.query('insert into stores (tenant_id, name, slug, allowed_origins) values ($1, $2, $3, $4)', [tenant, 'Uma origem', 'uma-origem', ['https://solo.example.com']]);
      await owner.query("insert into stores (tenant_id, name, slug) values ($1, 'Sem origens', 'sem-origens')", [tenant]);

      // Production's migration role: owns the tables, is not a superuser and does not bypass RLS
      await owner.query(`grant usage, create on schema public to ${role.name}`);
      await owner.query(`
        do $$
        declare r record;
        begin
          for r in select tablename from pg_tables where schemaname = 'public' loop
            execute format('alter table %I owner to ${role.name}', r.tablename);
          end loop;
        end $$`);
    } finally {
      await owner.end();
    }

    const migrator = new Client({ connectionString: urlFor(database, role) });
    await migrator.connect();
    try {
      await migrator.query('begin');
      await migrator.query(await readFile(path.join(MIGRATIONS_DIR, migration0009), 'utf8'));
      await migrator.query('commit');
    } finally {
      await migrator.end();
    }

    const check = new Client({ connectionString: urlFor(database) });
    await check.connect();
    try {
      const rows = (await check.query<{ slug: string; external_frontend_url: string | null; allowed_origins: string[] }>('select slug, external_frontend_url, allowed_origins from stores order by slug')).rows;
      assert.deepEqual(rows, [
        { slug: 'com-origens', external_frontend_url: 'https://a.example.com', allowed_origins: ['https://b.example.com', 'https://c.example.com', 'https://d.example.com'] },
        { slug: 'sem-origens', external_frontend_url: null, allowed_origins: [] },
        { slug: 'uma-origem', external_frontend_url: 'https://solo.example.com', allowed_origins: [] },
      ]);
      const forced = await check.query<{ relforcerowsecurity: boolean }>("select relforcerowsecurity from pg_class where relname = 'stores'");
      assert.equal(forced.rows[0]!.relforcerowsecurity, true, 'the policy is forced again after the data change');
    } finally {
      await check.end();
    }
  });
});
