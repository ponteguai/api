import { randomInt } from 'node:crypto';

export class ApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`${method} ${path} -> ${status} ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.name = 'ApiError';
  }
}

/** A fresh private address per call: the API throttles per client IP (it trusts one proxy hop in this stack). */
export const randomClientIp = (): string => `10.${randomInt(0, 256)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Do not send the bearer token / tenant header (public endpoints). */
  anonymous?: boolean;
}

/** Thin JSON client over the platform API (global prefix `/v1`; `/webhooks` and `/health` are unversioned). */
export class ApiClient {
  constructor(
    readonly baseUrl: string,
    private readonly token?: string,
    readonly tenantId?: string,
  ) {}

  withTenant(tenantId: string): ApiClient {
    return new ApiClient(this.baseUrl, this.token, tenantId);
  }

  async raw(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const versioned = /^\/(webhooks|health|internal)(\/|$)/.test(path) ? path : `/v1${path}`;
    const headers: Record<string, string> = { accept: 'application/json', 'x-forwarded-for': randomClientIp(), ...options.headers };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (!options.anonymous) {
      if (this.token) headers.authorization = `Bearer ${this.token}`;
      if (this.tenantId) headers['x-tenant-id'] = this.tenantId;
    }
    return fetch(`${this.baseUrl}${versioned}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
    });
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.raw(method, path, options);
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // keep the raw text
    }
    if (!response.ok) throw new ApiError(method, path, response.status, body);
    return body as T;
  }

  get = <T = unknown>(path: string, options?: RequestOptions) => this.request<T>('GET', path, options);
  post = <T = unknown>(path: string, body?: unknown, options?: RequestOptions) => this.request<T>('POST', path, { ...options, body });
  put = <T = unknown>(path: string, body?: unknown, options?: RequestOptions) => this.request<T>('PUT', path, { ...options, body });
  patch = <T = unknown>(path: string, body?: unknown, options?: RequestOptions) => this.request<T>('PATCH', path, { ...options, body });
  delete = <T = unknown>(path: string, options?: RequestOptions) => this.request<T>('DELETE', path, options);
}
