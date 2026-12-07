import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import type {
  BergamotAlignedMemory,
  BergamotBlockingService,
  BergamotEmscriptenBootstrapModule,
  BergamotTranslationModel,
  BergamotWasmModule,
} from './bergamot-translator.js';

const gunzipAsync = promisify(zlib.gunzip);

export const MAX_LOADED_MODELS = 2;

export type BergamotWorkerRequest =
  | {
      readonly type: 'translate';
      readonly requestId: string;
      readonly pairId: string;
      readonly modelDir: string;
      readonly texts: readonly string[];
    }
  | { readonly type: 'cancel'; readonly requestId: string }
  | { readonly type: 'shutdown' };

export type BergamotWorkerResponse =
  | {
      readonly type: 'result';
      readonly requestId: string;
      readonly translations: readonly string[];
      readonly loadedPairs?: readonly string[];
    }
  | {
      readonly type: 'error';
      readonly requestId: string;
      readonly code: 'MODEL_LOAD_FAILED' | 'TRANSLATE_FAILED' | 'ABORTED';
      readonly message: string;
      readonly loadedPairs?: readonly string[];
    }
  | { readonly type: 'ready' };

export interface BergamotWasmAssetPaths {
  readonly workerScriptPath: string;
  readonly wasmPath: string;
}

/**
 * Pure helper resolving unpacked Bergamot WASM asset paths from `@browsermt/bergamot-translator/package.json`.
 * Rewrites `app.asar` path segments to `app.asar.unpacked` across POSIX and Windows separators
 * without mutating unrelated segments.
 */
export function resolveBergamotWasmAssets(pkgJsonPath: string): BergamotWasmAssetPaths {
  const isWin = pkgJsonPath.includes('\\') || /^[A-Za-z]:/.test(pkgJsonPath);
  const pathImpl = isWin ? path.win32 : path.posix;
  const unpackedPkgJson = pkgJsonPath.replace(/(^|[\\/])app\.asar(?=[\\/]|$)/, '$1app.asar.unpacked');
  const pkgDir = pathImpl.dirname(unpackedPkgJson);
  return {
    workerScriptPath: pathImpl.join(pkgDir, 'worker', 'bergamot-translator-worker.js'),
    wasmPath: pathImpl.join(pkgDir, 'worker', 'bergamot-translator-worker.wasm'),
  };
}

export interface BergamotLoadedModel {
  translate(texts: readonly string[]): Promise<string[]> | string[];
  dispose(): void;
}

export interface BergamotModelCacheOptions {
  readonly maxLoadedModels?: number;
  readonly loadModel: (pairId: string, modelDir: string) => Promise<BergamotLoadedModel>;
}

export interface BergamotModelLease {
  readonly model: BergamotLoadedModel;
  release(): void;
}

export class BergamotModelLruCache {
  readonly #maxLoadedModels: number;
  readonly #loadModel: (pairId: string, modelDir: string) => Promise<BergamotLoadedModel>;
  readonly #cache = new Map<string, BergamotLoadedModel>();
  readonly #inFlight = new Map<string, Promise<BergamotLoadedModel>>();
  readonly #inUseCounts = new Map<string, number>();
  readonly #waiters: Array<() => void> = [];
  #generation = 0;

  constructor(options: BergamotModelCacheOptions) {
    this.#maxLoadedModels = Math.max(1, options.maxLoadedModels ?? MAX_LOADED_MODELS);
    this.#loadModel = options.loadModel;
  }

  getLoadedPairs(): string[] {
    return [...this.#cache.keys()];
  }

  #incrementInUse(pairId: string): void {
    this.#inUseCounts.set(pairId, (this.#inUseCounts.get(pairId) ?? 0) + 1);
  }

  #decrementInUse(pairId: string, generation: number): void {
    if (this.#generation !== generation) {
      return;
    }
    const next = (this.#inUseCounts.get(pairId) ?? 0) - 1;
    if (next <= 0) {
      this.#inUseCounts.delete(pairId);
    } else {
      this.#inUseCounts.set(pairId, next);
    }
    this.#notifyWaiters();
  }

