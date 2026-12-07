import * as path from 'node:path';
import { TranslationError } from '@yumeshelf/translator';
import type { TranslationLogger } from '@yumeshelf/translator/types';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type { BergamotWorkerRequest, BergamotWorkerResponse } from './bergamot-worker';

export const DEFAULT_WORKER_START_TIMEOUT_MS = 15_000;
export const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 300_000;
export const MAX_WORKER_IDLE_TIMEOUT_MS = 3_600_000;
export const DEFAULT_WORKER_CANCEL_GRACE_MS = 1_000;
export const DEFAULT_WORKER_KILL_GRACE_MS = 1_000;

export type BergamotWorkerLifecycleState = 'idle' | 'starting' | 'ready' | 'stopping';

export interface BergamotWorkerProcess {
  readonly pid?: number;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  off(event: 'message', listener: (message: unknown) => void): this;
  off(event: 'exit', listener: (code: number) => void): this;
}

export interface BergamotWorkerStatus {
  readonly loaded: boolean;
  readonly loadedPairs: string[];
  readonly pid: number | null;
  readonly idleTimeoutMs: number;
}

export interface BergamotWorkerHostOptions {
  readonly workerScriptPath?: string;
  readonly spawnProcess?: (modulePath: string) => BergamotWorkerProcess;
  readonly forceKillPid?: (pid: number) => void;
  readonly logger?: TranslationLogger;
  readonly startTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly killGraceMs?: number;
}

interface PendingRequest {
  readonly resolve: (translations: string[]) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

function defaultSpawnProcess(modulePath: string): BergamotWorkerProcess {
  // Lazy require so unit tests running under plain Node without Electron do not fail on import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { utilityProcess } = require('electron') as typeof import('electron');
  return utilityProcess.fork(modulePath);
}

function defaultForceKillPid(pid: number): void {
  process.kill(pid, 'SIGKILL');
}

const DEFAULT_LOGGER: TranslationLogger = {
  warn: (message, context) => {
    const safeMsg = sanitizeUserPaths(message);
    if (context !== undefined) {
      console.warn(safeMsg, context);
    } else {
      console.warn(safeMsg);
    }
  },
  error: (message, context) => {
    const safeMsg = sanitizeUserPaths(message);
    if (context !== undefined) {
      console.error(safeMsg, context);
    } else {
      console.error(safeMsg);
    }
  },
};

function clampPositiveIdleTimeout(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_WORKER_IDLE_TIMEOUT_MS;
  }
  return Math.min(MAX_WORKER_IDLE_TIMEOUT_MS, Math.max(1, Math.trunc(value)));
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(new TranslationError('ABORTED', 'Translation aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new TranslationError('ABORTED', 'Translation aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      }
    );
  });
}

export class BergamotWorkerHost {
  readonly #workerScriptPath: string;
  readonly #spawnProcess: (modulePath: string) => BergamotWorkerProcess;
  readonly #forceKillPid: (pid: number) => void;
  readonly #logger: TranslationLogger;
  readonly #startTimeoutMs: number;
  readonly #cancelGraceMs: number;
  readonly #killGraceMs: number;

  #idleTimeoutMs: number;
  #state: BergamotWorkerLifecycleState = 'idle';
  #disposed = false;
  #child: BergamotWorkerProcess | null = null;
  #loadedPairs: string[] = [];

  #startPromise: Promise<void> | null = null;
  #resolveStart: (() => void) | null = null;
  #rejectStart: ((err: Error) => void) | null = null;

  #stopPromise: Promise<void> | null = null;
  #resolveStop: (() => void) | null = null;

  #startTimer: ReturnType<typeof setTimeout> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #killGraceTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #cancelGraceTimers = new Set<ReturnType<typeof setTimeout>>();

  #requestSeq = 0;
  readonly #pendingRequests = new Map<string, PendingRequest>();

  #boundOnMessage: ((message: unknown) => void) | null = null;
  #boundOnExit: ((code: number) => void) | null = null;

  constructor(options: BergamotWorkerHostOptions = {}) {
    this.#workerScriptPath = options.workerScriptPath ?? path.join(__dirname, 'bergamot-worker.js');
    this.#spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.#forceKillPid = options.forceKillPid ?? defaultForceKillPid;
    this.#logger = options.logger ?? DEFAULT_LOGGER;
    this.#startTimeoutMs = options.startTimeoutMs ?? DEFAULT_WORKER_START_TIMEOUT_MS;
    this.#idleTimeoutMs = clampPositiveIdleTimeout(options.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS);
    this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_WORKER_CANCEL_GRACE_MS;
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_WORKER_KILL_GRACE_MS;
  }

