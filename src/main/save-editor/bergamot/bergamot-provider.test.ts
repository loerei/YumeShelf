import { EventEmitter, getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranslationError, TranslationPipeline } from '@yumeshelf/translator';
import type { TranslationLogger } from '@yumeshelf/translator/types';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import {
  BERGAMOT_MODEL_MANIFEST,
  BergamotTranslationProvider,
  BergamotWorkerHost,
  MAX_LOADED_MODELS,
  createBergamotWorkerMessageHandler,
  resolveBergamotWasmAssets,
  type BergamotLoadedModel,
  type BergamotModelListItem,
  type BergamotWorkerProcess,
  type BergamotWorkerRequest,
  type BergamotWorkerResponse,
} from '@yumeshelf/translator/bergamot';

class FakeUtilityProcess extends EventEmitter implements BergamotWorkerProcess {
  readonly pid?: number;
  readonly sentMessages: BergamotWorkerRequest[] = [];
  readonly killSpy = vi.fn<() => boolean>(() => {
    if (this.autoExitOnKill) {
      queueMicrotask(() => this.emitExit(0));
    }
    return true;
  });
  autoExitOnKill = true;
  #exited = false;
  onPostMessage?: (msg: BergamotWorkerRequest, proc: FakeUtilityProcess) => void;

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  postMessage(message: unknown): void {
    const req = message as BergamotWorkerRequest;
    this.sentMessages.push(req);
    this.onPostMessage?.(req, this);
  }

  kill(): boolean {
    return this.killSpy();
  }

  emitReady(): void {
    this.emit('message', { type: 'ready' } satisfies BergamotWorkerResponse);
  }

  emitResponse(res: BergamotWorkerResponse): void {
    this.emit('message', res);
  }

