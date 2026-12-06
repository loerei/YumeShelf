import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GoogleGtxProvider,
  TranslationError,
  TranslationPipeline,
} from '../dist/index.js';
import type { TranslationProgressEvent } from '../dist/types.js';

function makeGtxResponse(translatedText: string, status = 200, headers?: Record<string, string>): Response {
  const payload = [[[translatedText, 'src', null, null, 1]]];
  return new Response(JSON.stringify(payload), { status, headers });
}

describe('GoogleGtxProvider', () => {
  it('passes redirect: "error" and maps redirect rejections to non-retryable INVALID_ENDPOINT', async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    let calls = 0;

    const provider = new GoogleGtxProvider({
      fetchFn: (async (_url, init) => {
        calls += 1;
        seenRedirects.push(init?.redirect);
        throw new TypeError('Failed to fetch: redirect mode is set to error');
      }) as typeof fetch,
      retryDeps: {
        sleep: async () => {},
        random: () => 0,
      },
    });

    await assert.rejects(
      () =>
        provider.translateChunk(['HP'], {
          targetLang: 'en',
          signal: new AbortController().signal,
          deadlineMs: performance.now() + 5_000,
        }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'INVALID_ENDPOINT');
        return true;
      }
    );

    assert.equal(calls, 1);
    assert.deepEqual(seenRedirects, ['error']);
  });

  it('emits rate-limited progress with exact retryAfterMs during 429 retry via TranslationPipeline', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const events: TranslationProgressEvent[] = [];
    let calls = 0;

    const provider = new GoogleGtxProvider({
      fetchFn: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'Retry-After': '3' },
          });
        }
        return makeGtxResponse('Health\nMana');
      }) as typeof fetch,
      retryDeps: {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        random: () => 0.5,
      },
    });

    const pipeline = new TranslationPipeline({
      provider,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const result = await pipeline.translateBatch(['HP', 'MP'], {
      targetLang: 'en',
      onProgress: (e) => events.push(e),
    });

    assert.deepEqual(result, { HP: 'Health', MP: 'Mana' });
    assert.deepEqual(sleeps, [3_000]);
    const rateLimitEvent = events.find((e) => e.status === 'rate-limited');
    assert.ok(rateLimitEvent);
    assert.equal(rateLimitEvent.retryAfterMs, 3_000);
    assert.equal(rateLimitEvent.completed, 0);
    assert.equal(rateLimitEvent.total, 2);
  });

  it('triggers sequential recursive bisection on GTX line-count drift and preserves single-item newlines', async () => {
    const queries: string[] = [];

    const provider = new GoogleGtxProvider({
      fetchFn: (async (url) => {
        const parsed = new URL(String(url));
        const q = parsed.searchParams.get('q') ?? '';
        queries.push(q);
        if (q === 'A\nB') {
          // Drift: returns 3 lines for 2 inputs
          return makeGtxResponse('Alpha\nExtra\nBeta');
        }
        if (q === 'A') {
          // Single-item response containing an embedded newline must NOT throw
          return makeGtxResponse('Alpha\nLine2');
        }
        return makeGtxResponse('Beta');
      }) as typeof fetch,
      retryDeps: {
        sleep: async () => {},
      },
    });

    const pipeline = new TranslationPipeline({
      provider,
      sleep: async () => {},
    });

    const result = await pipeline.translateBatch(['A', 'B'], { targetLang: 'en' });
    assert.deepEqual(queries, ['A\nB', 'A', 'B']);
    assert.deepEqual(result, { A: 'Alpha\nLine2', B: 'Beta' });
  });

  it('testConnection verifies GTX endpoint and returns ok + latencyMs', async () => {
    let clock = 100;
    const provider = new GoogleGtxProvider({
      fetchFn: (async (_url, init) => {
        assert.equal(init?.redirect, 'error');
        clock += 42;
        return makeGtxResponse('hello');
      }) as typeof fetch,
      retryDeps: {
        now: () => clock,
      },
    });

    const probe = await provider.testConnection({
      signal: new AbortController().signal,
      timeoutMs: 5_000,
    });
    assert.deepEqual(probe, { ok: true, latencyMs: 42 });
  });
});
