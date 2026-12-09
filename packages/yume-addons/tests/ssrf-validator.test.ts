import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  SSRFValidator,
  isAddonError,
  safeFetch,
} from '../dist/index.js';

describe('SSRFValidator', () => {
  it('allows public HTTPS URLs and blocks private, loopback, link-local, CGNAT, unspecified, and IPv4-mapped IPv6 addresses', async () => {
    const publicValidator = new SSRFValidator({
      dnsResolver: async () => ['93.184.216.34'],
    });
    const ok = await publicValidator.validateUrl('https://example.com/addon.zip');
    assert.equal(ok.hostname, 'example.com');

    const blockedIps = [
      '0.0.0.0',
      '0.1.2.3',
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::',
      '::1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:93.184.216.34',
    ];

    for (const ip of blockedIps) {
      const v = new SSRFValidator({ dnsResolver: async () => [ip] });
      await assert.rejects(
        () => v.validateUrl('https://evil.example/file.zip'),
        (err: unknown) => isAddonError(err) && err.code === 'SSRF_BLOCKED',
        `Expected ${ip} to be blocked`
      );
    }
  });

  it('blocks non-https protocol downgrades and preserves cause on DNS lookup failures', async () => {
    const validator = new SSRFValidator({
      dnsResolver: async () => ['93.184.216.34'],
    });

    await assert.rejects(
      () => validator.validateUrl('http://example.com/file.zip'),
      (err: unknown) => isAddonError(err) && err.code === 'SSRF_BLOCKED'
    );

    const dnsErr = new Error('ENOTFOUND');
    const failingValidator = new SSRFValidator({
      dnsResolver: async () => {
        throw dnsErr;
      },
    });
    await assert.rejects(
      () => failingValidator.validateUrl('https://missing.example/file.zip'),
      (err: unknown) => isAddonError(err) && err.code === 'SSRF_BLOCKED' && err.cause === dnsErr
    );
  });
});

describe('safeFetch', () => {
  it('blocks 302 redirect to private IP and enforces maxRedirects cap', async () => {
    const validator = new SSRFValidator({
      dnsResolver: async (host) => (host === 'internal.local' ? ['127.0.0.1'] : ['93.184.216.34']),
    });

    let capturedRedirect: RequestRedirect | undefined;
    const ssrfRedirectFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedRedirect = init?.redirect;
      return new Response(null, {
        status: 302,
        headers: { location: 'https://internal.local/secret' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () => safeFetch('https://example.com/start', { fetchFn: ssrfRedirectFetch, ssrfValidator: validator }),
      (err: unknown) => isAddonError(err) && err.code === 'SSRF_BLOCKED'
    );
    assert.equal(capturedRedirect, 'manual');

    const loopFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://example.com/next' },
      })) as typeof fetch;

    await assert.rejects(
      () => safeFetch('https://example.com/start', { fetchFn: loopFetch, ssrfValidator: validator, maxRedirects: 2 }),
      (err: unknown) => isAddonError(err) && err.code === 'SSRF_BLOCKED'
    );
  });

  it('defaults timeoutMs to DEFAULT_FETCH_TIMEOUT_MS and aborts via fake timers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const validator = new SSRFValidator({ dnsResolver: async () => ['93.184.216.34'] });
    const stalledFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      })) as typeof fetch;

    const promise = safeFetch('https://example.com/slow', {
      fetchFn: stalledFetch,
      ssrfValidator: validator,
    });

    // Allow validateUrl microtasks to flush before advancing timers
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(DEFAULT_FETCH_TIMEOUT_MS);

    await assert.rejects(() => promise, (err: unknown) => err instanceof Error && err.name === 'TimeoutError');
  });

  it('rejects invalid timeoutMs immediately', async () => {
    await assert.rejects(() => safeFetch('https://example.com', { timeoutMs: 0 }), RangeError);
    await assert.rejects(() => safeFetch('https://example.com', { timeoutMs: Number.NaN }), RangeError);
  });
});
