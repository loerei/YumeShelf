import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from '../dist/index.js';
import type {
  ProviderBatchLimits,
  SaveEditorTranslationConfig,
  TranslateBatchOptions,
  TranslationErrorCode,
  TranslationProgressEvent,
  TranslationProviderId,
} from '../dist/types.js';

const require = createRequire(import.meta.url);
const cjs = require('../dist/index.cjs') as typeof esm;

describe('@yumeshelf/translator dual-format contracts', () => {
  it('supports cross-realm TranslationError instanceof across ESM and CJS builds', () => {
    const esmErr = new esm.TranslationError('RATE_LIMITED', 'esm limit', { statusCode: 429 });
    const cjsErr = new cjs.TranslationError('AUTH_FAILED', 'cjs auth', { statusCode: 401 });

    assert.equal(cjsErr instanceof cjs.TranslationError, true);
    assert.equal(cjsErr instanceof esm.TranslationError, true);
    assert.equal(esmErr instanceof esm.TranslationError, true);
    assert.equal(esmErr instanceof cjs.TranslationError, true);
  });

  it('executes TranslationPipeline + GoogleGtxProvider + createTranslationProvider from dist/ with mocked fetchFn', async () => {
    const provider = esm.createTranslationProvider(
      { provider: 'google-gtx' },
      {},
      {
        fetchFn: (async () =>
          new Response(JSON.stringify([[['Gold', 'ゴールド', null, null, 1]]]), {
            status: 200,
          })) as typeof fetch,
        retryDeps: { sleep: async () => {} },
      }
    );
    const cjsProvider = cjs.createTranslationProvider({ provider: 'google-gtx' });
    assert.equal(cjsProvider.id, 'google-gtx');

    const pipeline = new esm.TranslationPipeline({
      provider,
      sleep: async () => {},
    });

    const out = await pipeline.translateBatch(['ゴールド'], { targetLang: 'en' });
    assert.deepEqual(out, { ゴールド: 'Gold' });
  });

  it('satisfies compile-time type contracts', () => {
    const cfg: SaveEditorTranslationConfig = {
      provider: 'google-gtx',
    };
    assert.equal(cfg.provider, 'google-gtx');

    const progress: TranslationProgressEvent = {
      completed: 1,
      total: 2,
      status: 'rate-limited',
      retryAfterMs: 1000,
    };
    assert.equal(progress.status, 'rate-limited');

    // Negative compile-time assertions checked by `tsc --noEmit -p tsconfig.test.json`
    // @ts-expect-error invalid provider id
    const badProvider: TranslationProviderId = 'invalid-provider';
    // @ts-expect-error invalid error code
    const badCode: TranslationErrorCode = 'NOT_A_CODE';
    // @ts-expect-error missing required targetLang
    const badOpts: TranslateBatchOptions = {};

    const limits: ProviderBatchLimits = {
      maxItemsPerBatch: 10,
      maxCharsPerBatch: 1000,
      maxItemLength: 200,
      maxConcurrency: 1,
      interChunkDelayMs: 0,
      maxRetries429: 1,
      maxRetriesTransient: 1,
    };
    // @ts-expect-error readonly property mutation
    limits.maxConcurrency = 5;
    // @ts-expect-error readonly property mutation
    progress.completed = 2;

    void badProvider;
    void badCode;
    void badOpts;
  });
});
