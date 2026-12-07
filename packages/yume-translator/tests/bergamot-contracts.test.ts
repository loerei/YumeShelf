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

    for (const pairId of ['ru-en', 'en-ru', 'pt-en', 'en-pt']) {
      const entry = esm.getBergamotManifestEntry(pairId);
      assert.ok(entry, `missing manifest entry for ${pairId}`);
      assert.equal(
        entry.totalBytes,
        entry.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0),
        `totalBytes mismatch for ${pairId}`
      );
      for (const artifact of entry.artifacts) {
        assert.match(artifact.sha256, esm.SHA256_HEX_REGEX);
      }
    }
    assert.deepEqual(esm.planBergamotRoute('ru', 'vi', ['ru-en', 'en-vi']), {
      kind: 'pivot',
      pairs: ['ru-en', 'en-vi'],
    });
    assert.deepEqual(esm.planBergamotRoute('pt', 'en', ['pt-en']), {
      kind: 'direct',
      pairs: ['pt-en'],
    });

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

  it('detectBergamotSourceLang distinguishes CJK, vi, ru, and Latin languages (es/pt/de/fr/en) with NFC normalization', () => {
    const detect = esm.detectBergamotSourceLang;

    assert.equal(detect(['ゴールド', '剣'], 'en', []), 'ja');
    assert.equal(detect(['金币', '生命值'], 'en', []), 'zh');
    assert.equal(detect(['剣', '金'], 'en', ['ja-en']), 'ja');
    assert.equal(detect(['골드', '체력'], 'en', []), 'ko');
    assert.equal(detect(['Золото', 'Здоровье', 'Меч'], 'en', []), 'ru');
    assert.equal(detect(['Здоров\'я', 'Рівень', 'Збереження'], 'en', []), 'uk');
    assert.equal(detect(['Vàng', 'Kiếm', 'Cấp độ'], 'en', []), 'vi');
    assert.equal(detect(['Tên', 'Lên'], 'en', []), 'vi');

    // Latin languages (including French/Portuguese circumflexes that must not collide with Vietnamese)
    assert.equal(detect(['Nivel', 'Oro', 'Poción de vida', 'Guardar partida'], 'en', []), 'es');
    assert.equal(detect(['Nível', 'Ouro', 'Poção de vida', 'Não salvo'], 'en', []), 'pt');
    assert.equal(detect(['Goldmünzen', 'Gesundheit', 'Stufe', 'Schwert'], 'en', []), 'de');
    assert.equal(detect(['Épée du château', 'Niveau', 'Compétence', 'Sauvegarde'], 'en', []), 'fr');
    assert.equal(detect(['Énergie'], 'en', []), 'fr');
    assert.equal(detect(['Você ganhou'], 'en', []), 'pt');

    // NFD decomposed input normalization
    assert.equal(detect(['Pocio\u0301n de vida', 'Guardar partida'], 'en', []), 'es');
    assert.equal(detect(['Poc\u0327a\u0303o de vida', 'Na\u0303o salvo'], 'en', []), 'pt');

    // Ambiguous es/pt tie-breaker uses installed pair preference
    assert.equal(detect(['Vida', 'Espada'], 'en', ['pt-en']), 'pt');
    assert.equal(detect(['Vida', 'Espada'], 'en', ['es-en']), 'es');

    // English defaults and loanword resistance
    assert.equal(detect(['Health', 'Mana', 'Gold', 'Sword'], 'vi', []), 'en');
    assert.equal(detect(['HP', 'MP', 'ATK', 'LV 10'], 'vi', []), 'en');
    assert.equal(detect(['Doppelgänger', 'Health', 'Mana'], 'vi', []), 'en');
  });
});
