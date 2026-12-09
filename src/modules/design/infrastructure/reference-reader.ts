import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { GatewayError, ValidationError } from '../../../shared/domain/errors';
import type { ReferenceInfo, ReferenceReader } from '../application/ports';

const MAX_HTML_BYTES = 1_500_000;
const MAX_IMAGE_BYTES = 2_500_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8_000;
const SOCIAL_HOSTS = /(^|\.)(instagram\.com|facebook\.com|fb\.com|tiktok\.com)$/i;

// ---------------------------------------------------------------- address guard

function ipv4Parts(address: string): number[] | null {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function isPublicIpv4(address: string): boolean {
  const p = ipv4Parts(address);
  if (!p) return false;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // this-network, private, loopback, multicast/reserved
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local (cloud metadata lives here)
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  return true;
}

function isPublicIpv6(address: string): boolean {
  const value = address.toLowerCase().split('%')[0]!;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return isPublicIpv4(mapped[1]!);
  if (value === '::' || value === '::1') return false;
  const first = Number.parseInt(value.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return false; // unique local
  if ((first & 0xffc0) === 0xfe80) return false; // link-local
  if ((first & 0xff00) === 0xff00) return false; // multicast
  if (value.startsWith('64:ff9b:')) return false; // NAT64 can reach private IPv4 space
  if (value.startsWith('2001:db8:') || value.startsWith('2001:0:') || value.startsWith('2002:')) return false; // doc, Teredo, 6to4
  return true;
}

/** True only for addresses on the public internet. Everything else (private, loopback, link-local, metadata...) is refused. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? isPublicIpv4(address) : family === 6 ? isPublicIpv6(address) : false;
}

/** DNS lookup that refuses to resolve to a non-public address: the connection then uses the address that was checked. */
function guardedLookup(hostname: string, options: unknown, callback: (...args: unknown[]) => void): void {
  const wantsAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
  dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error);
    if (addresses.length === 0 || !addresses.every((entry) => isPublicAddress(entry.address))) {
      return callback(new Error('host resolves to a non-public address'));
    }
    return wantsAll ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

// ---------------------------------------------------------------- fetching

interface Fetched {
  status: number;
  contentType: string;
  body: Buffer;
  finalUrl: URL;
}

export interface ReaderOptions {
  /** Tests only: allows http and loopback so a local server can stand in for the internet. */
  allowLocalForTests?: boolean;
}

export class SafeReferenceReader implements ReferenceReader {
  constructor(private readonly options: ReaderOptions = {}) {}

  async read(rawUrl: string): Promise<ReferenceInfo> {
    const url = this.parseUrl(rawUrl);
    const notes: string[] = [];
    if (SOCIAL_HOSTS.test(url.hostname)) {
      notes.push('Redes sociais costumam bloquear a leitura automática: se o resultado vier incompleto, envie um print do perfil.');
    }

    let page: Fetched;
    try {
      page = await this.get(url, MAX_HTML_BYTES, 'text/html,application/xhtml+xml');
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      notes.push('Não foi possível abrir o endereço informado.');
      return { url: url.href, title: null, description: null, themeColor: null, colors: [], text: '', image: null, notes };
    }
    if (page.status >= 400 || !/html|xml/i.test(page.contentType)) {
      notes.push(`O endereço respondeu com ${page.status >= 400 ? `erro ${page.status}` : 'um conteúdo que não é uma página'}.`);
      return { url: url.href, title: null, description: null, themeColor: null, colors: [], text: '', image: null, notes };
    }

    const html = page.body.toString('utf8');
    const meta = readMeta(html);
    const info: ReferenceInfo = {
      url: page.finalUrl.href,
      title: meta.title,
      description: meta.description,
      themeColor: meta.themeColor,
      colors: extractColors(html, meta.themeColor),
      text: visibleText(html),
      image: null,
      notes,
    };

    if (meta.image) {
      try {
        const imageUrl = new URL(meta.image, page.finalUrl);
        const image = await this.get(imageUrl, MAX_IMAGE_BYTES, 'image/*');
        const mime = sniffImage(image.body);
        if (image.status < 400 && mime) info.image = { mimeType: mime, data: image.body };
      } catch {
        // the page text is still useful without its image
      }
    }
    if (!info.title && !info.description && !info.text && !info.image) {
      notes.push('Não encontramos conteúdo útil nessa página (pode exigir login). Envie um print como referência.');
    }
    return info;
  }

  private parseUrl(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new ValidationError('referenceUrl must be a valid URL');
    }
    const local = this.options.allowLocalForTests === true;
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new ValidationError('referenceUrl must use https');
    if (url.username || url.password) throw new ValidationError('referenceUrl must not contain credentials');
    if (!local && url.port && url.port !== '443') throw new ValidationError('referenceUrl must use the default https port');
    if (!local && isIP(url.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(url.hostname.replace(/^\[|\]$/g, ''))) {
      throw new ValidationError('referenceUrl must point to a public website');
    }
    return url;
  }

  private async get(start: URL, maxBytes: number, accept: string): Promise<Fetched> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.once(url, maxBytes, accept);
      if (response.status >= 300 && response.status < 400 && response.location) {
        // each hop is validated like the first request (scheme, host, address)
        url = this.parseUrl(new URL(response.location, url).href);
        continue;
      }
      return { status: response.status, contentType: response.contentType, body: response.body, finalUrl: url };
    }
    throw new GatewayError('Too many redirects');
  }

  private once(url: URL, maxBytes: number, accept: string): Promise<{ status: number; location: string | null; contentType: string; body: Buffer }> {
    const local = this.options.allowLocalForTests === true;
    const transport = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const request = transport.request(
        url,
        {
          method: 'GET',
          timeout: TIMEOUT_MS,
          headers: { accept, 'user-agent': 'Mozilla/5.0 (compatible; StoreDesignBot/1.0)', 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.5' },
          ...(local ? {} : { lookup: guardedLookup as never }),
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              // enough to read the head of a page; the rest is not needed
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });
          const done = () =>
            resolve({
              status: response.statusCode ?? 0,
              location: typeof response.headers.location === 'string' ? response.headers.location : null,
              contentType: String(response.headers['content-type'] ?? ''),
              body: Buffer.concat(chunks),
            });
          response.on('end', done);
          response.on('close', done);
          response.on('error', reject);
        },
      );
      request.on('timeout', () => request.destroy(new Error('timeout')));
      request.on('error', reject);
      request.end();
    });
  }
}

