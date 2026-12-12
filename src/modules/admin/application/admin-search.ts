import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import { isUuid } from '../../../shared/domain/validation';
import type { TenantStatus } from './admin';

export const ADMIN_SEARCH_KINDS = ['tenant', 'store', 'domain', 'member', 'order'] as const;
export type AdminSearchKind = (typeof ADMIN_SEARCH_KINDS)[number];

export const ADMIN_SEARCH_FIELDS = [
  'tenant_id',
  'tenant_name',
  'store_id',
  'store_slug',
  'store_former_slug',
  'store_name',
  'domain_hostname',
  'allowed_origin',
  'member_email',
  'member_name',
  'order_id',
] as const;
export type AdminSearchField = (typeof ADMIN_SEARCH_FIELDS)[number];

export const ADMIN_SEARCH_MIN_LENGTH = 2;
export const ADMIN_SEARCH_MAX_LENGTH = 100;
/** Results kept per kind: the search finds an owner, it is not a listing. */
export const ADMIN_SEARCH_LIMIT_PER_KIND = 20;

export type AdminSearchQuality = 'exact' | 'prefix' | 'partial';

/** One row found by the reader, before ranking. `key` identifies the entity within its kind (duplicates keep the best match). */
export interface AdminSearchHit {
  kind: AdminSearchKind;
  key: string;
  label: string;
  /** Extra context: the member's role, the domain's or order's status. */
  detail: string | null;
  field: AdminSearchField;
  value: string;
  tenant: { id: string; name: string; status: TenantStatus };
  store: { id: string; name: string; slug: string } | null;
}

export interface AdminSearchResult extends Omit<AdminSearchHit, 'key' | 'field' | 'value'> {
  matched: { field: AdminSearchField; value: string; exact: boolean };
}

export interface AdminSearchQuery {
  /** Trimmed, lower-cased text as typed. */
  term: string;
  /** The hostname when the text looks like a URL or a host (`https://loja.com.br/x` -> `loja.com.br`), else the term. */
  host: string;
  /** `ILIKE` pattern (`%term%`, wildcards escaped with `\`). */
  like: string;
  /** `ILIKE` pattern for hostnames and origins. */
  hostLike: string;
  /** Set when the text is a uuid: tenants, stores and orders are then matched by id too. */
  id: string | null;
}

/** Read side of the global search. Runs in the system scope; each kind returns at most `limit` rows, exact matches first. */
export interface AdminSearchReader {
  search(query: AdminSearchQuery, limit: number): Promise<AdminSearchHit[]>;
}

export const ADMIN_SEARCH_READER = Symbol('AdminSearchReader');

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`);

/** `https://Loja.com.br:443/path?x` -> `loja.com.br`; anything that is not URL-like is returned as is. */
export function hostOf(term: string): string {
  const withoutScheme = term.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const host = withoutScheme.split(/[/?#]/, 1)[0]!.replace(/:\d+$/, '').replace(/\.$/, '');
  return host || term;
}

export function parseAdminSearchQuery(input: unknown): AdminSearchQuery {
  const raw = typeof input === 'string' ? input.trim().replace(/\s+/g, ' ') : '';
  if (raw.length < ADMIN_SEARCH_MIN_LENGTH || raw.length > ADMIN_SEARCH_MAX_LENGTH) {
    throw new ValidationError(`q must have ${ADMIN_SEARCH_MIN_LENGTH} to ${ADMIN_SEARCH_MAX_LENGTH} characters`);
  }
  const term = raw.toLowerCase();
  const host = hostOf(term);
  return { term, host, like: `%${escapeLike(term)}%`, hostLike: `%${escapeLike(host)}%`, id: isUuid(term) ? term : null };
}

const HOST_FIELDS: readonly AdminSearchField[] = ['domain_hostname', 'allowed_origin'];

export function matchQuality(hit: Pick<AdminSearchHit, 'field' | 'value'>, query: AdminSearchQuery): AdminSearchQuality {
  const value = hit.value.toLowerCase();
  const candidates = HOST_FIELDS.includes(hit.field) ? [query.term, query.host] : [query.term];
  const target = HOST_FIELDS.includes(hit.field) ? [value, hostOf(value)] : [value];
  if (target.some((item) => candidates.includes(item))) return 'exact';
  if (target.some((item) => candidates.some((candidate) => item.startsWith(candidate)))) return 'prefix';
  return 'partial';
}

const QUALITY_ORDER: Record<AdminSearchQuality, number> = { exact: 0, prefix: 1, partial: 2 };
const KIND_ORDER: Record<AdminSearchKind, number> = { tenant: 0, store: 1, domain: 2, member: 3, order: 4 };

/** Keeps the best match per entity, puts exact matches first (then prefix, then partial), and caps each kind. */
export function rankAdminSearch(hits: readonly AdminSearchHit[], query: AdminSearchQuery, limitPerKind = ADMIN_SEARCH_LIMIT_PER_KIND): AdminSearchResult[] {
  const best = new Map<string, { hit: AdminSearchHit; quality: AdminSearchQuality }>();
  for (const hit of hits) {
    const quality = matchQuality(hit, query);
    const id = `${hit.kind}:${hit.key}`;
    const current = best.get(id);
    if (!current || QUALITY_ORDER[quality] < QUALITY_ORDER[current.quality]) best.set(id, { hit, quality });
  }
  const sorted = [...best.values()].sort(
    (a, b) =>
      QUALITY_ORDER[a.quality] - QUALITY_ORDER[b.quality] ||
      KIND_ORDER[a.hit.kind] - KIND_ORDER[b.hit.kind] ||
      a.hit.label.localeCompare(b.hit.label, 'pt-BR') ||
      a.hit.key.localeCompare(b.hit.key),
  );
  const perKind = new Map<AdminSearchKind, number>();
  const results: AdminSearchResult[] = [];
  for (const { hit, quality } of sorted) {
    const count = perKind.get(hit.kind) ?? 0;
    if (count >= limitPerKind) continue;
    perKind.set(hit.kind, count + 1);
    results.push({
      kind: hit.kind,
      label: hit.label,
      detail: hit.detail,
      tenant: hit.tenant,
      store: hit.store,
      matched: { field: hit.field, value: hit.value, exact: quality === 'exact' },
    });
  }
  return results;
}

/** Support's "who owns this?": tenants, stores (current and former slugs), domains and allowed origins, members, ids. */
export class SearchAdmin {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AdminSearchReader,
  ) {}

  async execute(input: { q?: unknown }): Promise<{ query: string; results: AdminSearchResult[] }> {
    const query = parseAdminSearchQuery(input.q);
    const hits = await this.runner.runAsSystem(() => this.reader.search(query, ADMIN_SEARCH_LIMIT_PER_KIND));
    return { query: query.term, results: rankAdminSearch(hits, query) };
  }
}
