import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeClerkUser {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  /** Writable only with the Backend API or the Dashboard: the only place the platform admin role is read from. */
  publicMetadata: Record<string, unknown>;
  /** Editable by the user from the browser: never trusted. */
  unsafeMetadata: Record<string, unknown>;
}

export interface RecordedClerkRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface Scripted {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Delay before answering, e.g. to exercise the 3 s lookup timeout. */
  delayMs?: number;
}

/**
 * A fake of the Clerk Backend API endpoints the platform uses, for adapter/integration tests and for pointing an e2e
 * stack at it (the adapter's `apiUrl` option, or the e2e fetch redirect; same pattern as FakeVercel):
 *
 *   GET /v1/users/:id   Authorization: Bearer <CLERK_SECRET_KEY>   ->  200 application/json, the user object
 *   GET /v1/users?limit=1                                           ->  200 { data: [user], total_count } (the doctor's probe)
 *
 * Unknown user: 404 `{ errors: [{ code: 'resource_not_found', ... }] }`; wrong secret: 401. The response must carry
 * `Content-Type: application/json` exactly, and `object: "user"` (@clerk/backend deserializes by it); metadata keys are
 * snake_case (`public_metadata`, `unsafe_metadata`). Make a user a platform admin with `publicMetadata: { role: 'admin' }`.
 * `script` serves one-off faults (500, 429, a slow answer) to the next request whose "METHOD /path-prefix" matches.
 */
export class FakeClerk {
  readonly requests: RecordedClerkRequest[] = [];
  readonly users = new Map<string, FakeClerkUser>();
  readonly script = new Map<string, Scripted[]>();
  /** When set, any other bearer token is answered with 401. */
  validSecret: string | undefined;
  private server: Server | undefined;

  addUser(id: string, fields: Partial<Omit<FakeClerkUser, 'id'>> = {}): FakeClerkUser {
    const user: FakeClerkUser = { id, email: `${id}@example.com`, firstName: 'Test', lastName: 'User', publicMetadata: {}, unsafeMetadata: {}, ...fields };
    this.users.set(id, user);
    return user;
  }

  makeAdmin(id: string): FakeClerkUser {
    const user = this.users.get(id) ?? this.addUser(id);
    user.publicMetadata = { ...user.publicMetadata, role: 'admin' };
    return user;
  }

  /** `port` 0 (the default) picks a free one; the e2e stack needs a fixed port. */
  async start(port = 0): Promise<string> {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => {
        response.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private json(user: FakeClerkUser): unknown {
    return {
      object: 'user',
      id: user.id,
      external_id: null,
      first_name: user.firstName,
      last_name: user.lastName,
      image_url: '',
      has_image: false,
      primary_email_address_id: `idn_${user.id}`,
      primary_phone_number_id: null,
      primary_web3_wallet_id: null,
      username: null,
      email_addresses: [
        { object: 'email_address', id: `idn_${user.id}`, email_address: user.email, verification: { status: 'verified', strategy: 'email_code', attempts: null, expire_at: null }, linked_to: [] },
      ],
      phone_numbers: [],
      web3_wallets: [],
      passkeys: [],
      password_enabled: false,
      two_factor_enabled: false,
      totp_enabled: false,
      backup_code_enabled: false,
      mfa_enabled_at: null,
      mfa_disabled_at: null,
      external_accounts: [],
      saml_accounts: [],
      enterprise_accounts: [],
      public_metadata: user.publicMetadata,
      private_metadata: {},
      unsafe_metadata: user.unsafeMetadata,
      banned: false,
      locked: false,
      lockout_expires_in_seconds: null,
      verification_attempts_remaining: 100,
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
      last_sign_in_at: null,
      last_active_at: null,
      delete_self_enabled: true,
      create_organization_enabled: true,
      create_organizations_limit: null,
      legal_accepted_at: null,
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    request.resume();
    this.requests.push({ method, path: url.pathname, authorization: request.headers.authorization });

    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(body === undefined ? '' : JSON.stringify(body));
    };

    for (const [key, queue] of this.script) {
      const [scriptedMethod, prefix] = key.split(' ') as [string, string];
      if (scriptedMethod === method && url.pathname.startsWith(prefix) && queue.length > 0) {
        const next = queue.shift()!;
        if (next.delayMs) await new Promise((resolve) => setTimeout(resolve, next.delayMs));
        return send(next.status, next.body, next.headers);
      }
    }

    if (this.validSecret !== undefined && request.headers.authorization !== `Bearer ${this.validSecret}`) {
      return send(401, { errors: [{ code: 'authorization_invalid', message: 'Invalid secret key', long_message: 'Invalid secret key' }] });
    }
    if (method === 'GET' && url.pathname === '/v1/users') {
      const users = [...this.users.values()].slice(0, Number(url.searchParams.get('limit') ?? 10));
      return send(200, { data: users.map((user) => this.json(user)), total_count: this.users.size });
    }
    const match = /^\/v1\/users\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && match) {
      const user = this.users.get(decodeURIComponent(match[1]!));
      if (!user) return send(404, { errors: [{ code: 'resource_not_found', message: 'Not Found', long_message: 'Resource not found.' }] });
      return send(200, this.json(user));
    }
    return send(404, { errors: [{ code: 'resource_not_found', message: 'Not Found' }] });
  }
}
