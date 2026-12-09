import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { AddonError } from './errors.js';

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type DnsResolver = (hostname: string) => Promise<readonly string[]>;

export interface SSRFValidatorOptions {
  readonly dnsResolver?: DnsResolver;
}

export interface SafeFetchOptions {
  readonly fetchFn?: typeof fetch;
  readonly ssrfValidator?: SSRFValidator;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method?: string;
}

async function defaultDnsResolver(hostname: string): Promise<readonly string[]> {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => r.address);
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  let clean = zoneIdx === -1 ? ip.toLowerCase() : ip.slice(0, zoneIdx).toLowerCase();

  // Convert embedded IPv4 tail (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const v4Part = clean.slice(lastColon + 1);
    const v4Nums = v4Part.split('.').map((p) => Number(p));
    if (v4Nums.length !== 4 || v4Nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4Nums[0] << 8) | v4Nums[1]).toString(16);
    const lo = ((v4Nums[2] << 8) | v4Nums[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;

  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;

  const groups: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isBlockedIpv6(ip: string): boolean {
  const g = parseIpv6Groups(ip);
  if (!g) return true;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0) {
    if (g[7] === 0 || g[7] === 1) return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return true;
  }

  // fc00::/7 (Unique Local Addresses)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-Local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  // 2001:db8::/32 (Documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true;
}

export class SSRFValidator {
  private readonly dnsResolver: DnsResolver;

  constructor(options?: SSRFValidatorOptions) {
    this.dnsResolver = options?.dnsResolver ?? defaultDnsResolver;
  }

  async validateUrl(urlString: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(urlString);
    } catch (err) {
      throw new AddonError(
        'SSRF_BLOCKED',
        `Invalid URL: ${urlString}`,
        { operation: 'ssrf.parseUrl', hostname: '' },
        { cause: err }
      );
    }

    if (parsed.protocol !== 'https:') {
      throw new AddonError('SSRF_BLOCKED', `Protocol "${parsed.protocol}" is blocked; only https: is allowed`, {
        operation: 'ssrf.protocolCheck',
        hostname: parsed.hostname,
      });
    }

    const rawHostname = parsed.hostname;
    const hostname =
      rawHostname.startsWith('[') && rawHostname.endsWith(']')
        ? rawHostname.slice(1, -1)
        : rawHostname;

    if (!hostname) {
      throw new AddonError('SSRF_BLOCKED', 'URL is missing a hostname', {
        operation: 'ssrf.hostnameCheck',
        hostname: '',
      });
    }

    if (net.isIP(hostname) !== 0) {
      if (isBlockedIp(hostname)) {
        throw new AddonError('SSRF_BLOCKED', `Blocked IP address: ${hostname}`, {
          operation: 'ssrf.ipCheck',
          hostname,
        });
      }
      return parsed;
    }

    let addresses: readonly string[];
    try {
      addresses = await this.dnsResolver(hostname);
    } catch (err) {
      throw new AddonError(
        'SSRF_BLOCKED',
        `DNS lookup failed for "${hostname}"`,
        { operation: 'ssrf.dnsLookup', hostname },
        { cause: err }
      );
    }

    if (!addresses || addresses.length === 0) {
      throw new AddonError('SSRF_BLOCKED', `DNS lookup returned no addresses for "${hostname}"`, {
        operation: 'ssrf.dnsLookup',
        hostname,
      });
    }

    for (const addr of addresses) {
      if (isBlockedIp(addr)) {
        throw new AddonError('SSRF_BLOCKED', `Resolved address "${addr}" for "${hostname}" is blocked`, {
          operation: 'ssrf.ipCheck',
          hostname,
        });
      }
    }

    return parsed;
  }
}

export async function safeFetch(url: string, options?: SafeFetchOptions): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a finite positive number (got ${String(timeoutMs)})`);
  }

  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new RangeError(`maxRedirects must be a non-negative integer (got ${String(maxRedirects)})`);
  }

  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const validator = options?.ssrfValidator ?? new SSRFValidator();

  const controller = new AbortController();
  const callerSignal = options?.signal;

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();

  try {
    let currentUrl = url;
    let redirects = 0;

    while (true) {
      controller.signal.throwIfAborted();
      await validator.validateUrl(currentUrl);
      controller.signal.throwIfAborted();

      const response = await fetchFn(currentUrl, {
        method: options?.method,
        headers: options?.headers,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {});

        if (redirects >= maxRedirects) {
          throw new AddonError('SSRF_BLOCKED', `Exceeded maximum redirect limit (${maxRedirects})`, {
            operation: 'safeFetch.redirect',
            hostname: new URL(currentUrl).hostname,
          });
        }

        const location = response.headers.get('location');
        if (!location) {
          throw new AddonError('SSRF_BLOCKED', `Redirect (${response.status}) missing Location header`, {
            operation: 'safeFetch.redirect',
            hostname: new URL(currentUrl).hostname,
          });
        }

        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch (err) {
          throw new AddonError(
            'SSRF_BLOCKED',
            `Invalid redirect Location "${location}"`,
            { operation: 'safeFetch.redirect', hostname: new URL(currentUrl).hostname },
            { cause: err }
          );
        }

        redirects++;
        continue;
      }

      return response;
    }
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}