  #notifyWaiters(): void {
    if (this.#waiters.length === 0) {
      return;
    }
    const waiters = this.#waiters.splice(0);
    for (const wake of waiters) {
      wake();
    }
  }

  #createLease(pairId: string, model: BergamotLoadedModel, generation: number): BergamotModelLease {
    let released = false;
    return {
      model,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#decrementInUse(pairId, generation);
      },
    };
  }

  #evictOneIdle(): boolean {
    for (const key of this.#cache.keys()) {
      if ((this.#inUseCounts.get(key) ?? 0) > 0) {
        continue;
      }
      const evicted = this.#cache.get(key);
      this.#cache.delete(key);
      try {
        evicted?.dispose();
      } catch {
        // Best-effort disposal of evicted model
      }
      return true;
    }
    return false;
  }

  async acquire(pairId: string, modelDir: string): Promise<BergamotModelLease> {
    while (true) {
      const generation = this.#generation;
      const existing = this.#cache.get(pairId);
      if (existing) {
        // Refresh LRU recency
        this.#cache.delete(pairId);
        this.#cache.set(pairId, existing);
        this.#incrementInUse(pairId);
        return this.#createLease(pairId, existing, generation);
      }

      const pending = this.#inFlight.get(pairId);
      if (pending) {
        this.#incrementInUse(pairId);
        try {
          const loaded = await pending;
          return this.#createLease(pairId, loaded, generation);
        } catch (err) {
          this.#decrementInUse(pairId, generation);
          throw err;
        }
      }

      let blocked = false;
      while (this.#cache.size + this.#inFlight.size >= this.#maxLoadedModels) {
        if (!this.#evictOneIdle()) {
          blocked = true;
          break;
        }
      }
      if (blocked) {
        await new Promise<void>((resolve) => {
          this.#waiters.push(resolve);
        });
        continue;
      }

      this.#incrementInUse(pairId);
      let loadPromise!: Promise<BergamotLoadedModel>;
      loadPromise = (async () => {
        try {
          const loaded = await this.#loadModel(pairId, modelDir);
          if (this.#generation !== generation) {
            try {
              loaded.dispose();
            } catch {
              // Best-effort disposal of stale load after disposeAll()
            }
            throw new Error('Model cache disposed during load');
          }
          this.#cache.set(pairId, loaded);
          return loaded;
        } finally {
          if (this.#inFlight.get(pairId) === loadPromise) {
            this.#inFlight.delete(pairId);
          }
          this.#notifyWaiters();
        }
      })();
      this.#inFlight.set(pairId, loadPromise);

      try {
        const loaded = await loadPromise;
        return this.#createLease(pairId, loaded, generation);
      } catch (err) {
        this.#decrementInUse(pairId, generation);
        throw err;
      }
    }
  }

  async getOrLoad(pairId: string, modelDir: string): Promise<BergamotLoadedModel> {
    const lease = await this.acquire(pairId, modelDir);
    lease.release();
    return lease.model;
  }

  disposeAll(): void {
    this.#generation += 1;
    for (const model of this.#cache.values()) {
      try {
        model.dispose();
      } catch {
        // Best-effort disposal
      }
    }
    this.#cache.clear();
    this.#inFlight.clear();
    this.#inUseCounts.clear();
    this.#notifyWaiters();
  }
}

export interface BergamotWorkerMessageHandlerDeps {
  readonly loadModel: (pairId: string, modelDir: string) => Promise<BergamotLoadedModel>;
  readonly postMessage: (response: BergamotWorkerResponse) => void;
  readonly onShutdown?: () => void;
  readonly maxLoadedModels?: number;
}

export interface BergamotWorkerMessageHandler {
  handleMessage(message: BergamotWorkerRequest): Promise<void>;
  getLoadedPairs(): string[];
  disposeAll(): void;
}