  emitExit(code: number): void {
    if (this.#exited) return;
    this.#exited = true;
    this.emit('exit', code);
  }
}

function makeFakeModelManager(installedPairs: readonly string[]) {
  const installedSet = new Set(installedPairs);
  return {
    manifest: BERGAMOT_MODEL_MANIFEST,
    listModels: vi.fn(async (): Promise<BergamotModelListItem[]> =>
      BERGAMOT_MODEL_MANIFEST.map((entry) => ({
        pairId: entry.pairId,
        from: entry.from,
        to: entry.to,
        version: entry.version,
        license: entry.license,
        totalBytes: entry.totalBytes,
        state: installedSet.has(entry.pairId)
          ? { kind: 'installed' as const, sizeBytes: entry.totalBytes }
          : { kind: 'not-installed' as const },
      }))
    ),
    getInstalledModelFiles: vi.fn(async (pairId: string) => {
      if (!installedSet.has(pairId)) return null;
      return {
        pairId,
        dir: `/models/${pairId}`,
        sizeBytes: 1000,
        files: { model: `/models/${pairId}/model.bin.gz` },
      };
    }),
  };
}

function makeLogger() {
  return {
    warn: vi.fn<(message: string, context?: Readonly<Record<string, unknown>>) => void>(),
    error: vi.fn<(message: string, context?: Readonly<Record<string, unknown>>) => void>(),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('resolveBergamotWasmAssets', () => {
  it('resolves unpackaged dev paths and rewrites packaged app.asar paths across POSIX and Windows separators', () => {
    expect(
      resolveBergamotWasmAssets('/repo/node_modules/@browsermt/bergamot-translator/package.json')
    ).toEqual({
      workerScriptPath: '/repo/node_modules/@browsermt/bergamot-translator/worker/bergamot-translator-worker.js',
      wasmPath: '/repo/node_modules/@browsermt/bergamot-translator/worker/bergamot-translator-worker.wasm',
    });

    expect(
      resolveBergamotWasmAssets('/opt/YumeShelf/resources/app.asar/node_modules/@browsermt/bergamot-translator/package.json')
    ).toEqual({
      workerScriptPath:
        '/opt/YumeShelf/resources/app.asar.unpacked/node_modules/@browsermt/bergamot-translator/worker/bergamot-translator-worker.js',
      wasmPath:
        '/opt/YumeShelf/resources/app.asar.unpacked/node_modules/@browsermt/bergamot-translator/worker/bergamot-translator-worker.wasm',
    });

    expect(
      resolveBergamotWasmAssets(
        'C:\\Program Files\\YumeShelf\\resources\\app.asar\\node_modules\\@browsermt\\bergamot-translator\\package.json'
      )
    ).toEqual({
      workerScriptPath:
        'C:\\Program Files\\YumeShelf\\resources\\app.asar.unpacked\\node_modules\\@browsermt\\bergamot-translator\\worker\\bergamot-translator-worker.js',
      wasmPath:
        'C:\\Program Files\\YumeShelf\\resources\\app.asar.unpacked\\node_modules\\@browsermt\\bergamot-translator\\worker\\bergamot-translator-worker.wasm',
    });

    // Unrelated segments containing app.asar prefix are not mutated
    expect(
      resolveBergamotWasmAssets('/opt/my-app.asar.bak/node_modules/@browsermt/bergamot-translator/package.json')
    ).toEqual({
      workerScriptPath:
        '/opt/my-app.asar.bak/node_modules/@browsermt/bergamot-translator/worker/bergamot-translator-worker.js',
      wasmPath:
        '/opt/my-app.asar.bak/node_modules/@browsermt/bergamot-translator/worker/bergamot-translator-worker.wasm',
    });
  });
});

describe('bergamot-worker LRU model cache & message handler', () => {
  it('caps loaded models at MAX_LOADED_MODELS = 2, evicts and disposes oldest pair before loading 3rd, and reports loadedPairs', async () => {
    expect(MAX_LOADED_MODELS).toBe(2);
    const disposedOrder: string[] = [];
    const responses: BergamotWorkerResponse[] = [];

    const handler = createBergamotWorkerMessageHandler({
      loadModel: async (pairId): Promise<BergamotLoadedModel> => ({
        translate: (texts) => texts.map((t) => `[${pairId}]${t}`),
        dispose: () => {
          disposedOrder.push(pairId);
        },
      }),
      postMessage: (res) => responses.push(res),
    });

    await handler.handleMessage({
      type: 'translate',
      requestId: 'r1',
      pairId: 'ja-en',
      modelDir: '/m/ja-en',
      texts: ['あ'],
    });
    await handler.handleMessage({
      type: 'translate',
      requestId: 'r2',
      pairId: 'en-vi',
      modelDir: '/m/en-vi',
      texts: ['a'],
    });
    expect(handler.getLoadedPairs()).toEqual(['ja-en', 'en-vi']);
    expect(disposedOrder).toEqual([]);

    // Loading 3rd pair must evict and dispose 'ja-en'
    await handler.handleMessage({
      type: 'translate',
      requestId: 'r3',
      pairId: 'zh-en',
      modelDir: '/m/zh-en',
      texts: ['中'],
    });
    expect(disposedOrder).toEqual(['ja-en']);
    expect(handler.getLoadedPairs()).toEqual(['en-vi', 'zh-en']);
    expect(responses[2]).toMatchObject({
      type: 'result',
      requestId: 'r3',
      loadedPairs: ['en-vi', 'zh-en'],
    });
  });

  it('deduplicates concurrent same-pair loads and prevents evicting models currently in use', async () => {
    const loadCalls: string[] = [];
    const disposed: string[] = [];
    const responses: BergamotWorkerResponse[] = [];
    const releaseTranslates: Record<string, Array<() => void>> = {
      'ja-en': [],
      'en-vi': [],
      'zh-en': [],
    };
    const translateStarted: Record<string, Promise<void>> = {};
    const markStarted: Record<string, () => void> = {};

    for (const pair of ['ja-en', 'en-vi', 'zh-en']) {
      translateStarted[pair] = new Promise<void>((resolve) => {
        markStarted[pair] = resolve;
      });
    }

    const handler = createBergamotWorkerMessageHandler({
      maxLoadedModels: 2,
      loadModel: async (pairId): Promise<BergamotLoadedModel> => {
        loadCalls.push(pairId);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          translate: async (texts) => {
            markStarted[pairId]?.();
            await new Promise<void>((resolve) => {
              releaseTranslates[pairId]?.push(resolve);
            });
            return texts.map((t) => `[${pairId}]${t}`);
          },
          dispose: () => {
            disposed.push(pairId);
          },
        };
      },
      postMessage: (res) => responses.push(res),
    });

    // Two concurrent requests for the same pair should only load once
    const p1 = handler.handleMessage({
      type: 'translate',
      requestId: 'r1',
      pairId: 'ja-en',
      modelDir: '/m/ja-en',
      texts: ['あ'],
    });
    const p2 = handler.handleMessage({
      type: 'translate',
      requestId: 'r2',
      pairId: 'ja-en',
      modelDir: '/m/ja-en',
      texts: ['い'],
    });
    const p3 = handler.handleMessage({
      type: 'translate',
      requestId: 'r3',
      pairId: 'en-vi',
      modelDir: '/m/en-vi',
      texts: ['a'],
    });

    await Promise.all([translateStarted['ja-en'], translateStarted['en-vi']]);
    expect(loadCalls.filter((id) => id === 'ja-en')).toHaveLength(1);
    expect(handler.getLoadedPairs()).toHaveLength(2);

    // 3rd distinct pair must wait while both loaded models are in use (no eviction yet)
    const p4 = handler.handleMessage({
      type: 'translate',
      requestId: 'r4',
      pairId: 'zh-en',
      modelDir: '/m/zh-en',
      texts: ['中'],
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(disposed).toEqual([]);
    expect(loadCalls.includes('zh-en')).toBe(false);

    // Releasing en-vi allows zh-en to evict en-vi while ja-en is still in use
    for (const release of releaseTranslates['en-vi']) release();
    await p3;
    await translateStarted['zh-en'];
    expect(disposed).toEqual(['en-vi']);
    expect(handler.getLoadedPairs()).toEqual(['ja-en', 'zh-en']);

    for (const release of releaseTranslates['ja-en']) release();
    for (const release of releaseTranslates['zh-en']) release();
    await Promise.all([p1, p2, p4]);
    expect(responses.filter((r) => r.type === 'result')).toHaveLength(4);
  });

  it('includes loadedPairs on error responses and updates BergamotWorkerHost tracking even on error', async () => {
    const responses: BergamotWorkerResponse[] = [];
    const handler = createBergamotWorkerMessageHandler({
      loadModel: async (): Promise<BergamotLoadedModel> => ({
        translate: async () => {
          throw new Error('WASM decode error');
        },
        dispose: () => {},
      }),
      postMessage: (res) => responses.push(res),
    });

    await handler.handleMessage({
      type: 'translate',
      requestId: 'err-1',
      pairId: 'ja-en',
      modelDir: '/m/ja-en',
      texts: ['あ'],
    });
    expect(responses[0]).toMatchObject({
      type: 'error',
      requestId: 'err-1',
      code: 'TRANSLATE_FAILED',
      loadedPairs: ['ja-en'],
    });

    // Verify BergamotWorkerHost updates loadedPairs on error responses
    const host = new BergamotWorkerHost({
      spawnProcess: () => {
        const proc = new FakeUtilityProcess(3030);
        proc.onPostMessage = (msg, p) => {
          if (msg.type === 'translate') {
            p.emitResponse({
              type: 'error',
              requestId: msg.requestId,
              code: 'TRANSLATE_FAILED',
              message: 'WASM decode error',
              loadedPairs: ['ja-en'],
            });
          }
        };
        queueMicrotask(() => proc.emitReady());
        return proc;
      },
    });

    await expect(host.translate('ja-en', '/m/ja-en', ['あ'])).rejects.toThrow('WASM decode error');
    expect(host.getStatus().loadedPairs).toEqual(['ja-en']);
    await host.dispose();
  });
});

describe('BergamotWorkerHost lifecycle, teardown & diagnostics', () => {
  it('enforces single-flight spawn for concurrent translate() calls and updates loadedPairs from worker responses', async () => {
    const procs: FakeUtilityProcess[] = [];
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(1001);
      proc.onPostMessage = (msg, p) => {
        if (msg.type === 'translate') {
          p.emitResponse({
            type: 'result',
            requestId: msg.requestId,
            translations: msg.texts.map((t) => `TR:${t}`),
            loadedPairs: [msg.pairId],
          });
        }
      };
      procs.push(proc);
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({ spawnProcess });
    const [r1, r2] = await Promise.all([
      host.translate('ja-en', '/m/ja-en', ['金']),
      host.translate('ja-en', '/m/ja-en', ['銀']),
    ]);

    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(['TR:金']);
    expect(r2).toEqual(['TR:銀']);
    expect(host.getStatus()).toMatchObject({
      loaded: true,
      loadedPairs: ['ja-en'],
      pid: 1001,
    });

    await host.dispose();
  });

  it('rejects pre-aborted AbortSignal with ABORTED without spawning a worker', async () => {
    const spawnProcess = vi.fn();
    const host = new BergamotWorkerHost({ spawnProcess });
    const controller = new AbortController();
    controller.abort();

    await expect(host.translate('ja-en', '/m/ja-en', ['金'], controller.signal)).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'ABORTED'
    );
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('rejects with WORKER_CRASHED when worker exits before ready and logs sanitized error diagnostics', async () => {
    const logger = makeLogger();
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(2002);
      queueMicrotask(() => proc.emitExit(137));
      return proc;
    });

    const host = new BergamotWorkerHost({ spawnProcess, logger });
    await expect(host.translate('ja-en', '/m/ja-en', ['金'])).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'WORKER_CRASHED'
    );

    expect(logger.error).toHaveBeenCalledWith(
      '[bergamot-worker] Unexpected worker exit',
      expect.objectContaining({
        exitCode: 137,
        pid: 2002,
        pendingRequests: 0,
      })
    );
  });

  it('times out worker startup at startTimeoutMs, escalates through stopping, rejects WORKER_CRASHED, and allows clean respawn', async () => {
    vi.useFakeTimers();
    const logger = makeLogger();
    let spawnCount = 0;

    const spawnProcess = vi.fn(() => {
      spawnCount += 1;
      const proc = new FakeUtilityProcess(3000 + spawnCount);
      if (spawnCount === 2) {
        proc.onPostMessage = (msg, p) => {
          if (msg.type === 'translate') {
            p.emitResponse({
              type: 'result',
              requestId: msg.requestId,
              translations: msg.texts.map((t) => `OK:${t}`),
              loadedPairs: [msg.pairId],
            });
          }
        };
        queueMicrotask(() => proc.emitReady());
      }
      // First spawn never emits ready
      return proc;
    });

    const host = new BergamotWorkerHost({
      spawnProcess,
      logger,
      startTimeoutMs: 5_000,
      killGraceMs: 500,
    });

    const first = host.translate('ja-en', '/m/ja-en', ['金']);
    const firstAssert = expect(first).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'WORKER_CRASHED'
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await firstAssert;

    // Flush microtask for child.kill() -> exit
    await vi.advanceTimersByTimeAsync(10);

    expect(logger.error).toHaveBeenCalledWith(
      '[bergamot-worker] Worker startup timed out',
      expect.objectContaining({ pid: 3001, startTimeoutMs: 5_000 })
    );

    // Subsequent call cleanly respawns
    const second = await host.translate('ja-en', '/m/ja-en', ['金']);
    expect(second).toEqual(['OK:金']);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    await host.dispose();
  });

  it('rejects in-flight translate() with ABORTED (not WORKER_CRASHED) on unload(), and blocks post-dispose spawns', async () => {
    const procs: FakeUtilityProcess[] = [];
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(4001);
      procs.push(proc);
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({ spawnProcess });
    const inFlight = host.translate('ja-en', '/m/ja-en', ['金']);

    // Wait for worker ready + translate message dispatched
    await new Promise((r) => setTimeout(r, 10));
    const unloadPromise = host.unload();

    await expect(inFlight).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'ABORTED'
    );
    await unloadPromise;
    expect(host.getStatus().loaded).toBe(false);

    await host.dispose();
    await expect(host.translate('ja-en', '/m/ja-en', ['金'])).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'ABORTED'
    );
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('cleans up AbortSignal listeners across multiple sequential chunks (zero listener leaks)', async () => {
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(5001);
      proc.onPostMessage = (msg, p) => {
        if (msg.type === 'translate') {
          p.emitResponse({
            type: 'result',
            requestId: msg.requestId,
            translations: msg.texts.map((t) => `T:${t}`),
          });
        }
      };
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({ spawnProcess });
    const controller = new AbortController();

    for (let i = 0; i < 5; i++) {
      await host.translate('ja-en', '/m/ja-en', [`item-${i}`], controller.signal);
    }

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    await host.dispose();
  });

  it('sanitizes user paths in worker error responses', async () => {
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(5100);
      proc.onPostMessage = (msg, p) => {
        if (msg.type === 'translate') {
          p.emitResponse({
            type: 'error',
            requestId: msg.requestId,
            code: 'MODEL_LOAD_FAILED',
            message: 'Failed to open C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\models\\ja-en\\model.bin',
          });
        }
      };
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({ spawnProcess, sanitizeMessage: sanitizeUserPaths });
    await expect(host.translate('ja-en', '/m/ja-en', ['金'])).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof TranslationError)) return false;
      expect(err.message).toContain('<USER_DIR>');
      expect(err.message).not.toContain('alice');
      return true;
    });
    await host.dispose();
  });

  it('recovers cleanly with respawn after unexpected mid-flight crash', async () => {
    const logger = makeLogger();
    let count = 0;
    const spawnProcess = vi.fn(() => {
      count += 1;
      const proc = new FakeUtilityProcess(6000 + count);
      proc.onPostMessage = (msg, p) => {
        if (msg.type === 'translate') {
          if (count === 1) {
            p.emitExit(139);
          } else {
            p.emitResponse({
              type: 'result',
              requestId: msg.requestId,
              translations: ['Gold'],
              loadedPairs: ['ja-en'],
            });
          }
        }
      };
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({ spawnProcess, logger });

    await expect(host.translate('ja-en', '/m/ja-en', ['金'])).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'WORKER_CRASHED'
    );
    expect(logger.error).toHaveBeenCalledWith(
      '[bergamot-worker] Unexpected worker exit',
      expect.objectContaining({ exitCode: 139, pid: 6001, pendingRequests: 1 })
    );

    const recovered = await host.translate('ja-en', '/m/ja-en', ['金']);
    expect(recovered).toEqual(['Gold']);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    await host.dispose();
  });

  it('escalates two-stage teardown (zero-arg child.kill() -> killGraceMs -> forceKillPid) and handles ESRCH cleanly', async () => {
    vi.useFakeTimers();
    const logger = makeLogger();
    const procs: FakeUtilityProcess[] = [];

    const forceKillPid = vi.fn((_pid: number) => {
      throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
    });

    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(7001);
      proc.autoExitOnKill = false; // Simulate hung worker ignoring SIGTERM
      procs.push(proc);
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({
      spawnProcess,
      forceKillPid,
      logger,
      cancelGraceMs: 200,
      killGraceMs: 300,
    });

    const controller = new AbortController();
    const reqPromise = host.translate('ja-en', '/m/ja-en', ['金'], controller.signal);
    await vi.advanceTimersByTimeAsync(10);

    // Abort mid-flight on hung worker
    controller.abort();
    const reqAssert = expect(reqPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof TranslationError && err.code === 'ABORTED'
    );

    // Advance past cancelGraceMs (200ms) -> triggers stage 1 child.kill() with 0 args
    await vi.advanceTimersByTimeAsync(200);
    await reqAssert;
    expect(procs[0].killSpy).toHaveBeenCalledTimes(1);
    expect(procs[0].killSpy).toHaveBeenCalledWith();

    // Advance past killGraceMs (300ms) -> triggers stage 2 forceKillPid(7001) with ESRCH
    await vi.advanceTimersByTimeAsync(300);
    expect(forceKillPid).toHaveBeenCalledWith(7001);
    expect(logger.warn).toHaveBeenCalledWith(
      '[bergamot-worker] Escalating to SIGKILL after grace timeout',
      expect.objectContaining({ pid: 7001, reason: 'cancel-escalation' })
    );
    expect(host.getStatus().loaded).toBe(false);
  });

  it('auto-unloads on idle timeout, resets on activity, and reschedules armed timer on setIdleTimeoutMs()', async () => {
    vi.useFakeTimers();
    const procs: FakeUtilityProcess[] = [];
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(8001);
      proc.onPostMessage = (msg, p) => {
        if (msg.type === 'translate') {
          p.emitResponse({
            type: 'result',
            requestId: msg.requestId,
            translations: msg.texts,
          });
        }
      };
      procs.push(proc);
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const host = new BergamotWorkerHost({
      spawnProcess,
      idleTimeoutMs: 10_000,
    });

    await host.translate('ja-en', '/m/ja-en', ['金']);
    expect(host.getStatus().loaded).toBe(true);

    // Reschedule armed idle timer from 10_000ms down to 2_000ms
    host.setIdleTimeoutMs(2_000);
    expect(host.getStatus().idleTimeoutMs).toBe(2_000);

    await vi.advanceTimersByTimeAsync(1_900);
    expect(host.getStatus().loaded).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    expect(procs[0].killSpy).toHaveBeenCalledTimes(1);
    expect(host.getStatus().loaded).toBe(false);
  });
});

