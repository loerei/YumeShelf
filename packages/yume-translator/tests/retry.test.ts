import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  cancellableSleep,
  fetchWithRetry,
  parseRetryAfter,
} from '../dist/retry.js';
import { TranslationError } from '../dist/index.js';

describe('retry engine', () => {
  it('parses Retry-After integer seconds and RFC 7231 HTTP-date using wallNow', () => {
    assert.equal(parseRetryAfter('7'), 7_000);
    assert.equal(parseRetryAfter(' 0 '), 0);
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter('not-a-date'), null);

    const wallEpoch = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    const retryHeader = 'Wed, 21 Oct 2026 07:28:05 GMT';
    assert.equal(parseRetryAfter(retryHeader, () => wallEpoch), 5_000);

    // Past HTTP-date clamps to 0
    assert.equal(parseRetryAfter('Wed, 21 Oct 2026 07:27:55 GMT', () => wallEpoch), 0);
  });

  it('separates monotonic now() from wall-clock wallNow() for HTTP-date Retry-After', async () => {
    let monotonicNow = 1_000;
    const wallEpoch = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    const sleeps: number[] = [];
    const rateLimits: number[] = [];
    let calls = 0;

    const result = await fetchWithRetry({
      url: 'https://example.test/translate',
      signal: new AbortController().signal,
      deadlineMs: 15_000,
      maxRetries429: 2,
      maxRetriesTransient: 1,
      onRateLimit: (ms) => rateLimits.push(ms),
      deps: {
        now: () => monotonicNow,
        wallNow: () => wallEpoch,
        sleep: async (ms) => {
          sleeps.push(ms);
          monotonicNow += ms;
        },
        random: () => 0.5,
      },
      fetchFn: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:05 GMT' },
          });
        }
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    assert.equal(calls, 2);
    assert.equal(result.status, 200);
    assert.equal(result.bodyText, 'ok');
    assert.deepEqual(rateLimits, [5_000]);
    assert.deepEqual(sleeps, [5_000]);
  });

  it('retries 429 up to maxRetries429 and throws RATE_LIMITED on cap exhaustion', async () => {
    let monotonicNow = 0;
    const rateLimits: number[] = [];
    let calls = 0;

    await assert.rejects(
      () =>
        fetchWithRetry({
          url: 'https://example.test/translate',
          signal: new AbortController().signal,
          deadlineMs: 60_000,
          maxRetries429: 2,
          maxRetriesTransient: 0,
          onRateLimit: (ms) => rateLimits.push(ms),
          deps: {
            now: () => monotonicNow,
            sleep: async (ms) => {
              monotonicNow += ms;
            },
            random: () => 0.5,
          },
          fetchFn: (async () => {
            calls += 1;
            return new Response('too many', {
              status: 429,
              headers: { 'Retry-After': '2' },
            });
          }) as typeof fetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'RATE_LIMITED');
        assert.equal(err.statusCode, 429);
        return true;
      }
    );

    assert.equal(calls, 3);
    assert.deepEqual(rateLimits, [2_000, 2_000]);
  });

  it('fails fast when Retry-After exceeds remaining deadline without calling onRateLimit or sleep', async () => {
    let slept = false;
    let notified = false;

    await assert.rejects(
      () =>
        fetchWithRetry({
          url: 'https://example.test/translate',
          signal: new AbortController().signal,
          deadlineMs: 5_000,
          maxRetries429: 2,
          maxRetriesTransient: 0,
          onRateLimit: () => {
            notified = true;
          },
          deps: {
            now: () => 4_000,
            sleep: async () => {
              slept = true;
            },
          },
          fetchFn: (async () =>
            new Response('slow down', {
              status: 429,
              headers: { 'Retry-After': '2' },
            })) as typeof fetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'RATE_LIMITED');
        return true;
      }
    );

    assert.equal(slept, false);
    assert.equal(notified, false);
  });

  it('fails fast with TIMEOUT when now() >= deadlineMs before launching attempt', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        fetchWithRetry({
          url: 'https://example.test/translate',
          signal: new AbortController().signal,
          deadlineMs: 1_000,
          maxRetries429: 1,
          maxRetriesTransient: 1,
          deps: { now: () => 1_000 },
          fetchFn: (async () => {
            calls += 1;
            return new Response('ok', { status: 200 });
          }) as typeof fetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'TIMEOUT');
        return true;
      }
    );
    assert.equal(calls, 0);
  });

  it('retries per-attempt timeout on hanging fetch and succeeds on retry', async () => {
    let calls = 0;
    const result = await fetchWithRetry({
      url: 'https://example.test/translate',
      signal: new AbortController().signal,
      deadlineMs: performance.now() + 5_000,
      maxRetries429: 0,
      maxRetriesTransient: 1,
      perAttemptTimeoutMs: 25,
      deps: {
        sleep: async () => {},
        random: () => 0,
      },
      fetchFn: (async (_url, init) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return new Response('recovered', { status: 200 });
      }) as typeof fetch,
    });

    assert.equal(calls, 2);
    assert.equal(result.bodyText, 'recovered');
  });

  it('retries per-attempt timeout when HTTP 200 headers resolve immediately but body stalls mid-stream', async () => {
    let calls = 0;
    const result = await fetchWithRetry({
      url: 'https://example.test/translate',
      signal: new AbortController().signal,
      deadlineMs: performance.now() + 5_000,
      maxRetries429: 0,
      maxRetriesTransient: 1,
      perAttemptTimeoutMs: 25,
      deps: {
        sleep: async () => {},
        random: () => 0,
      },
      fetchFn: (async () => {
        calls += 1;
        if (calls === 1) {
          const stalledStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
              // Intentionally never close or enqueue more
            },
          });
          return new Response(stalledStream, { status: 200 });
        }
        return new Response('complete-body', { status: 200 });
      }) as typeof fetch,
    });

    assert.equal(calls, 2);
    assert.equal(result.bodyText, 'complete-body');
  });

  it('cancels stream and throws non-retryable INVALID_RESPONSE when body exceeds maxResponseBytes', async () => {
    let calls = 0;
    let cancelled = false;
    assert.equal(DEFAULT_MAX_RESPONSE_BYTES, 5 * 1024 * 1024);

    await assert.rejects(
      () =>
        fetchWithRetry({
          url: 'https://example.test/translate',
          signal: new AbortController().signal,
          deadlineMs: performance.now() + 5_000,
          maxRetries429: 0,
          maxRetriesTransient: 2,
          maxResponseBytes: 16,
          fetchFn: (async () => {
            calls += 1;
            const oversizedStream = new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new TextEncoder().encode('0123456789abcdefghij'));
              },
              cancel() {
                cancelled = true;
              },
            });
            return new Response(oversizedStream, { status: 200 });
          }) as typeof fetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'INVALID_RESPONSE');
        return true;
      }
    );

    assert.equal(calls, 1);
    assert.equal(cancelled, true);
  });

  it('aborts cancellableSleep immediately when AbortSignal fires', async () => {
    const ac = new AbortController();
    const sleepPromise = cancellableSleep(60_000, ac.signal);
    ac.abort();
    await assert.rejects(sleepPromise, (err: unknown) => {
      assert.ok(err instanceof TranslationError);
      assert.equal(err.code, 'ABORTED');
      return true;
    });
  });
});