// ---------------------------------------------------------------- extraction

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
const decode = (value: string) => value.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (entity) => ENTITIES[entity] ?? entity);

function metaContent(html: string, key: string): string | null {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const name = /(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    if (name !== key) continue;
    const content = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(tag);
    const value = (content?.[1] ?? content?.[2] ?? '').trim();
    if (value) return decode(value).slice(0, 400);
  }
  return null;
}

function readMeta(html: string): { title: string | null; description: string | null; themeColor: string | null; image: string | null } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const themeColor = metaContent(html, 'theme-color');
  return {
    title: decode(metaContent(html, 'og:title') ?? title?.trim() ?? '').slice(0, 200) || null,
    description: metaContent(html, 'og:description') ?? metaContent(html, 'description'),
    themeColor: themeColor && /^#[0-9a-f]{6}$/i.test(themeColor) ? themeColor.toLowerCase() : null,
    image: metaContent(html, 'og:image') ?? metaContent(html, 'twitter:image'),
  };
}

function visibleText(html: string): string {
  return decode(
    html
      .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1_500);
}

/** The most frequent non-gray hex colors in the page's styles: a cheap hint of the brand palette. */
function extractColors(html: string, themeColor: string | null): string[] {
  const css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join(' ') + ' ' + [...html.matchAll(/style\s*=\s*"([^"]*)"/gi)].map((m) => m[1]).join(' ');
  const counts = new Map<string, number>();
  for (const match of css.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const raw = match[1]!.toLowerCase();
    const hex = `#${raw.length === 3 ? [...raw].map((c) => c + c).join('') : raw}`;
    const n = Number.parseInt(hex.slice(1), 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    if (Math.max(r, g, b) - Math.min(r, g, b) < 24) continue; // grays say nothing about the brand
    counts.set(hex, (counts.get(hex) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([hex]) => hex);
  return [...new Set([...(themeColor ? [themeColor] : []), ...ranked])].slice(0, 8);
}

export function sniffImage(data: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (data.length > 12 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length > 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