  getStatus(): BergamotWorkerStatus {
    return {
      loaded: this.#state === 'ready',
      loadedPairs: [...this.#loadedPairs],
      pid: this.#child?.pid ?? null,
      idleTimeoutMs: this.#idleTimeoutMs,
    };
  }

  setIdleTimeoutMs(idleTimeoutMs: number): void {
    this.#idleTimeoutMs = clampPositiveIdleTimeout(idleTimeoutMs);
    if (this.#state === 'ready' && this.#pendingRequests.size === 0 && this.#idleTimer !== null) {
      this.#armIdleTimer();
    }
  }

  #clearStartTimer(): void {
    if (this.#startTimer !== null) {
      clearTimeout(this.#startTimer);
      this.#startTimer = null;
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #clearKillGraceTimer(): void {
    if (this.#killGraceTimer !== null) {
      clearTimeout(this.#killGraceTimer);
      this.#killGraceTimer = null;
    }
  }

  #clearAllCancelGraceTimers(): void {
    for (const timer of this.#cancelGraceTimers) {
      clearTimeout(timer);
    }
    this.#cancelGraceTimers.clear();
  }

  #armIdleTimer(): void {
    this.#clearIdleTimer();
    if (this.#state !== 'ready' || this.#pendingRequests.size > 0) {
      return;
    }
    const timer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#state === 'ready' && this.#pendingRequests.size === 0) {
        void this.#initiateTeardown('idle-timeout');
      }
    }, this.#idleTimeoutMs);
    timer.unref();
    this.#idleTimer = timer;
  }

  #detachChildListeners(): void {
    if (this.#child) {
      if (this.#boundOnMessage) {
        this.#child.off('message', this.#boundOnMessage);
      }
      if (this.#boundOnExit) {
        this.#child.off('exit', this.#boundOnExit);
      }
    }
    this.#boundOnMessage = null;
    this.#boundOnExit = null;
  }

  #rejectAllPending(error: Error): void {
    const entries = [...this.#pendingRequests.values()];
    this.#pendingRequests.clear();
    for (const pending of entries) {
      pending.cleanup();
      pending.reject(error);
    }
  }

  #finalizeStop(): void {
    this.#clearStartTimer();
    this.#clearIdleTimer();
    this.#clearKillGraceTimer();
    this.#clearAllCancelGraceTimers();
    this.#detachChildListeners();
    this.#child = null;
    this.#loadedPairs = [];
    this.#state = 'idle';
    const resolveStop = this.#resolveStop;
    this.#resolveStop = null;
    this.#stopPromise = null;
    resolveStop?.();
  }

  #handleWorkerMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || !('type' in raw)) {
      return;
    }
    const msg = raw as BergamotWorkerResponse;

    if (msg.type === 'ready') {
      if (this.#state !== 'starting') {
        return;
      }
      this.#clearStartTimer();
      this.#state = 'ready';
      const resolveStart = this.#resolveStart;
      this.#resolveStart = null;
      this.#rejectStart = null;
      this.#startPromise = null;
      resolveStart?.();
      if (this.#pendingRequests.size === 0) {
        this.#armIdleTimer();
      }
      return;
    }

    if (msg.type === 'result') {
      if (Array.isArray(msg.loadedPairs)) {
        this.#loadedPairs = [...msg.loadedPairs];
      }
      const pending = this.#pendingRequests.get(msg.requestId);
      if (!pending) {
        return;
      }
      this.#pendingRequests.delete(msg.requestId);
      pending.cleanup();
      pending.resolve([...msg.translations]);
      if (this.#state === 'ready' && this.#pendingRequests.size === 0) {
        this.#armIdleTimer();
      }
      return;
    }

    if (msg.type === 'error') {
      const pending = this.#pendingRequests.get(msg.requestId);
      if (!pending) {
        return;
      }
      this.#pendingRequests.delete(msg.requestId);
      pending.cleanup();
      const safeMessage = sanitizeUserPaths(msg.message);
      const code = msg.code === 'ABORTED' ? 'ABORTED' : 'UPSTREAM_ERROR';
      pending.reject(new TranslationError(code, safeMessage));
      if (this.#state === 'ready' && this.#pendingRequests.size === 0) {
        this.#armIdleTimer();
      }
    }
  }

  #handleWorkerExit(exitCode: number): void {
    if (this.#state === 'stopping') {
      this.#finalizeStop();
      return;
    }

    if (this.#state !== 'starting' && this.#state !== 'ready') {
      return;
    }

    const pid = this.#child?.pid ?? null;
    const loadedPairs = [...this.#loadedPairs];
    const pendingRequests = this.#pendingRequests.size;

    this.#logger.error('[bergamot-worker] Unexpected worker exit', {
      exitCode,
      pid,
      loadedPairs,
      pendingRequests,
    });

    this.#clearStartTimer();
    this.#clearIdleTimer();
    this.#clearKillGraceTimer();
    this.#clearAllCancelGraceTimers();
    this.#detachChildListeners();
    this.#child = null;
    this.#loadedPairs = [];
    this.#state = 'idle';

    const crashErr = new TranslationError(
      'WORKER_CRASHED',
      sanitizeUserPaths(`Bergamot worker exited unexpectedly with code ${exitCode}`)
    );

    const rejectStart = this.#rejectStart;
    this.#resolveStart = null;
    this.#rejectStart = null;
    this.#startPromise = null;
    rejectStart?.(crashErr);

    this.#rejectAllPending(crashErr);
  }

  #initiateTeardown(reason: string): Promise<void> {
    if (this.#state === 'idle') {
      return Promise.resolve();
    }
    if (this.#state === 'stopping' && this.#stopPromise) {
      return this.#stopPromise;
    }

    this.#clearStartTimer();
    this.#clearIdleTimer();
    this.#clearAllCancelGraceTimers();

    this.#state = 'stopping';

    const abortErr = new TranslationError('ABORTED', `Bergamot worker stopped (${reason})`);
    const rejectStart = this.#rejectStart;
    this.#resolveStart = null;
    this.#rejectStart = null;
    this.#startPromise = null;
    rejectStart?.(abortErr);

    this.#rejectAllPending(abortErr);

    const child = this.#child;
    if (!child) {
      this.#finalizeStop();
      return Promise.resolve();
    }

    const stopPromise = new Promise<void>((resolve) => {
      this.#resolveStop = resolve;
    });
    this.#stopPromise = stopPromise;

    if (reason === 'unload' || reason === 'dispose' || reason === 'idle-timeout') {
      try {
        child.postMessage({ type: 'shutdown' } satisfies BergamotWorkerRequest);
      } catch {
        // Ignore IPC send errors during teardown
      }
    }

    try {
      child.kill();
    } catch {
      // Proceed to grace timer / SIGKILL fallback
    }

    // If child.kill() synchronously triggered exit and finalized stop, do not arm grace timer.
    if (this.#state !== 'stopping') {
      return stopPromise;
    }

    const timer = setTimeout(() => {
      this.#killGraceTimer = null;
      if (this.#state !== 'stopping') {
        return;
      }
      const pid = this.#child?.pid;
      this.#logger.warn('[bergamot-worker] Escalating to SIGKILL after grace timeout', {
        pid: pid ?? null,
        reason,
      });

      if (typeof pid !== 'number') {
        this.#finalizeStop();
        return;
      }

      try {
        this.#forceKillPid(pid);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ESRCH') {
          this.#finalizeStop();
          return;
        }
        this.#logger.error('[bergamot-worker] Failed to SIGKILL worker process', {
          pid,
          error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
        });
        this.#finalizeStop();
      }
    }, this.#killGraceMs);
    timer.unref();
    this.#killGraceTimer = timer;

    return stopPromise;
  }

  async ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.#disposed) {
      throw new TranslationError('ABORTED', 'Bergamot worker host has been disposed');
    }
    if (signal?.aborted) {
      throw new TranslationError('ABORTED', 'Translation aborted');
    }

    while (true) {
      if (this.#disposed) {
        throw new TranslationError('ABORTED', 'Bergamot worker host has been disposed');
      }
      if (signal?.aborted) {
        throw new TranslationError('ABORTED', 'Translation aborted');
      }
      if (this.#state === 'ready') {
        return;
      }
      if (this.#state === 'stopping' && this.#stopPromise) {
        await awaitWithAbortSignal(this.#stopPromise, signal);
        continue;
      }
      if (this.#state === 'starting' && this.#startPromise) {
        await awaitWithAbortSignal(this.#startPromise, signal);
        continue;
      }

      this.#state = 'starting';
      const startPromise = new Promise<void>((resolve, reject) => {
        this.#resolveStart = resolve;
        this.#rejectStart = reject;
      });
      this.#startPromise = startPromise;

      const child = this.#spawnProcess(this.#workerScriptPath);
      this.#child = child;
      this.#boundOnMessage = (msg) => this.#handleWorkerMessage(msg);
      this.#boundOnExit = (code) => this.#handleWorkerExit(code);
      child.on('message', this.#boundOnMessage);
      child.on('exit', this.#boundOnExit);

      const startTimer = setTimeout(() => {
        this.#startTimer = null;
        if (this.#state !== 'starting') {
          return;
        }
        const pid = this.#child?.pid ?? null;
        this.#logger.error('[bergamot-worker] Worker startup timed out', {
          pid,
          startTimeoutMs: this.#startTimeoutMs,
        });
        const timeoutErr = new TranslationError(
          'WORKER_CRASHED',
          `Bergamot worker startup timed out after ${this.#startTimeoutMs}ms`
        );
        const rejectStart = this.#rejectStart;
        this.#resolveStart = null;
        this.#rejectStart = null;
        this.#startPromise = null;
        rejectStart?.(timeoutErr);
        void this.#initiateTeardown('startup-timeout');
      }, this.#startTimeoutMs);
      startTimer.unref();
      this.#startTimer = startTimer;

      await awaitWithAbortSignal(startPromise, signal);
    }
  }

  async translate(
    pairId: string,
    modelDir: string,
    texts: readonly string[],
    signal?: AbortSignal
  ): Promise<string[]> {
    if (this.#disposed) {
      throw new TranslationError('ABORTED', 'Bergamot worker host has been disposed');
    }
    if (signal?.aborted) {
      throw new TranslationError('ABORTED', 'Translation aborted');
    }

    await this.ensureReady(signal);

    if (this.#disposed) {
      throw new TranslationError('ABORTED', 'Bergamot worker host has been disposed');
    }
    if (signal?.aborted) {
      throw new TranslationError('ABORTED', 'Translation aborted');
    }

    const child = this.#child;
    if (!child || this.#state !== 'ready') {
      throw new TranslationError('WORKER_CRASHED', 'Bergamot worker is not ready');
    }

    this.#clearIdleTimer();

    const requestId = `req-${++this.#requestSeq}`;
    let cancelTimer: ReturnType<typeof setTimeout> | null = null;

    return await new Promise<string[]>((resolve, reject) => {
      const cleanup = () => {
        if (cancelTimer !== null) {
          clearTimeout(cancelTimer);
          this.#cancelGraceTimers.delete(cancelTimer);
          cancelTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (!this.#pendingRequests.has(requestId)) {
          return;
        }
        try {
          child.postMessage({ type: 'cancel', requestId } satisfies BergamotWorkerRequest);
        } catch {
          // Ignore postMessage errors if worker already died
        }
        cancelTimer = setTimeout(() => {
          if (cancelTimer !== null) {
            this.#cancelGraceTimers.delete(cancelTimer);
            cancelTimer = null;
          }
          if (this.#pendingRequests.has(requestId)) {
            void this.#initiateTeardown('cancel-escalation');
          }
        }, this.#cancelGraceMs);
        cancelTimer.unref();
        this.#cancelGraceTimers.add(cancelTimer);
      };

      this.#pendingRequests.set(requestId, { resolve, reject, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        child.postMessage({
          type: 'translate',
          requestId,
          pairId,
          modelDir,
          texts: [...texts],
        } satisfies BergamotWorkerRequest);
      } catch (err) {
        this.#pendingRequests.delete(requestId);
        cleanup();
        reject(
          new TranslationError(
            'WORKER_CRASHED',
            sanitizeUserPaths(err instanceof Error ? err.message : String(err))
          )
        );
      }
    });
  }

  unload(): Promise<void> {
    return this.#initiateTeardown('unload');
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#clearStartTimer();
    this.#clearIdleTimer();
    return this.#initiateTeardown('dispose');
  }
}