export function createBergamotWorkerMessageHandler(
  deps: BergamotWorkerMessageHandlerDeps
): BergamotWorkerMessageHandler {
  const cache = new BergamotModelLruCache({
    maxLoadedModels: deps.maxLoadedModels ?? MAX_LOADED_MODELS,
    loadModel: deps.loadModel,
  });
  const cancelledRequests = new Set<string>();

  const handleMessage = async (message: BergamotWorkerRequest): Promise<void> => {
    if (message.type === 'cancel') {
      cancelledRequests.add(message.requestId);
      return;
    }

    if (message.type === 'shutdown') {
      cache.disposeAll();
      deps.onShutdown?.();
      return;
    }

    const { requestId, pairId, modelDir, texts } = message;
    if (cancelledRequests.delete(requestId)) {
      deps.postMessage({
        type: 'error',
        requestId,
        code: 'ABORTED',
        message: 'Translation request cancelled',
        loadedPairs: cache.getLoadedPairs(),
      });
      return;
    }

    let lease: BergamotModelLease;
    try {
      lease = await cache.acquire(pairId, modelDir);
    } catch (err) {
      cancelledRequests.delete(requestId);
      deps.postMessage({
        type: 'error',
        requestId,
        code: 'MODEL_LOAD_FAILED',
        message: err instanceof Error ? err.message : String(err),
        loadedPairs: cache.getLoadedPairs(),
      });
      return;
    }

    try {
      if (cancelledRequests.delete(requestId)) {
        deps.postMessage({
          type: 'error',
          requestId,
          code: 'ABORTED',
          message: 'Translation request cancelled',
          loadedPairs: cache.getLoadedPairs(),
        });
        return;
      }

      const translations = await lease.model.translate(texts);
      if (cancelledRequests.delete(requestId)) {
        deps.postMessage({
          type: 'error',
          requestId,
          code: 'ABORTED',
          message: 'Translation request cancelled',
          loadedPairs: cache.getLoadedPairs(),
        });
        return;
      }
      deps.postMessage({
        type: 'result',
        requestId,
        translations: [...translations],
        loadedPairs: cache.getLoadedPairs(),
      });
    } catch (err) {
      cancelledRequests.delete(requestId);
      deps.postMessage({
        type: 'error',
        requestId,
        code: 'TRANSLATE_FAILED',
        message: err instanceof Error ? err.message : String(err),
        loadedPairs: cache.getLoadedPairs(),
      });
    } finally {
      lease.release();
    }
  };

  return {
    handleMessage,
    getLoadedPairs: () => cache.getLoadedPairs(),
    disposeAll: () => cache.disposeAll(),
  };
}

const GEMM_FALLBACK_MAP: Readonly<Record<string, string>> = {
  int8_prepare_a: 'int8PrepareAFallback',
  int8_prepare_b: 'int8PrepareBFallback',
  int8_prepare_b_from_transposed: 'int8PrepareBFromTransposedFallback',
  int8_prepare_b_from_quantized_transposed: 'int8PrepareBFromQuantizedTransposedFallback',
  int8_prepare_bias: 'int8PrepareBiasFallback',
  int8_multiply_and_add_bias: 'int8MultiplyAndAddBiasFallback',
  int8_select_columns_of_b: 'int8SelectColumnsOfBFallback',
};

const DEFAULT_MODEL_CONFIG_YAML = [
  'beam-size: 1',
  'normalize: 1.0',
  'word-penalty: 0',
  'cpu-threads: 0',
  'gemm-precision: int8shiftAlphaAll',
  'skip-cost: true',
  'alignment: soft',
  'quiet: true',
  'quiet-translation: true',
  'max-length-break: 128',
  'mini-batch-words: 1024',
  'workspace: 128',
  'max-length-factor: 2.0',
  '',
].join('\n');

async function readArtifactBytes(filePath: string): Promise<Buffer> {
  const raw = await fs.readFile(filePath);
  if (filePath.endsWith('.gz')) {
    return await gunzipAsync(raw);
  }
  return raw;
}

function prepareAlignedMemory(
  wasmModule: BergamotWasmModule,
  buf: Buffer,
  alignment: number
): BergamotAlignedMemory {
  const bytes = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const memory = new wasmModule.AlignedMemory(bytes.byteLength, alignment);
  memory.getByteArrayView().set(bytes);
  return memory;
}

export interface InitBergamotWasmRuntimeOptions {
  readonly pkgJsonPath?: string;
  readonly wasmAssets?: BergamotWasmAssetPaths;
}

