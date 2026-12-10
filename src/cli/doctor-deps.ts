import { lookup } from 'node:dns/promises';
import { createClerkClient } from '@clerk/backend';
import { Redis } from 'ioredis';
import nodemailer from 'nodemailer';
import { Client } from 'pg';
import Stripe from 'stripe';
import { createSecretVault } from '../shared/infrastructure/crypto/kek-factory';
import { listMigrationFiles } from '../shared/infrastructure/observability/health';
import type { DoctorDeps } from './doctor-checks';

/** The real world: network, database, SDKs. Everything here is read-only. */
export function realDeps(source: NodeJS.ProcessEnv = process.env): DoctorDeps {
  return {
    source,
    fetch,
    async connectDb(connectionString) {
      const client = new Client({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, application_name: 'ponteguai-doctor' });
      await client.connect();
      return {
        query: async <T extends Record<string, unknown>>(sql: string) => (await client.query(sql)).rows as T[],
        close: () => client.end(),
      };
    },
    async redisPing(url, timeouts) {
      const redis = new Redis(url, {
        connectTimeout: timeouts.connectMs,
        commandTimeout: timeouts.commandMs,
        maxRetriesPerRequest: 0,
        enableOfflineQueue: false,
        lazyConnect: true,
        retryStrategy: () => null,
      });
      redis.on('error', () => undefined); // surfaced through the rejected command instead
      try {
        // With the offline queue off, a command sent before the connection is ready is rejected: connect (TLS included) first
        await redis.connect();
        return await redis.ping();
      } finally {
        redis.disconnect();
      }
    },
    async smtpVerify(config) {
      const transport = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: { user: config.user, pass: config.pass },
        connectionTimeout: 5_000,
        greetingTimeout: 5_000,
        socketTimeout: 10_000,
      });
      try {
        await transport.verify();
      } finally {
        transport.close();
      }
    },
    stripe(secretKey) {
      const stripe = new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 0, appInfo: { name: 'ponteguai-doctor' } });
      return {
        async account() {
          await stripe.accounts.retrieveCurrent();
        },
        async price(id) {
          const price = await stripe.prices.retrieve(id);
          return {
            active: price.active,
            currency: price.currency,
            unit_amount: price.unit_amount,
            recurring: price.recurring ? { interval: price.recurring.interval, interval_count: price.recurring.interval_count } : null,
          };
        },
      };
    },
    async clerkProbe(secretKey) {
      await createClerkClient({ secretKey }).users.getUserList({ limit: 1 });
    },
    vault: (env) => createSecretVault(env),
    async resolveHost(hostname) {
      return (await lookup(hostname, { all: true })).map((entry) => entry.address);
    },
    migrationFiles: () => listMigrationFiles(),
  };
}
