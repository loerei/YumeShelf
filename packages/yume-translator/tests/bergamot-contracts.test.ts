import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from '@yumeshelf/translator/bergamot';
import type {
  BergamotWorkerProcess,
  BergamotWorkerRequest,
  BergamotWorkerResponse,
} from '@yumeshelf/translator/bergamot';

const require = createRequire(import.meta.url);
const cjs = require('@yumeshelf/translator/bergamot') as typeof esm;

class MockWorkerProcess extends EventEmitter implements BergamotWorkerProcess {
  readonly pid = 4242;
  readonly sent: BergamotWorkerRequest[] = [];

  postMessage(message: unknown): void {
    const req = message as BergamotWorkerRequest;
    this.sent.push(req);
    if (req.type === 'translate') {
      const response: BergamotWorkerResponse = {
        type: 'result',
        requestId: req.requestId,
        translations: req.texts.map((t) => `[${req.pairId}] ${t}`),
        loadedPairs: [req.pairId],
      };
      queueMicrotask(() => this.emit('message', response));
    } else if (req.type === 'shutdown') {
      queueMicrotask(() => this.emit('exit', 0));
    }
  }

  kill(): boolean {
    queueMicrotask(() => this.emit('exit', 0));
    return true;
  }
}

describe('@yumeshelf/translator/bergamot dual-format contracts', () => {
  it('exports manifest, route planner, and asset path resolver identically in ESM and CJS', () => {
    assert.ok(esm.BERGAMOT_MODEL_MANIFEST.length > 0);
    assert.equal(cjs.BERGAMOT_MODEL_MANIFEST.length, esm.BERGAMOT_MODEL_MANIFEST.length);

    const route = esm.planBergamotRoute('ja', 'vi', ['ja-en', 'en-vi']);
    assert.deepEqual(route, { kind: 'pivot', pairs: ['ja-en', 'en-vi'] });

    const assets = cjs.resolveBergamotWasmAssets(
      'C:\\app\\resources\\app.asar\\node_modules\\@browsermt\\bergamot-translator\\package.json'
    );
    assert.ok(assets.wasmPath.includes('app.asar.unpacked'));
    assert.ok(assets.workerScriptPath.endsWith('bergamot-translator-worker.js'));
  });

  it('runs BergamotWorkerHost and BergamotTranslationProvider headlessly with injected seams', async () => {
    const proc = new MockWorkerProcess();
    const host = new esm.BergamotWorkerHost({
      workerScriptPath: '/virtual/bergamot-worker.js',
      spawnProcess: () => {
        queueMicrotask(() => proc.emit('message', { type: 'ready' }));
        return proc;
      },
    });

    const provider = new esm.BergamotTranslationProvider({
      modelManager: {
        listModels: async () => [
          {
            pairId: 'ja-en',
            from: 'ja',
            to: 'en',
            version: '1.0',
            license: 'MPL-2.0',
            totalBytes: 100,
            state: { kind: 'installed', sizeBytes: 100 },
          },
        ],
        getInstalledModelFiles: async (pairId: string) => ({
          pairId,
          dir: `/models/${pairId}`,
          sizeBytes: 100,
          files: { model: `/models/${pairId}/model.bin` },
        }),
      },
      workerHost: host,
    });

    const controller = new AbortController();
    const result = await provider.translateChunk(['こんにちは'], {
      targetLang: 'en',
      signal: controller.signal,
      deadlineMs: performance.now() + 5_000,
    });

    assert.deepEqual(result, ['[ja-en] こんにちは']);
    await host.dispose();
  });
});