export async function initBergamotWasmRuntime(
  options: InitBergamotWasmRuntimeOptions
): Promise<{
  readonly wasmModule: BergamotWasmModule;
  readonly service: BergamotBlockingService;
}> {
  const assets =
    options.wasmAssets ??
    (options.pkgJsonPath ? resolveBergamotWasmAssets(options.pkgJsonPath) : null);
  if (!assets) {
    throw new Error('initBergamotWasmRuntime requires either wasmAssets or pkgJsonPath');
  }
  const { workerScriptPath, wasmPath } = assets;
  const [scriptSource, wasmBytes] = await Promise.all([
    fs.readFile(workerScriptPath, 'utf8'),
    fs.readFile(wasmPath),
  ]);

  const wasmModule = await new Promise<BergamotWasmModule>((resolve, reject) => {
    const bootstrapModule: BergamotEmscriptenBootstrapModule = {};

    const fallbackGemm: Record<string, (...args: number[]) => number> = {};
    for (const [importName, exportName] of Object.entries(GEMM_FALLBACK_MAP)) {
      fallbackGemm[importName] = (...args: number[]) => {
        const asmFn = bootstrapModule.asm?.[exportName];
        if (!asmFn) {
          throw new Error(`Missing WASM GEMM fallback symbol: ${exportName}`);
        }
        return asmFn(...args);
      };
    }

    bootstrapModule.instantiateWasm = (imports, receiveInstance) => {
      WebAssembly.instantiate(wasmBytes, {
        ...imports,
        wasm_gemm: fallbackGemm,
      })
        .then(({ instance }) => {
          receiveInstance(instance);
        })
        .catch(reject);
      return {};
    };

    bootstrapModule.onRuntimeInitialized = () => {
      resolve(bootstrapModule as unknown as BergamotWasmModule);
    };

    (globalThis as { Module?: BergamotEmscriptenBootstrapModule }).Module = bootstrapModule;
    try {
      vm.runInThisContext(scriptSource, { filename: workerScriptPath });
    } catch (err) {
      reject(err);
    }
  });

  const service = new wasmModule.BlockingService({ cacheSize: 0 });
  return { wasmModule, service };
}

export async function loadDiskModelIntoWasm(
  wasmModule: BergamotWasmModule,
  service: BergamotBlockingService,
  modelDir: string
): Promise<BergamotLoadedModel> {
  const entries = await fs.readdir(modelDir);
  const findByPrefix = (prefix: string): string | undefined =>
    entries.find((name) => name.startsWith(prefix));

  const modelFile = findByPrefix('model.');
  if (!modelFile) {
    throw new Error(`Missing model binary in ${modelDir}`);
  }
  const lexFile = findByPrefix('lex.');
  const sharedVocabFile = findByPrefix('vocab.');
  const srcVocabFile = findByPrefix('srcvocab.');
  const trgVocabFile = findByPrefix('trgvocab.');

  const vocabFiles = sharedVocabFile
    ? [sharedVocabFile]
    : [srcVocabFile, trgVocabFile].filter((f): f is string => Boolean(f));
  if (vocabFiles.length === 0) {
    throw new Error(`Missing vocabulary artifact in ${modelDir}`);
  }

  const [modelBuf, lexBuf, ...vocabBufs] = await Promise.all([
    readArtifactBytes(path.join(modelDir, modelFile)),
    lexFile ? readArtifactBytes(path.join(modelDir, lexFile)) : Promise.resolve(null),
    ...vocabFiles.map((file) => readArtifactBytes(path.join(modelDir, file))),
  ]);

  const modelMemory = prepareAlignedMemory(wasmModule, modelBuf, 256);
  const shortlistMemory = lexBuf ? prepareAlignedMemory(wasmModule, lexBuf, 64) : null;
  const vocabList = new wasmModule.AlignedMemoryList();
  for (const vBuf of vocabBufs) {
    vocabList.push_back(prepareAlignedMemory(wasmModule, vBuf, 64));
  }

  const translationModel: BergamotTranslationModel = new wasmModule.TranslationModel(
    DEFAULT_MODEL_CONFIG_YAML,
    modelMemory,
    shortlistMemory,
    vocabList,
    null
  );

  return {
    translate(texts: readonly string[]): string[] {
      if (texts.length === 0) {
        return [];
      }
      const input = new wasmModule.VectorString();
      const options = new wasmModule.VectorResponseOptions();
      try {
        for (const text of texts) {
          input.push_back(text);
          options.push_back({ alignment: false, html: false, qualityScores: false });
        }
        const responses = service.translate(translationModel, input, options);
        try {
          const out: string[] = [];
          for (let i = 0; i < texts.length; i++) {
            out.push(responses.get(i).getTranslatedText());
          }
          return out;
        } finally {
          responses.delete();
        }
      } finally {
        input.delete();
        options.delete();
      }
    },
    dispose(): void {
      translationModel.delete();
    },
  };
}
