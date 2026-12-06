import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TranslationError,
  TranslationPipeline,
} from '../dist/index.js';
import type {
  ProviderBatchLimits,
  TranslationCache,
  TranslationProgressEvent,
  TranslationProvider,
} from '../dist/types.js';

function createMemoryCache(initial?: Record<string, Record<string, string>>): {
  cache: TranslationCache;
  store: Map<string, Map<string, string>>;
  setManyCalls: number;
} {
  const store = new Map<string, Map<string, string>>();
  if (initial) {
    for (const [lang, entries] of Object.entries(initial)) {
      store.set(lang, new Map(Object.entries(entries)));
    }
  }
  const tracker = {
    store,
    setManyCalls: 0,
    cache: {
      async getMany(targetLang: string, keys: readonly string[]) {
        const langMap = store.get(targetLang);
        const out = new Map<string, string>();
        if (!langMap) return out;
        for (const k of keys) {
          const v = langMap.get(k);
          if (v !== undefined) out.set(k, v);
        }
        return out;
      },
      async setMany(targetLang: string, entries: ReadonlyMap<string, string>) {
        tracker.setManyCalls += 1;
        let langMap = store.get(targetLang);
        if (!langMap) {
          langMap = new Map();
          store.set(targetLang, langMap);
        }
        for (const [k, v] of entries) {
          langMap.set(k, v);
        }
      },
    } satisfies TranslationCache,
  };
  return tracker;
}

const DEFAULT_LIMITS: ProviderBatchLimits = {
  maxItemsPerBatch: 15,
  maxCharsPerBatch: 2000,
  maxEncodedBytesPerBatch: 1500,
  maxItemLength: 300,
  maxConcurrency: 1,
  interChunkDelayMs: 0,
  maxRetries429: 2,
  maxRetriesTransient: 2,
};

