import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { fork, type ChildProcess, type ForkOptions } from 'node:child_process';
import { isPlainObject } from '../../shared/object-guards';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';

const ICON_WORKER_BOOT_MAX_ATTEMPTS = 5;
const DEFAULT_BOOT_TIMEOUT_MS = 4000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 10000;
const DEFAULT_KILL_TIMEOUT_MS = 500;
const DEFAULT_BOOT_FAILURE_COOLDOWN_MS = 30_000;

function toUnpackedAsarPath(targetPath: string): string {
  return targetPath.replace(/(^|[\\/])app\.asar(?=[\\/]|$)/, '$1app.asar.unpacked');
}

function sanitizePositiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function resolveIconWorkerScriptPath(
  sourceRootDir: string,
  existsSyncFn: (filePath: string) => boolean = fsSync.existsSync,
  targetPlatform: NodeJS.Platform = process.platform
): string {
  const pathApi = targetPlatform === 'win32' ? path.win32 : path.posix;
  const primary = pathApi.join(sourceRootDir, 'main', 'icon-pipeline', 'icon-extractor-worker.js');
  const unpackedPrimary = toUnpackedAsarPath(primary);
  if (unpackedPrimary !== primary && existsSyncFn(unpackedPrimary)) {
    return unpackedPrimary;
  }
  if (existsSyncFn(primary)) {
    return primary;
  }
  const distFallback = pathApi.join(
    sourceRootDir,
    'dist',
    'main',
    'icon-pipeline',
    'icon-extractor-worker.js'
  );
  if (existsSyncFn(distFallback)) {
    return distFallback;
  }
  return unpackedPrimary;
}

export interface WorkerPoolAppInterface {
  getAppPath(): string;
}

export interface WorkerPoolOptions {
  readonly app: WorkerPoolAppInterface;
  readonly sourceRootDir: string;
  readonly bootTimeoutMs?: number;
  readonly extractTimeoutMs?: number;
  readonly killTimeoutMs?: number;
  readonly bootFailureCooldownMs?: number;
  readonly targetPlatform?: NodeJS.Platform;
  readonly forkImpl?: (
    modulePath: string,
    args?: readonly string[],
    options?: ForkOptions
  ) => ChildProcess;
  readonly existsSync?: (filePath: string) => boolean;
}

export interface WorkerExtractionMeta {
  readonly cause?: string;
  readonly requestId?: string | number;
  readonly mode?: string;
  readonly platform?: NodeJS.Platform;
  readonly workerPid?: number;
  readonly pid?: number;
  readonly code?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly rawLength?: number;
  readonly durationMs?: number;
  readonly error?: string;
}

export interface WorkerExtractionResult {
  readonly base64: string;
  readonly meta: WorkerExtractionMeta | null;
}

export interface WorkerPool {
  enqueueExtraction(targetPath: string, signal?: AbortSignal): Promise<WorkerExtractionResult>;
  buildExtractFileIconPath(): string;
  processExtractionQueue(): Promise<void>;
  dispose(): Promise<void>;
}

type WorkerSlotLifecycle =
  | {
      readonly status: 'booting';
      bootTimer: NodeJS.Timeout | null;
      settleBoot: ((ok: boolean) => void) | null;
    }
  | { readonly status: 'ready' }
  | { readonly status: 'disposed'; readonly lastError?: unknown };

interface ManagedWorkerSlot {
  readonly workerId: number;
  readonly process: ChildProcess;
  lifecycle: WorkerSlotLifecycle;
  readonly detachListeners: () => void;
}

interface QueueItem {
  readonly id: number;
  readonly path: string;
  readonly extPath: string;
  readonly signal?: AbortSignal;
  readonly resolve: (value: WorkerExtractionResult) => void;
  readonly enqueuedAt: number;
  sentAt?: number;
  slot?: ManagedWorkerSlot;
  timeout?: NodeJS.Timeout;
  settled: boolean;
  cleanupAbort: (() => void) | null;
}

interface PendingRequest {
  readonly req: QueueItem;
  readonly slot: ManagedWorkerSlot;
  readonly timeout: NodeJS.Timeout;
}

const noopErrorHandler = (): void => {};