describe('BergamotTranslationProvider & FileTranslationCache integration', () => {
  it('exposes single-threaded ProviderBatchLimits and handles empty/noop pass-through with zero worker spawns', async () => {
    const spawnProcess = vi.fn();
    const workerHost = new BergamotWorkerHost({ spawnProcess });
    const modelManager = makeFakeModelManager(['ja-en']);
    const provider = new BergamotTranslationProvider({ modelManager, workerHost });

    expect(provider.limits.maxConcurrency).toBe(1);
    expect(provider.limits.interChunkDelayMs).toBe(0);
    expect(provider.limits.maxItemsPerBatch).toBeLessThanOrEqual(50);

    const controller = new AbortController();
    expect(
      await provider.translateChunk([], { targetLang: 'en', signal: controller.signal, deadlineMs: Date.now() + 5000 })
    ).toEqual([]);

    const noopProvider = new BergamotTranslationProvider({
      modelManager,
      workerHost,
      detectSourceLang: () => 'en-US',
    });
    expect(
      await noopProvider.translateChunk(['Health', 'Mana'], {
        targetLang: 'en',
        signal: controller.signal,
        deadlineMs: Date.now() + 5000,
      })
    ).toEqual(['Health', 'Mana']);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('executes direct single-hop and two-hop English pivot translation preserving 1-to-1 ordering', async () => {
    const calls: Array<{ pairId: string; texts: readonly string[] }> = [];
    const spawnProcess = vi.fn(() => {
      const proc = new FakeUtilityProcess(9001);
      proc.onPostMessage = (msg, p) => {
        if (msg.type === 'translate') {
          calls.push({ pairId: msg.pairId, texts: msg.texts });
          const translations =
            msg.pairId === 'ja-en'
              ? msg.texts.map((t) => (t === 'ゴールド' ? 'Gold' : 'Sword'))
              : msg.texts.map((t) => (t === 'Gold' ? 'Vàng' : 'Kiếm'));
          p.emitResponse({
            type: 'result',
            requestId: msg.requestId,
            translations,
            loadedPairs: [msg.pairId],
          });
        }
      };
      queueMicrotask(() => proc.emitReady());
      return proc;
    });

    const workerHost = new BergamotWorkerHost({ spawnProcess });
    const modelManager = makeFakeModelManager(['ja-en', 'en-vi']);
    const provider = new BergamotTranslationProvider({ modelManager, workerHost });
    const controller = new AbortController();

    const direct = await provider.translateChunk(['ゴールド', '剣'], {
      targetLang: 'en',
      signal: controller.signal,
      deadlineMs: Date.now() + 5000,
    });
    expect(direct).toEqual(['Gold', 'Sword']);

    const pivot = await provider.translateChunk(['ゴールド', '剣'], {
      targetLang: 'vi',
      signal: controller.signal,
      deadlineMs: Date.now() + 5000,
    });
    expect(pivot).toEqual(['Vàng', 'Kiếm']);
    expect(calls.slice(-2).map((c) => c.pairId)).toEqual(['ja-en', 'en-vi']);

    await workerHost.dispose();
  });

  it('fails fast with INVALID_RESPONSE when pivot hop 1 returns wrong length without dispatching hop 2', async () => {
    const translateSpy = vi.fn(async () => ['OnlyOne']);
    const workerHost = {
      ensureReady: vi.fn(async () => {}),
      translate: translateSpy,
    };
    const modelManager = makeFakeModelManager(['ja-en', 'en-vi']);
    const provider = new BergamotTranslationProvider({ modelManager, workerHost });

    await expect(
      provider.translateChunk(['ゴールド', '剣'], {
        targetLang: 'vi',
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 5000,
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof TranslationError && err.code === 'INVALID_RESPONSE');

    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(translateSpy).toHaveBeenCalledWith('ja-en', '/models/ja-en', ['ゴールド', '剣'], expect.any(AbortSignal));
  });

  it('honors AbortSignal between pivot hops without dispatching hop 2', async () => {
    const controller = new AbortController();
    const translateSpy = vi.fn(async () => {
      controller.abort();
      return ['Gold'];
    });
    const workerHost = {
      ensureReady: vi.fn(async () => {}),
      translate: translateSpy,
    };
    const modelManager = makeFakeModelManager(['ja-en', 'en-vi']);
    const provider = new BergamotTranslationProvider({ modelManager, workerHost });

    await expect(
      provider.translateChunk(['ゴールド'], {
        targetLang: 'vi',
        signal: controller.signal,
        deadlineMs: Date.now() + 5000,
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof TranslationError && err.code === 'ABORTED');

    expect(translateSpy).toHaveBeenCalledTimes(1);
  });

  it('throws MODEL_MISSING with exact missingPairs for missing direct or pivot models, and validates testConnection()', async () => {
    let clock = 100;
    const workerHost = {
      ensureReady: vi.fn(async () => {
        clock += 25;
      }),
      translate: vi.fn(),
    };

    // Missing pivot half
    const partialManager = makeFakeModelManager(['ja-en']);
    const partialProvider = new BergamotTranslationProvider({
      modelManager: partialManager,
      workerHost,
      now: () => clock,
    });

    await expect(
      partialProvider.translateChunk(['ゴールド'], {
        targetLang: 'vi',
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 5000,
      })
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof TranslationError)) return false;
      expect(err.code).toBe('MODEL_MISSING');
      expect(err.missingPairs).toEqual(['en-vi']);
      return true;
    });

    // testConnection succeeds when at least one model is installed
    const connOk = await partialProvider.testConnection({ signal: new AbortController().signal });
    expect(connOk).toEqual({ ok: true, latencyMs: 25 });

    // testConnection throws MODEL_MISSING when zero models installed
    const emptyManager = makeFakeModelManager([]);
    const emptyProvider = new BergamotTranslationProvider({
      modelManager: emptyManager,
      workerHost,
    });
    await expect(
      emptyProvider.testConnection({ signal: new AbortController().signal })
    ).rejects.toSatisfy((err: unknown) => err instanceof TranslationError && err.code === 'MODEL_MISSING');
  });

  it('bypasses worker spawn completely on FileTranslationCache hits', async () => {
    const spawnProcess = vi.fn();
    const workerHost = new BergamotWorkerHost({ spawnProcess });
    const modelManager = makeFakeModelManager(['ja-en']);
    const provider = new BergamotTranslationProvider({ modelManager, workerHost });

    const cache = {
      getMany: vi.fn(async () => new Map([['ゴールド', 'Gold']])),
      setMany: vi.fn(async () => {}),
    };

    const pipeline = new TranslationPipeline({ provider, cache });
    const result = await pipeline.translateBatch(['ゴールド'], { targetLang: 'en' });

    expect(result).toEqual({ ゴールド: 'Gold' });
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});