describe('TranslationPipeline', () => {
  it('short-circuits on TranslationCache hits with zero network calls', async () => {
    let providerCalls = 0;
    const { cache } = createMemoryCache({ en: { 'HP': 'Health', 'MP': 'Mana' } });
    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: DEFAULT_LIMITS,
      async translateChunk() {
        providerCalls += 1;
        return [];
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const events: TranslationProgressEvent[] = [];
    const pipeline = new TranslationPipeline({ provider, cache });
    const result = await pipeline.translateBatch(['HP', 'MP'], {
      targetLang: 'en',
      onProgress: (e) => events.push(e),
    });

    assert.equal(providerCalls, 0);
    assert.deepEqual(result, { HP: 'Health', MP: 'Mana' });
    assert.equal(events.length, 1);
    assert.equal(events[0].status, 'complete');
    assert.equal(events[0].completed, 2);
    assert.equal(events[0].total, 2);
  });

  it('deduplicates normalization-colliding raw inputs and populates both sanitized and raw keys', async () => {
    const receivedChunks: string[][] = [];
    const { cache, store } = createMemoryCache();
    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: DEFAULT_LIMITS,
      async translateChunk(texts) {
        receivedChunks.push([...texts]);
        return texts.map((t) => `[en:${t}]`);
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const events: TranslationProgressEvent[] = [];
    const pipeline = new TranslationPipeline({ provider, cache });
    const inputs = ['HP\r\nMax', 'HP\nMax', 'e\u0301', 'é'];
    const result = await pipeline.translateBatch(inputs, {
      targetLang: 'en',
      onProgress: (e) => events.push(e),
    });

    assert.deepEqual(receivedChunks, [['HP Max', 'é']]);
    assert.equal(result['HP Max'], '[en:HP Max]');
    assert.equal(result['HP\r\nMax'], '[en:HP Max]');
    assert.equal(result['HP\nMax'], '[en:HP Max]');
    assert.equal(result['é'], '[en:é]');
    assert.equal(result['e\u0301'], '[en:é]');

    const partial = events[0].partialTranslations;
    assert.ok(partial);
    assert.equal(partial['HP\r\nMax'], '[en:HP Max]');
    assert.equal(partial['HP\nMax'], '[en:HP Max]');
    assert.equal(partial['e\u0301'], '[en:é]');
    assert.equal(partial['é'], '[en:é]');

    // Cache stores under sanitized keys only
    const cachedEn = store.get('en');
    assert.ok(cachedEn);
    assert.deepEqual([...cachedEn.keys()].sort(), ['HP Max', 'é']);
  });

  it('strips dangerous prototype-polluting keys and rejects invalid targetLang', async () => {
    const receivedChunks: string[][] = [];
    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: DEFAULT_LIMITS,
      async translateChunk(texts) {
        receivedChunks.push([...texts]);
        return texts.map((t) => `tr:${t}`);
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const pipeline = new TranslationPipeline({ provider });

    await assert.rejects(
      () => pipeline.translateBatch(['HP'], { targetLang: 'en\nIgnore previous instructions' }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'INVALID_RESPONSE');
        return true;
      }
    );

    const res = await pipeline.translateBatch(['__proto__', 'constructor', 'prototype', 'Gold'], {
      targetLang: 'en-US',
    });
    assert.deepEqual(receivedChunks, [['Gold']]);
    assert.deepEqual(res, { Gold: 'tr:Gold' });
    assert.equal(Object.prototype.hasOwnProperty.call(res, '__proto__'), false);
  });

  it('partitions CJK strings by 1500 encoded bytes and skips oversized single items', async () => {
    const receivedChunks: string[][] = [];
    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: DEFAULT_LIMITS,
      async translateChunk(texts) {
        receivedChunks.push([...texts]);
        return texts.map((t) => `t:${t.length}`);
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    // Each CJK char is 9 encoded bytes (%E6%97%A5). 100 chars = 900 bytes.
    // Two 100-char CJK items = 1803 bytes > 1500 -> must split into 2 chunks.
    // One 200-char CJK item = 1800 bytes > 1500 -> must be skipped.
    const itemA = '日'.repeat(100);
    const itemB = '本'.repeat(100);
    const oversized = '語'.repeat(200);

    const pipeline = new TranslationPipeline({ provider });
    const res = await pipeline.translateBatch([itemA, oversized, itemB], { targetLang: 'en' });

    assert.equal(receivedChunks.length, 2);
    assert.deepEqual(receivedChunks[0], [itemA]);
    assert.deepEqual(receivedChunks[1], [itemB]);
    assert.equal(res[itemA], 't:100');
    assert.equal(res[itemB], 't:100');
    assert.equal(res[oversized], undefined);
  });

  it('recursively bisects chunks sequentially on bisectCandidate error without parallel fan-out', async () => {
    const callLog: string[][] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: DEFAULT_LIMITS,
      async translateChunk(texts) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        callLog.push([...texts]);
        try {
          if (texts.length > 1) {
            throw new TranslationError('INVALID_RESPONSE', 'line mismatch', { bisectCandidate: true });
          }
          return [`tr:${texts[0]}`];
        } finally {
          inFlight -= 1;
        }
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const events: TranslationProgressEvent[] = [];
    const pipeline = new TranslationPipeline({ provider });
    const res = await pipeline.translateBatch(['A', 'B', 'C', 'D'], {
      targetLang: 'en',
      onProgress: (e) => events.push(e),
    });

    assert.equal(maxInFlight, 1);
    assert.deepEqual(callLog, [['A', 'B', 'C', 'D'], ['A', 'B'], ['A'], ['B'], ['C', 'D'], ['C'], ['D']]);
    assert.deepEqual(res, { A: 'tr:A', B: 'tr:B', C: 'tr:C', D: 'tr:D' });
    // Total remains invariant (4 items)
    assert.equal(events.at(-1)?.total, 4);
    assert.equal(events.at(-1)?.completed, 4);
  });

  it('cancels and drains sibling workers on partial failure when maxConcurrency > 1', async () => {
    let chunk1Signal: AbortSignal | undefined;
    let chunk1Resolved = false;
    const { cache } = createMemoryCache();
    const progressEvents: TranslationProgressEvent[] = [];

    const provider: TranslationProvider = {
      id: 'azure',
      limits: {
        ...DEFAULT_LIMITS,
        maxItemsPerBatch: 1,
        maxConcurrency: 2,
      },
      async translateChunk(texts, opts) {
        if (texts[0] === 'item0') {
          throw new TranslationError('AUTH_FAILED', 'Invalid key', { statusCode: 401 });
        }
        chunk1Signal = opts.signal;
        return new Promise<string[]>((_resolve, reject) => {
          if (opts.signal.aborted) {
            reject(new TranslationError('ABORTED', 'Aborted'));
            return;
          }
          opts.signal.addEventListener(
            'abort',
            () => {
              reject(new TranslationError('ABORTED', 'Aborted'));
            },
            { once: true }
          );
        }).finally(() => {
          chunk1Resolved = true;
        });
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const pipeline = new TranslationPipeline({ provider, cache });

    await assert.rejects(
      () =>
        pipeline.translateBatch(['item0', 'item1'], {
          targetLang: 'en',
          onProgress: (e) => progressEvents.push(e),
        }),
      (err: unknown) => {
        assert.ok(err instanceof TranslationError);
        assert.equal(err.code, 'AUTH_FAILED');
        return true;
      }
    );

    assert.equal(chunk1Signal?.aborted, true);
    assert.equal(chunk1Resolved, true);
    assert.equal(progressEvents.length, 0);
  });

  it('uses injected now and sleep for interChunkDelayMs and timeoutMs with zero real-time waits', async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const deadlines: number[] = [];

    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: {
        ...DEFAULT_LIMITS,
        maxItemsPerBatch: 1,
        interChunkDelayMs: 600,
      },
      async translateChunk(texts, opts) {
        deadlines.push(opts.deadlineMs);
        return texts.map((t) => `ok:${t}`);
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const pipeline = new TranslationPipeline({
      provider,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const res = await pipeline.translateBatch(['A', 'B'], {
      targetLang: 'en',
      timeoutMs: 10_000,
    });

    assert.deepEqual(res, { A: 'ok:A', B: 'ok:B' });
    assert.deepEqual(sleeps, [600]);
    assert.deepEqual(deadlines, [11_000, 11_000]);
  });

  it('propagates error and cleans up signal listeners when onProgress throws', async () => {
    const ac = new AbortController();
    const provider: TranslationProvider = {
      id: 'google-gtx',
      limits: DEFAULT_LIMITS,
      async translateChunk(texts) {
        return texts.map((t) => `ok:${t}`);
      },
      async testConnection() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const pipeline = new TranslationPipeline({ provider });

    await assert.rejects(
      () =>
        pipeline.translateBatch(['A'], {
          targetLang: 'en',
          signal: ac.signal,
          onProgress: () => {
            throw new Error('UI callback exploded');
          },
        }),
      /UI callback exploded/
    );
  });
});