function parseWorkerResponseMeta(raw: unknown): WorkerExtractionMeta | null {
  if (!isPlainObject(raw)) return null;
  return {
    ...(typeof raw.cause === 'string' ? { cause: raw.cause } : {}),
    ...(typeof raw.requestId === 'string' || typeof raw.requestId === 'number'
      ? { requestId: raw.requestId }
      : {}),
    ...(typeof raw.mode === 'string' ? { mode: raw.mode } : {}),
    ...(typeof raw.workerPid === 'number' ? { workerPid: raw.workerPid } : {}),
    ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
    ...(typeof raw.code === 'number' || raw.code === null ? { code: raw.code } : {}),
    ...(typeof raw.rawLength === 'number' ? { rawLength: raw.rawLength } : {}),
    ...(typeof raw.durationMs === 'number' ? { durationMs: raw.durationMs } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
  };
}

export function createWorkerPool(options: WorkerPoolOptions): WorkerPool {
  const { app, sourceRootDir } = options;
  const bootTimeoutMs = sanitizePositiveTimeout(options.bootTimeoutMs, DEFAULT_BOOT_TIMEOUT_MS);
  const extractTimeoutMs = sanitizePositiveTimeout(
    options.extractTimeoutMs,
    DEFAULT_EXTRACT_TIMEOUT_MS
  );
  const killTimeoutMs = sanitizePositiveTimeout(options.killTimeoutMs, DEFAULT_KILL_TIMEOUT_MS);
  const bootFailureCooldownMs =
    typeof options.bootFailureCooldownMs === 'number' &&
    Number.isFinite(options.bootFailureCooldownMs) &&
    options.bootFailureCooldownMs >= 0
      ? options.bootFailureCooldownMs
      : DEFAULT_BOOT_FAILURE_COOLDOWN_MS;
  const targetPlatform = options.targetPlatform ?? process.platform;
  const pathApi = targetPlatform === 'win32' ? path.win32 : path.posix;
  const forkImpl = options.forkImpl ?? fork;
  const existsSync = options.existsSync ?? fsSync.existsSync;

  const iconWorkers: ManagedWorkerSlot[] = [];
  const pendingIconRequests = new Map<string | number, PendingRequest>();
  const extractionQueue = new Set<QueueItem>();
  const terminatingBySlot = new Map<ManagedWorkerSlot, Promise<void>>();

  let workerIdCounter = 0;
  let iconReqIdCounter = 0;
  let activeExtractionReq: QueueItem | null = null;
  let isExtracting = false;
  let disposed = false;
  let workerBootstrapPromise: Promise<ManagedWorkerSlot> | null = null;
  let bootFailureCooldown: { readonly untilMs: number; readonly error: string } | null = null;

  let cachedExtractFileIconKey: string | null = null;
  let cachedExtractFileIconPath: string | null = null;

  function buildExtractFileIconPath(): string {
    const appPath = app.getAppPath();
    if (cachedExtractFileIconKey === appPath && cachedExtractFileIconPath !== null) {
      return cachedExtractFileIconPath;
    }
    const candidate = pathApi.join(appPath, 'node_modules', 'extract-file-icon');
    const unpackedCandidate = toUnpackedAsarPath(candidate);
    let resolved = unpackedCandidate;
    if (
      (unpackedCandidate !== candidate && existsSync(unpackedCandidate)) ||
      existsSync(candidate)
    ) {
      resolved = unpackedCandidate;
    } else {
      const devCandidate = pathApi.join(appPath, '..', 'node_modules', 'extract-file-icon');
      if (existsSync(devCandidate)) {
        resolved = devCandidate;
      }
    }
    cachedExtractFileIconKey = appPath;
    cachedExtractFileIconPath = resolved;
    return resolved;
  }

  function transitionToDisposed(slot: ManagedWorkerSlot, error?: unknown): void {
    const prev = slot.lifecycle;
    if (prev.status === 'disposed') return;
    slot.lifecycle =
      error !== undefined ? { status: 'disposed', lastError: error } : { status: 'disposed' };
    if (prev.status === 'booting') {
      if (prev.bootTimer !== null) {
        clearTimeout(prev.bootTimer);
      }
      prev.settleBoot?.(false);
    }
  }

  function transitionToReady(slot: ManagedWorkerSlot): void {
    if (disposed || slot.lifecycle.status !== 'booting') return;
    const prev = slot.lifecycle;
    slot.lifecycle = { status: 'ready' };
    if (prev.bootTimer !== null) {
      clearTimeout(prev.bootTimer);
    }
    prev.settleBoot?.(true);
  }

  function terminateWorker(slot: ManagedWorkerSlot): Promise<void> {
    const existing = terminatingBySlot.get(slot);
    if (existing) return existing;

    const worker = slot.process;
    slot.detachListeners();
    worker.off('error', noopErrorHandler);
    worker.on('error', noopErrorHandler);

    if (worker.exitCode != null || worker.signalCode != null) {
      return Promise.resolve();
    }

    let settled = false;
    const terminationPromise = new Promise<void>((resolve) => {
      let killTimer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        worker.off('exit', finish);
        terminatingBySlot.delete(slot);
        resolve();
      };

      worker.once('exit', finish);
      killTimer = setTimeout(() => {
        try {
          if (worker.exitCode == null && worker.signalCode == null) {
            worker.kill('SIGKILL');
          }
        } catch {
          // Ignore ESRCH/EPERM on forced kill
        } finally {
          finish();
        }
      }, killTimeoutMs);
      killTimer.unref?.();

      try {
        worker.kill();
      } catch {
        finish();
      }
    });

    if (!settled) {
      terminatingBySlot.set(slot, terminationPromise);
    }
    return terminationPromise;
  }

  function recycleWorker(slot: ManagedWorkerSlot, _reason: string): void {
    const idx = iconWorkers.indexOf(slot);
    if (idx > -1) iconWorkers.splice(idx, 1);
    transitionToDisposed(slot);
    void terminateWorker(slot);
  }

  function createIconWorker(): ManagedWorkerSlot {
    const workerId = ++workerIdCounter;
    const workerPath = resolveIconWorkerScriptPath(sourceRootDir, existsSync, targetPlatform);

    const worker = forkImpl(workerPath, [], {
      execPath: process.execPath,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      },
    });

    const onStdoutData = (data: unknown): void => {
      try {
        process.stdout.write(`[NW${workerId} STDOUT] ${sanitizeUserPaths(data)}`);
      } catch {
        // Ignore synchronous EPIPE on detached/closed pipe
      }
    };
    const onStderrData = (data: unknown): void => {
      try {
        process.stderr.write(`[NW${workerId} STDERR] ${sanitizeUserPaths(data)}`);
      } catch {
        // Ignore synchronous EPIPE on detached/closed pipe
      }
    };

    const onMessage = (rawMsg: unknown): void => {
      if (disposed || slot.lifecycle.status === 'disposed') return;
      if (!isPlainObject(rawMsg)) return;
      if (rawMsg.type === 'ready') {
        transitionToReady(slot);
        return;
      }
      const msgId = rawMsg.id;
      if (typeof msgId !== 'number' && typeof msgId !== 'string') return;
      const pending = pendingIconRequests.get(msgId);
      if (!pending || pending.slot !== slot) return;

      clearTimeout(pending.timeout);
      pendingIconRequests.delete(msgId);
      if (!pending.req.settled) {
        pending.req.settled = true;
        pending.req.resolve({
          base64: typeof rawMsg.base64 === 'string' ? rawMsg.base64 : '',
          meta: parseWorkerResponseMeta(rawMsg.meta),
        });
      }
      if (activeExtractionReq === pending.req) {
        activeExtractionReq = null;
        isExtracting = false;
        if (!disposed) {
          void processExtractionQueue();
        }
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (disposed || slot.lifecycle.status === 'disposed') return;
      const prevStatus = slot.lifecycle.status;
      transitionToDisposed(
        slot,
        prevStatus === 'booting'
          ? new Error(
              `Icon worker exited during boot (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
            )
          : undefined
      );
      try {
        console.error('[MAIN][NODE-WORKER] Worker exited:', {
          workerId: slot.workerId,
          workerPid: worker.pid,
          code,
          signal,
          status: prevStatus,
        });
      } catch {
        // Non-blocking diagnostic sink
      }
      if (prevStatus === 'ready') {
        const idx = iconWorkers.indexOf(slot);
        if (idx > -1) iconWorkers.splice(idx, 1);
        for (const [pendingId, pending] of pendingIconRequests.entries()) {
          if (pending.slot !== slot) continue;
          clearTimeout(pending.timeout);
          pendingIconRequests.delete(pendingId);
          if (!pending.req.settled) {
            pending.req.settled = true;
            pending.req.resolve({
              base64: '',
              meta: {
                cause: 'worker_exit',
                requestId: pendingId,
                mode: 'node-worker',
                workerPid: worker.pid,
                code,
                signal,
              },
            });
          }
        }
        if (activeExtractionReq?.slot === slot) {
          activeExtractionReq = null;
          isExtracting = false;
        }
        if (!disposed) {
          void processExtractionQueue();
        }
      }
    };

    const onError = (err: unknown): void => {
      if (disposed || slot.lifecycle.status === 'disposed') return;
      const prevStatus = slot.lifecycle.status;
      transitionToDisposed(slot, err);
      try {
        console.error('[MAIN][NODE-WORKER] Worker error:', {
          workerId: slot.workerId,
          workerPid: worker.pid,
          status: prevStatus,
          errorChain: extractSanitizedCauseChain(err),
        });
      } catch {
        // Non-blocking diagnostic sink: never skip slot cleanup or queue advancement if logging throws
      }
      if (prevStatus === 'ready') {
        const sanitizedError = sanitizeUserPaths(
          err instanceof Error ? err.stack || err.message : err
        );
        for (const [pendingId, pending] of pendingIconRequests.entries()) {
          if (pending.slot !== slot) continue;
          clearTimeout(pending.timeout);
          pendingIconRequests.delete(pendingId);
          if (!pending.req.settled) {
            pending.req.settled = true;
            pending.req.resolve({
              base64: '',
              meta: {
                cause: 'worker_error',
                requestId: pendingId,
                mode: 'node-worker',
                workerPid: worker.pid,
                error: sanitizedError,
              },
            });
          }
        }
        if (activeExtractionReq?.slot === slot) {
          activeExtractionReq = null;
          isExtracting = false;
        }
        recycleWorker(slot, 'worker_error');
        if (!disposed) {
          void processExtractionQueue();
        }
      }
    };

    const slot: ManagedWorkerSlot = {
      workerId,
      process: worker,
      lifecycle: {
        status: 'booting',
        bootTimer: null,
        settleBoot: null,
      },
      detachListeners: () => {
        worker.off('message', onMessage);
        worker.off('exit', onExit);
        worker.off('error', onError);
        worker.stdout?.off('data', onStdoutData);
        worker.stderr?.off('data', onStderrData);
      },
    };

    worker.stdout?.on('data', onStdoutData);
    worker.stderr?.on('data', onStderrData);
    worker.on('message', onMessage);
    worker.on('exit', onExit);
    worker.on('error', onError);

    iconWorkers.push(slot);
    return slot;
  }

  function probeIconWorker(slot: ManagedWorkerSlot, _attempt: number): Promise<boolean> {
    if (slot.lifecycle.status === 'ready') {
      return Promise.resolve(true);
    }
    if (slot.lifecycle.status === 'disposed') {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      if (slot.lifecycle.status !== 'booting') {
        resolve(slot.lifecycle.status === 'ready');
        return;
      }
      slot.lifecycle.settleBoot = resolve;
      slot.lifecycle.bootTimer = setTimeout(() => {
        transitionToDisposed(
          slot,
          new Error(`Icon worker boot timed out after ${bootTimeoutMs}ms`)
        );
      }, bootTimeoutMs);
    });
  }

  async function ensureHealthyIconWorker(): Promise<ManagedWorkerSlot> {
    const existing = iconWorkers.find((slot) => slot.lifecycle.status === 'ready');
    if (existing) return existing;
    if (workerBootstrapPromise) return workerBootstrapPromise;

    workerBootstrapPromise = (async () => {
      let lastBootError: unknown = null;
      for (let attempt = 1; attempt <= ICON_WORKER_BOOT_MAX_ATTEMPTS; attempt += 1) {
        if (disposed) {
          throw new Error('Icon worker pool disposed');
        }
        const slot = createIconWorker();
        const ok = await probeIconWorker(slot, attempt);
        if (disposed) {
          recycleWorker(slot, 'pool_disposed');
          throw new Error('Icon worker pool disposed');
        }
        if (ok && slot.lifecycle.status === 'ready') {
          bootFailureCooldown = null;
          return slot;
        }
        if (slot.lifecycle.status === 'disposed' && slot.lifecycle.lastError !== undefined) {
          lastBootError = slot.lifecycle.lastError;
        }
        recycleWorker(slot, `boot_failed_attempt_${attempt}`);
      }
      throw new Error(
        `No healthy icon worker after ${ICON_WORKER_BOOT_MAX_ATTEMPTS} attempts`,
        lastBootError !== null ? { cause: lastBootError } : undefined
      );
    })();

    try {
      return await workerBootstrapPromise;
    } finally {
      workerBootstrapPromise = null;
    }
  }

  async function processExtractionQueue(): Promise<void> {
    if (disposed || isExtracting) return;
    let req: QueueItem | null = null;
    while (extractionQueue.size > 0) {
      const next = extractionQueue.values().next().value;
      if (!next) break;
      extractionQueue.delete(next);
      next.cleanupAbort?.();
      if (next.signal?.aborted) {
        if (!next.settled) {
          next.settled = true;
          next.resolve({
            base64: '',
            meta: { cause: 'aborted', requestId: next.id, mode: 'node-worker' },
          });
        }
        continue;
      }
      req = next;
      break;
    }
    if (!req) return;
    isExtracting = true;
    req.sentAt = Date.now();
    activeExtractionReq = req;

    let acquiredSlot: ManagedWorkerSlot | null = null;
    try {
      const slot = await ensureHealthyIconWorker();
      if (disposed) {
        activeExtractionReq = null;
        isExtracting = false;
        if (!req.settled) {
          req.settled = true;
          req.resolve({
            base64: '',
            meta: { cause: 'pool_disposed', requestId: req.id, mode: 'node-worker' },
          });
        }
        return;
      }
      if (slot.lifecycle.status !== 'ready') {
        activeExtractionReq = null;
        isExtracting = false;
        if (!req.settled) {
          req.settled = true;
          req.resolve({
            base64: '',
            meta: {
              cause: 'worker_exit',
              requestId: req.id,
              mode: 'node-worker',
              workerPid: slot.process.pid,
            },
          });
        }
        if (!disposed) {
          void processExtractionQueue();
        }
        return;
      }
      if (req.signal?.aborted) {
        activeExtractionReq = null;
        isExtracting = false;
        if (!req.settled) {
          req.settled = true;
          req.resolve({
            base64: '',
            meta: { cause: 'aborted', requestId: req.id, mode: 'node-worker' },
          });
        }
        if (!disposed) {
          void processExtractionQueue();
        }
        return;
      }

      acquiredSlot = slot;
      req.slot = slot;

      const currentReq = req;
      const timeout = setTimeout(() => {
        pendingIconRequests.delete(currentReq.id);
        if (activeExtractionReq === currentReq) {
          activeExtractionReq = null;
          isExtracting = false;
        }
        transitionToDisposed(slot);
        try {
          console.error('[MAIN][QUEUE] Icon extraction timed out:', {
            requestId: currentReq.id,
            workerId: slot.workerId,
            workerPid: slot.process.pid,
            timeoutMs: extractTimeoutMs,
          });
        } catch {
          // Non-blocking diagnostic sink
        }
        if (!currentReq.settled) {
          currentReq.settled = true;
          currentReq.resolve({
            base64: '',
            meta: { cause: 'timeout', requestId: currentReq.id, mode: 'node-worker' },
          });
        }
        recycleWorker(slot, 'timeout');
        if (!disposed) {
          void processExtractionQueue();
        }
      }, extractTimeoutMs);

      req.timeout = timeout;
      pendingIconRequests.set(req.id, { req, slot, timeout });
      slot.process.send({
        type: 'extract',
        id: req.id,
        path: req.path,
        extPath: req.extPath,
      });
    } catch (error: unknown) {
      if (req.timeout !== undefined) {
        clearTimeout(req.timeout);
      }
      pendingIconRequests.delete(req.id);
      if (activeExtractionReq === req) {
        activeExtractionReq = null;
        isExtracting = false;
      }

      if (disposed) {
        if (!req.settled) {
          req.settled = true;
          req.resolve({
            base64: '',
            meta: { cause: 'pool_disposed', requestId: req.id, mode: 'node-worker' },
          });
        }
        return;
      }

      const cause = acquiredSlot ? 'worker_send_failed' : 'worker_healthcheck_failed';
      const sanitizedError = sanitizeUserPaths(
        error instanceof Error ? error.stack || error.message : error
      );
      try {
        console.error('[MAIN][QUEUE] Worker extraction dispatch failed:', {
          requestId: req.id,
          cause,
          errorChain: extractSanitizedCauseChain(error),
        });
      } catch {
        // Non-blocking diagnostic sink
      }

      if (!req.settled) {
        req.settled = true;
        req.resolve({
          base64: '',
          meta: {
            cause,
            requestId: req.id,
            mode: 'node-worker',
            error: sanitizedError,
          },
        });
      }

      if (acquiredSlot === null) {
        if (bootFailureCooldownMs > 0) {
          bootFailureCooldown = {
            untilMs: performance.now() + bootFailureCooldownMs,
            error: sanitizedError,
          };
        }
        const queuedItems = [...extractionQueue];
        extractionQueue.clear();
        for (const queued of queuedItems) {
          queued.cleanupAbort?.();
          if (queued.settled) continue;
          queued.settled = true;
          queued.resolve({
            base64: '',
            meta: {
              cause: 'worker_healthcheck_failed',
              requestId: queued.id,
              mode: 'node-worker',
              error: sanitizedError,
            },
          });
        }
      } else if (acquiredSlot.lifecycle.status !== 'disposed') {
        transitionToDisposed(acquiredSlot);
        recycleWorker(acquiredSlot, 'send_failed');
      }

      if (!disposed) {
        void processExtractionQueue();
      }
    }
  }

  function enqueueExtraction(
    targetPath: string,
    signal?: AbortSignal
  ): Promise<WorkerExtractionResult> {
    const id = ++iconReqIdCounter;
    if (disposed) {
      return Promise.resolve({
        base64: '',
        meta: { cause: 'pool_disposed', requestId: id, mode: 'node-worker' },
      });
    }
    if (targetPlatform !== 'win32') {
      return Promise.resolve({
        base64: '',
        meta: { cause: 'non_win32_platform', platform: targetPlatform },
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        base64: '',
        meta: { cause: 'aborted', requestId: id, mode: 'node-worker' },
      });
    }
    if (bootFailureCooldown !== null && performance.now() < bootFailureCooldown.untilMs) {
      return Promise.resolve({
        base64: '',
        meta: {
          cause: 'worker_healthcheck_failed',
          requestId: id,
          mode: 'node-worker',
          error: bootFailureCooldown.error,
        },
      });
    }
    return new Promise((resolve) => {
      const extPath = buildExtractFileIconPath();
      const item: QueueItem = {
        id,
        path: targetPath,
        extPath,
        signal,
        resolve,
        enqueuedAt: Date.now(),
        settled: false,
        cleanupAbort: null,
      };
      if (signal) {
        const onAbort = (): void => {
          if (extractionQueue.delete(item) && !item.settled) {
            item.settled = true;
            item.cleanupAbort = null;
            item.resolve({
              base64: '',
              meta: { cause: 'aborted', requestId: item.id, mode: 'node-worker' },
            });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        item.cleanupAbort = () => {
          signal.removeEventListener('abort', onAbort);
          item.cleanupAbort = null;
        };
      }
      extractionQueue.add(item);
      void processExtractionQueue();
    });
  }

  async function dispose(): Promise<void> {
    disposed = true;
    bootFailureCooldown = null;

    const queuedItems = [...extractionQueue];
    extractionQueue.clear();
    for (const queued of queuedItems) {
      queued.cleanupAbort?.();
      if (!queued.settled) {
        queued.settled = true;
        queued.resolve({
          base64: '',
          meta: { cause: 'pool_disposed', requestId: queued.id, mode: 'node-worker' },
        });
      }
    }

    for (const [pendingId, pending] of pendingIconRequests.entries()) {
      clearTimeout(pending.timeout);
      pendingIconRequests.delete(pendingId);
      if (!pending.req.settled) {
        pending.req.settled = true;
        pending.req.resolve({
          base64: '',
          meta: { cause: 'pool_disposed', requestId: pendingId, mode: 'node-worker' },
        });
      }
    }

    if (activeExtractionReq) {
      const active = activeExtractionReq;
      activeExtractionReq = null;
      isExtracting = false;
      if (active.timeout !== undefined) {
        clearTimeout(active.timeout);
      }
      if (!active.settled) {
        active.settled = true;
        active.resolve({
          base64: '',
          meta: { cause: 'pool_disposed', requestId: active.id, mode: 'node-worker' },
        });
      }
    } else {
      isExtracting = false;
    }

    const activeSlots = iconWorkers.splice(0);
    for (const slot of activeSlots) {
      transitionToDisposed(slot);
      void terminateWorker(slot);
    }

    while (terminatingBySlot.size > 0) {
      await Promise.allSettled([...terminatingBySlot.values()]);
    }
  }

  return {
    enqueueExtraction,
    buildExtractFileIconPath,
    processExtractionQueue,
    dispose,
  };
}
