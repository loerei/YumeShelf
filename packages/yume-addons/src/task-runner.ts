import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  type KillTreeFn,
} from './companion-supervisor.js';
import { AddonError, isAddonError, type AddonErrorCode } from './errors.js';
import { validateExternalExecutablePath } from './external-executable.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import {
  dirnameCrossPlatform,
  isStrictlyContained,
  resolveCrossPlatformPath,
  toPosixPath,
} from './path-utils.js';
import {
  LineBufferedProgressParser,
  MAX_TASK_STEP_CHARS,
  createSecretRedactor,
  truncateTaskStep,
} from './task-parser.js';
import {
  NOOP_LOGGER,
  safeLog,
  type AddonActionProgressFormat,
  type AddonLogger,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type AddonTaskRuntime,
  type ExternalExecutableSpec,
} from './types.js';

export const MAX_STDERR_TAIL_BYTES = 16 * 1024;
export const MAX_TASK_ERROR_CHARS = 2048;
export const DEFAULT_MAX_QUEUE_LENGTH = 50;
export const DEFAULT_MAX_RECENT_HISTORY = 20;
export const TASK_PROGRESS_THROTTLE_MS = 100;

const BLOCKED_SCRIPT_EXT = /\.(?:bat|cmd)$/i;
const ALLOWED_NODE_TASK_SCRIPT_EXT = /\.(?:mjs|cjs|js)$/i;
const SCRUBBED_NODE_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'ELECTRON_RUN_AS_NODE',
]);
const MAX_TASK_STACK_CHARS = 4096;

export type ProcessKillFn = (pid: number, signal?: NodeJS.Signals | number) => boolean | void;

export interface TaskSpawnOptions {
  readonly shell: false;
  readonly windowsHide: true;
  readonly stdio: ['ignore', 'pipe', 'pipe'] | 'ignore';
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly detached?: boolean;
}

export type TaskSpawnFn = (
  command: string,
  args: readonly string[],
  options: TaskSpawnOptions
) => ChildProcess;

export interface TaskResolvedEnv {
  readonly env: Record<string, string>;
  readonly secretValues: readonly string[];
}

export interface TaskEnqueueRequest {
  readonly gameKey: string;
  readonly gameName?: string;
  readonly addonId: string;
  readonly addonName: string;
  readonly actionId: string;
  readonly actionLabel: string;
  readonly addonDir: string;
  readonly entryPoint?: string;
  readonly runtime?: AddonTaskRuntime;
  readonly externalExecutablePath?: string;
  readonly externalExecutableSpec?: ExternalExecutableSpec;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly progressFormat?: AddonActionProgressFormat;
  readonly progressRegex?: string;
  readonly mutatesGameFiles?: boolean;
  readonly cancellable?: boolean;
  readonly resolveEnv?: () => Promise<TaskResolvedEnv>;
}

export interface TaskRunnerServiceOptions {
  readonly fs?: IAddonFileSystem;
  readonly spawnFn?: TaskSpawnFn;
  readonly killTreeFn?: KillTreeFn;
  readonly processKillFn?: ProcessKillFn;
  readonly targetPlatform?: NodeJS.Platform;
  readonly gracefulShutdownTimeoutMs?: number;
  readonly maxQueueLength?: number;
  readonly maxRecentHistory?: number;
  readonly nowFn?: () => number;
  readonly logger?: AddonLogger;
  readonly redactOutput?: (line: string) => string;
  readonly nodeExecutablePath?: string;
  readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;
}

export interface DefaultKillTreeOptions {
  readonly targetPlatform: NodeJS.Platform;
  readonly spawnFn: TaskSpawnFn;
  readonly processKillFn: ProcessKillFn;
  readonly gracefulShutdownTimeoutMs: number;
}

type QueuedTaskRecord = AddonTaskRecord & { readonly status: 'queued' };
type RunningTaskRecord = AddonTaskRecord & { readonly status: 'running' };
type TerminalTaskRecord = AddonTaskRecord & {
  readonly status: 'completed' | 'failed' | 'cancelled';
};

interface QueuedEntry {
  readonly record: QueuedTaskRecord;
  readonly request: TaskEnqueueRequest;
}

interface ActiveEntry {
  record: RunningTaskRecord;
  readonly request: TaskEnqueueRequest;
  cancelling: boolean;
  settled: boolean;
  child?: ChildProcess;
  killPromise?: Promise<void>;
  readonly exitAbortController: AbortController;
  throttleTimer?: ReturnType<typeof setTimeout>;
  lastProgressEmitAt: number;
  pendingProgressEmit: boolean;
  redactSecrets: (text: string) => string;
}

function safeToString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[Unstringifiable]';
  }
}

function truncateHead(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function getErrCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  try {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code.length > 0 ? code : undefined;
    }
    if (typeof code === 'number' && Number.isFinite(code)) {
      return String(code);
    }
  } catch {
    // Ignore hostile getters on caught error objects
  }
  return undefined;
}

function extractSanitizedErrorDetails(
  err: unknown,
  sanitize: (text: string) => string,
  maxDepth = 5
): {
  readonly causeCode?: string;
  readonly stack?: string;
  readonly causeChain?: readonly string[];
} {
  if (!(err instanceof Error)) {
    return {};
  }
  const rawCode = !isAddonError(err) ? getErrCode(err) : undefined;
  const causeCode =
    rawCode !== undefined ? truncateHead(sanitize(rawCode), MAX_TASK_ERROR_CHARS) : undefined;

  let stack: string | undefined;
  try {
    if (typeof err.stack === 'string' && err.stack.length > 0) {
      stack = truncateHead(sanitize(err.stack), MAX_TASK_STACK_CHARS);
    }
  } catch {
    // Ignore hostile stack getter
  }

  const causes: string[] = [];
  const seen = new Set<unknown>([err]);
  let current: unknown;
  try {
    current = (err as { cause?: unknown }).cause;
  } catch {
    current = undefined;
  }
  let depth = 0;
  while (current !== undefined && current !== null && depth < maxDepth && !seen.has(current)) {
    seen.add(current);
    let msg: string;
    if (current instanceof Error) {
      let name = 'Error';
      let message = '';
      try {
        name = safeToString(current.name);
        message = safeToString(current.message);
      } catch {
        // Fallback to defaults if getters throw
      }
      const innerCode = !isAddonError(current) ? getErrCode(current) : undefined;
      const codeSuffix =
        innerCode !== undefined && !message.includes(innerCode) ? ` [${innerCode}]` : '';
      msg = `${name}: ${message}${codeSuffix}`;
    } else {
      msg = safeToString(current);
    }
    causes.push(truncateHead(sanitize(msg), MAX_TASK_ERROR_CHARS));
    if (current instanceof Error) {
      try {
        current = (current as { cause?: unknown }).cause;
      } catch {
        current = undefined;
      }
    } else {
      current = undefined;
    }
    depth += 1;
  }
  return {
    ...(causeCode !== undefined ? { causeCode } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...(causes.length > 0 ? { causeChain: causes } : {}),
  };
}

function defaultSpawnFn(
  command: string,
  args: readonly string[],
  options: TaskSpawnOptions
): ChildProcess {
  return spawn(command, [...args], {
    shell: options.shell,
    windowsHide: options.windowsHide,
    stdio: options.stdio,
    cwd: options.cwd,
    env: options.env,
    detached: options.detached,
  });
}

function truncateErrorTail(text: string, maxChars = MAX_TASK_ERROR_CHARS): string {
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

function buildSanitizedTaskEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  resolvedEnv: Readonly<Record<string, string>> | undefined,
  runtime: AddonTaskRuntime
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...baseEnv };
  const upperToActualKey = new Map<string, string>();
  for (const key of Object.keys(sanitized)) {
    upperToActualKey.set(key.toUpperCase(), key);
  }

  if (resolvedEnv) {
    for (const [key, value] of Object.entries(resolvedEnv)) {
      const upper = key.toUpperCase();
      const priorKey = upperToActualKey.get(upper);
      if (priorKey !== undefined && priorKey !== key) {
        delete sanitized[priorKey];
      }
      sanitized[key] = value;
      upperToActualKey.set(upper, key);
    }
  }

  for (const key of Object.keys(sanitized)) {
    if (SCRUBBED_NODE_ENV_KEYS.has(key.toUpperCase())) {
      delete sanitized[key];
    }
  }

  if (runtime === 'node') {
    sanitized.ELECTRON_RUN_AS_NODE = '1';
  }

  return sanitized;
}

function tryProcessKill(
  processKillFn: ProcessKillFn,
  pid: number,
  signal: NodeJS.Signals
): boolean {
  try {
    processKillFn(pid, signal);
    return true;
  } catch (err) {
    if (getErrCode(err) === 'ESRCH') {
      return false;
    }
    return false;
  }
}

export function createDefaultKillTreeFn(
  options: DefaultKillTreeOptions,
  getAbortSignal?: () => AbortSignal | undefined
): KillTreeFn {
  const { targetPlatform, spawnFn, processKillFn, gracefulShutdownTimeoutMs } = options;

  return async (pid: number): Promise<void> => {
    const signal = getAbortSignal?.();

    if (targetPlatform === 'win32') {
      let killerChild: ChildProcess;
      try {
        killerChild = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        tryProcessKill(processKillFn, pid, 'SIGKILL');
        return;
      }

      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => finish();

        if (signal?.aborted) {
          finish();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        killerChild.once('error', () => {
          tryProcessKill(processKillFn, pid, 'SIGKILL');
          finish();
        });
        killerChild.once('close', (code) => {
          if (code !== 0 && code !== null) {
            tryProcessKill(processKillFn, pid, 'SIGKILL');
          }
          finish();
        });
      });
      return;
    }

    // POSIX: process group kill (-pid) with SIGTERM -> SIGKILL escalation
    let sentSigterm = false;
    try {
      processKillFn(-pid, 'SIGTERM');
      sentSigterm = true;
    } catch (err) {
      if (getErrCode(err) === 'ESRCH') {
        return;
      }
      // Fallback to direct pid if group kill failed unexpectedly
      tryProcessKill(processKillFn, pid, 'SIGTERM');
      sentSigterm = true;
    }

    if (!sentSigterm || signal?.aborted) {
      return;
    }

    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };

      const onAbort = () => {
        finish();
      };

      if (signal?.aborted) {
        finish();
        return;
      }

      signal?.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        timer = undefined;
        if (!signal?.aborted) {
          tryProcessKill(processKillFn, -pid, 'SIGKILL');
        }
        finish();
      }, gracefulShutdownTimeoutMs);
      timer.unref?.();
    });
  };
}

export class TaskRunnerService implements AsyncDisposable {
  private readonly fs: IAddonFileSystem;
  private readonly spawnFn: TaskSpawnFn;
  private readonly customKillTreeFn: KillTreeFn | undefined;
  private readonly processKillFn: ProcessKillFn;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly gracefulShutdownTimeoutMs: number;
  private readonly maxQueueLength: number;
  private readonly maxRecentHistory: number;
  private readonly nowFn: () => number;
  private readonly logger: AddonLogger;
  private readonly redactOutput: ((line: string) => string) | undefined;
  private readonly nodeExecutablePath: string;
  private readonly getBaseEnv: () => Readonly<Record<string, string | undefined>>;

  private seq = 0;
  private active: ActiveEntry | null = null;
  private readonly queued: QueuedEntry[] = [];
  private readonly recent: TerminalTaskRecord[] = [];
  private readonly listeners = new Set<(event: AddonTaskEvent) => void>();
  private isDisposed = false;
  private disposePromise?: Promise<void>;

  constructor(options?: TaskRunnerServiceOptions) {
    const timeoutMs = options?.gracefulShutdownTimeoutMs ?? DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(
        `gracefulShutdownTimeoutMs must be a finite positive number (got ${String(timeoutMs)})`
      );
    }

    const maxQueue = options?.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
    if (!Number.isInteger(maxQueue) || maxQueue <= 0) {
      throw new RangeError(
        `maxQueueLength must be a positive integer (got ${String(maxQueue)})`
      );
    }

    const maxRecent = options?.maxRecentHistory ?? DEFAULT_MAX_RECENT_HISTORY;
    if (!Number.isInteger(maxRecent) || maxRecent < 0) {
      throw new RangeError(
        `maxRecentHistory must be a non-negative integer (got ${String(maxRecent)})`
      );
    }

    this.fs = options?.fs ?? new NodeAddonFileSystem();
    this.spawnFn = options?.spawnFn ?? defaultSpawnFn;
    this.customKillTreeFn = options?.killTreeFn;
    this.processKillFn = options?.processKillFn ?? ((pid, signal) => process.kill(pid, signal));
    this.targetPlatform = options?.targetPlatform ?? process.platform;
    this.gracefulShutdownTimeoutMs = timeoutMs;
    this.maxQueueLength = maxQueue;
    this.maxRecentHistory = maxRecent;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.logger = options?.logger ?? NOOP_LOGGER;
    this.redactOutput = options?.redactOutput;
    this.nodeExecutablePath = options?.nodeExecutablePath ?? process.execPath;
    this.getBaseEnv = options?.getBaseEnv ?? (() => process.env);
  }

  private sanitizeText(text: string, entry?: ActiveEntry): string {
    let out = entry ? entry.redactSecrets(text) : text;
    if (this.redactOutput) {
      try {
        out = this.redactOutput(out);
      } catch {
        // Never allow output redactor failures to break task lifecycle
      }
    }
    return out;
  }

  enqueue(request: TaskEnqueueRequest): AddonTaskRecord {
    if (this.isDisposed) {
      throw new AddonError('TASK_EXEC_BLOCKED', 'TaskRunnerService has been disposed', {
        operation: 'task.enqueue',
      });
    }

    if (this.queued.length >= this.maxQueueLength) {
      throw new AddonError(
        'TASK_QUEUE_FULL',
        `Task queue is full (max ${this.maxQueueLength})`,
        { operation: 'task.enqueue', maxQueueLength: this.maxQueueLength }
      );
    }

    const queuedRecord: QueuedTaskRecord = {
      taskId: randomUUID(),
      seq: ++this.seq,
      gameKey: request.gameKey,
      ...(request.gameName !== undefined ? { gameName: request.gameName } : {}),
      addonId: request.addonId,
      addonName: request.addonName,
      actionId: request.actionId,
      actionLabel: request.actionLabel,
      mutatesGameFiles: request.mutatesGameFiles !== false,
      cancellable: request.cancellable !== false,
      createdAt: this.nowFn(),
      status: 'queued',
    };

    // Synchronously mutate queue state before emitting or pumping so
    // hasBlockingTaskForGame(gameKey) and hasTaskForAddon(addonId) are true in the same JS turn.
    this.queued.push({ record: queuedRecord, request });
    this.emitEvent({ seq: queuedRecord.seq, task: queuedRecord });

    if (this.active === null) {
      this.pumpQueue();
      const activeAfterPump = this.active as ActiveEntry | null;
      if (activeAfterPump !== null && activeAfterPump.record.taskId === queuedRecord.taskId) {
        return activeAfterPump.record;
      }
    }

    return queuedRecord;
  }

  async cancel(taskId: string): Promise<boolean> {
    const queuedIdx = this.queued.findIndex((item) => item.record.taskId === taskId);
    if (queuedIdx !== -1) {
      const [removed] = this.queued.splice(queuedIdx, 1);
      const cancelledRecord: TerminalTaskRecord = {
        ...removed.record,
        seq: ++this.seq,
        status: 'cancelled',
        finishedAt: this.nowFn(),
      };
      this.recordRecent(cancelledRecord);
      this.emitEvent({ seq: cancelledRecord.seq, task: cancelledRecord });
      return true;
    }

    const entry = this.active;
    if (!entry || entry.record.taskId !== taskId) {
      return false;
    }

    if (!entry.record.cancellable) {
      return false;
    }

    await this.terminateActiveEntry(entry);
    return true;
  }

  async cancelByAddon(addonId: string): Promise<void> {
    // Cancel all queued tasks for addonId regardless of cancellable
    for (let i = this.queued.length - 1; i >= 0; i--) {
      if (this.queued[i].record.addonId === addonId) {
        const [removed] = this.queued.splice(i, 1);
        const cancelledRecord: TerminalTaskRecord = {
          ...removed.record,
          seq: ++this.seq,
          status: 'cancelled',
          finishedAt: this.nowFn(),
        };
        this.recordRecent(cancelledRecord);
        this.emitEvent({ seq: cancelledRecord.seq, task: cancelledRecord });
      }
    }

    const entry = this.active;
    if (entry && entry.record.addonId === addonId) {
      await this.terminateActiveEntry(entry);
    }
  }

  listTasks(): AddonTaskListSnapshot {
    return {
      active: this.active ? this.active.record : null,
      queued: this.queued.map((item) => item.record),
      recent: [...this.recent],
    };
  }

  hasBlockingTaskForGame(gameKey: string): boolean {
    if (
      this.active !== null &&
      this.active.record.gameKey === gameKey &&
      this.active.record.mutatesGameFiles
    ) {
      return true;
    }
    return this.queued.some(
      (item) => item.record.gameKey === gameKey && item.record.mutatesGameFiles
    );
  }

  hasTaskForAddon(addonId: string): boolean {
    return (
      this.active?.record.addonId === addonId ||
      this.queued.some((item) => item.record.addonId === addonId)
    );
  }

  onTaskEvent(listener: (event: AddonTaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.isDisposed = true;
    if (this.disposePromise) {
      return this.disposePromise;
    }

    this.disposePromise = (async () => {
      // Cancel all queued tasks
      while (this.queued.length > 0) {
        const removed = this.queued.shift()!;
        const cancelledRecord: TerminalTaskRecord = {
          ...removed.record,
          seq: ++this.seq,
          status: 'cancelled',
          finishedAt: this.nowFn(),
        };
        this.recordRecent(cancelledRecord);
        this.emitEvent({ seq: cancelledRecord.seq, task: cancelledRecord });
      }

      const entry = this.active;
      if (entry) {
        this.clearThrottleTimer(entry);
        await this.terminateActiveEntry(entry);
      }
    })();

    return this.disposePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  private killChildProcessTree(
    entry: ActiveEntry,
    failureLogMessage = 'Task killTreeFn threw during cancellation'
  ): Promise<void> {
    if (entry.killPromise) {
      return entry.killPromise;
    }
    const child = entry.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }

    let resolveKill!: () => void;
    const run = new Promise<void>((resolve) => {
      resolveKill = resolve;
    });
    entry.killPromise = run;

    void (async () => {
      try {
        if (typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0) {
          const killer =
            this.customKillTreeFn ??
            createDefaultKillTreeFn(
              {
                targetPlatform: this.targetPlatform,
                spawnFn: this.spawnFn,
                processKillFn: this.processKillFn,
                gracefulShutdownTimeoutMs: this.gracefulShutdownTimeoutMs,
              },
              () => entry.exitAbortController.signal
            );
          try {
            await killer(child.pid);
          } catch (killErr) {
            safeLog(this.logger, 'warn', failureLogMessage, () => {
              const sanitize = (text: string) => this.sanitizeText(text, entry);
              return {
                operation: 'task.killTree',
                taskId: entry.record.taskId,
                addonId: entry.record.addonId,
                actionId: entry.record.actionId,
                gameKey: entry.record.gameKey,
                timestamp: this.nowFn(),
                error: truncateHead(
                  sanitize(
                    killErr instanceof Error ? killErr.message : safeToString(killErr)
                  ),
                  MAX_TASK_ERROR_CHARS
                ),
                ...extractSanitizedErrorDetails(killErr, sanitize),
              };
            });
          }
        } else {
          try {
            child.kill('SIGKILL');
          } catch {
            // Best-effort kill when pid is unavailable or invalid
          }
        }
      } finally {
        if (entry.killPromise === run) {
          entry.killPromise = undefined;
        }
        resolveKill();
      }
    })();

    return run;
  }

  private async terminateActiveEntry(entry: ActiveEntry): Promise<void> {
    if (entry.settled) {
      return;
    }

    if (!entry.cancelling) {
      entry.cancelling = true;
      const nextSeq = ++this.seq;
      entry.record = {
        ...entry.record,
        seq: nextSeq,
        cancelling: true,
      };
      this.emitEvent({ seq: nextSeq, task: entry.record });
    }

    await this.killChildProcessTree(entry, 'Task killTreeFn threw during cancellation');
  }

  private pumpQueue(): void {
    if (this.isDisposed || this.active !== null || this.queued.length === 0) {
      return;
    }

    const next = this.queued.shift()!;
    const runningRecord: RunningTaskRecord = {
      ...next.record,
      seq: ++this.seq,
      status: 'running',
      startedAt: this.nowFn(),
      percent: null,
      step: null,
    };

    const entry: ActiveEntry = {
      record: runningRecord,
      request: next.request,
      cancelling: false,
      settled: false,
      exitAbortController: new AbortController(),
      lastProgressEmitAt: Number.NEGATIVE_INFINITY,
      pendingProgressEmit: false,
      redactSecrets: (text: string) => text,
    };

    this.active = entry;
    this.emitEvent({ seq: runningRecord.seq, task: runningRecord });

    void this.runActiveEntry(entry);
  }

  private async resolveLaunchTarget(entry: ActiveEntry): Promise<
    | {
        readonly ok: true;
        readonly runtime: AddonTaskRuntime;
        readonly spawnCommand: string;
        readonly spawnArgs: readonly string[];
        readonly defaultCwd: string;
      }
    | {
        readonly ok: false;
        readonly outcome:
          | { status: 'cancelled' }
          | { status: 'failed'; errorCode?: AddonErrorCode; errorMessage: string; cause?: unknown };
      }
  > {
    const { request } = entry;
    const runtime = request.runtime ?? 'native';

    if (runtime !== 'native' && runtime !== 'node') {
      return {
        ok: false,
        outcome: {
          status: 'failed',
          errorCode: 'TASK_EXEC_BLOCKED',
          errorMessage: `Unsupported task runtime "${safeToString(runtime)}"`,
        },
      };
    }

    if (runtime === 'node') {
      if (
        typeof this.nodeExecutablePath !== 'string' ||
        this.nodeExecutablePath.trim().length === 0 ||
        this.nodeExecutablePath.includes('\0')
      ) {
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: 'TASK_EXEC_BLOCKED',
            errorMessage: 'Invalid or empty nodeExecutablePath for runtime "node" task',
          },
        };
      }
      if (
        typeof request.entryPoint !== 'string' ||
        request.entryPoint.trim().length === 0 ||
        request.entryPoint.includes('\0') ||
        !ALLOWED_NODE_TASK_SCRIPT_EXT.test(request.entryPoint)
      ) {
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: 'TASK_EXEC_BLOCKED',
            errorMessage: `Task runtime "node" requires a .mjs, .cjs, or .js entryPoint (got "${safeToString(request.entryPoint)}")`,
          },
        };
      }
    }

    if (!request.entryPoint) {
      if (!request.externalExecutablePath) {
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: 'EXTERNAL_EXECUTABLE_MISSING',
            errorMessage: `Task "${request.addonId}" requires an external executable path`,
          },
        };
      }

      try {
        const externalExeReal = toPosixPath(
          await validateExternalExecutablePath(
            this.fs,
            request.externalExecutablePath,
            request.externalExecutableSpec
          )
        );
        if (entry.cancelling || this.isDisposed) {
          return { ok: false, outcome: { status: 'cancelled' } };
        }
        return {
          ok: true,
          runtime,
          spawnCommand: externalExeReal,
          spawnArgs: request.args,
          defaultCwd: dirnameCrossPlatform(externalExeReal),
        };
      } catch (err) {
        if (entry.cancelling || this.isDisposed) {
          return { ok: false, outcome: { status: 'cancelled' } };
        }
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: isAddonError(err) ? err.code : 'EXTERNAL_EXECUTABLE_INVALID',
            errorMessage: err instanceof Error ? err.message : safeToString(err),
            cause: err,
          },
        };
      }
    }

    if (runtime === 'native' && BLOCKED_SCRIPT_EXT.test(request.entryPoint)) {
      return {
        ok: false,
        outcome: {
          status: 'failed',
          errorCode: 'TASK_EXEC_BLOCKED',
          errorMessage: `Blocked raw batch/cmd task entryPoint "${request.entryPoint}"`,
        },
      };
    }

    let addonDirReal: string;
    let entryReal: string;
    try {
      addonDirReal = toPosixPath(await this.fs.realpath(request.addonDir));
      if (entry.cancelling || this.isDisposed) {
        return { ok: false, outcome: { status: 'cancelled' } };
      }
      const candidate = resolveCrossPlatformPath(addonDirReal, request.entryPoint);
      entryReal = toPosixPath(await this.fs.realpath(candidate));
      if (entry.cancelling || this.isDisposed) {
        return { ok: false, outcome: { status: 'cancelled' } };
      }
    } catch (err) {
      if (entry.cancelling || this.isDisposed) {
        return { ok: false, outcome: { status: 'cancelled' } };
      }
      return {
        ok: false,
        outcome: {
          status: 'failed',
          errorCode: 'PATH_CONTAINMENT_VIOLATION',
          errorMessage: `Failed to resolve task entryPoint "${request.entryPoint}": ${
            err instanceof Error ? err.message : safeToString(err)
          }`,
          cause: err,
        },
      };
    }

    if (!isStrictlyContained(addonDirReal, entryReal)) {
      return {
        ok: false,
        outcome: {
          status: 'failed',
          errorCode: 'PATH_CONTAINMENT_VIOLATION',
          errorMessage: `Task entryPoint "${request.entryPoint}" escapes addonDir`,
        },
      };
    }

    if (runtime === 'node') {
      if (!ALLOWED_NODE_TASK_SCRIPT_EXT.test(entryReal)) {
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: 'TASK_EXEC_BLOCKED',
            errorMessage: `Resolved task runtime "node" entryPoint "${entryReal}" must end in .mjs, .cjs, or .js`,
          },
        };
      }
      let entryStat;
      try {
        entryStat = await this.fs.stat(entryReal);
      } catch (err) {
        if (entry.cancelling || this.isDisposed) {
          return { ok: false, outcome: { status: 'cancelled' } };
        }
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: 'TASK_EXEC_BLOCKED',
            errorMessage: `Failed to stat task entryPoint "${request.entryPoint}": ${
              err instanceof Error ? err.message : safeToString(err)
            }`,
            cause: err,
          },
        };
      }
      if (entry.cancelling || this.isDisposed) {
        return { ok: false, outcome: { status: 'cancelled' } };
      }
      if (!entryStat.isFile()) {
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: 'TASK_EXEC_BLOCKED',
            errorMessage: `Task runtime "node" entryPoint "${request.entryPoint}" must be a regular file`,
          },
        };
      }
    } else if (BLOCKED_SCRIPT_EXT.test(entryReal)) {
      return {
        ok: false,
        outcome: {
          status: 'failed',
          errorCode: 'TASK_EXEC_BLOCKED',
          errorMessage: `Blocked resolved batch/cmd task entryPoint "${entryReal}"`,
        },
      };
    }

    if (
      request.externalExecutableSpec &&
      request.externalExecutableSpec.required !== false &&
      !request.externalExecutablePath
    ) {
      return {
        ok: false,
        outcome: {
          status: 'failed',
          errorCode: 'EXTERNAL_EXECUTABLE_MISSING',
          errorMessage: `Task "${request.addonId}" requires an external executable path`,
        },
      };
    }

    if (request.externalExecutablePath !== undefined) {
      try {
        await validateExternalExecutablePath(
          this.fs,
          request.externalExecutablePath,
          request.externalExecutableSpec
        );
        if (entry.cancelling || this.isDisposed) {
          return { ok: false, outcome: { status: 'cancelled' } };
        }
      } catch (err) {
        if (entry.cancelling || this.isDisposed) {
          return { ok: false, outcome: { status: 'cancelled' } };
        }
        return {
          ok: false,
          outcome: {
            status: 'failed',
            errorCode: isAddonError(err) ? err.code : 'EXTERNAL_EXECUTABLE_INVALID',
            errorMessage: err instanceof Error ? err.message : safeToString(err),
            cause: err,
          },
        };
      }
    }

    return {
      ok: true,
      runtime,
      spawnCommand: runtime === 'node' ? this.nodeExecutablePath.trim() : entryReal,
      spawnArgs: runtime === 'node' ? [entryReal, ...request.args] : request.args,
      defaultCwd: addonDirReal,
    };
  }

  private async runActiveEntry(entry: ActiveEntry): Promise<void> {
    const { request } = entry;

    const finalize = (
      outcome:
        | { status: 'completed' }
        | { status: 'cancelled' }
        | {
            status: 'failed';
            errorCode?: AddonErrorCode;
            errorMessage: string;
            cause?: unknown;
            exitCode?: number | null;
            signal?: NodeJS.Signals | null;
          }
    ): void => {
      if (entry.settled) {
        return;
      }
      entry.settled = true;
      this.clearThrottleTimer(entry);
      entry.exitAbortController.abort();

      // Commit state strictly BEFORE emitting events or advancing the FIFO queue
      if (this.active === entry) {
        this.active = null;
      }

      const nextSeq = ++this.seq;
      const finishedAt = this.nowFn();
      const base = {
        taskId: entry.record.taskId,
        seq: nextSeq,
        gameKey: entry.record.gameKey,
        ...(entry.record.gameName !== undefined ? { gameName: entry.record.gameName } : {}),
        addonId: entry.record.addonId,
        addonName: entry.record.addonName,
        actionId: entry.record.actionId,
        actionLabel: entry.record.actionLabel,
        mutatesGameFiles: entry.record.mutatesGameFiles,
        cancellable: entry.record.cancellable,
        createdAt: entry.record.createdAt,
        startedAt: entry.record.startedAt,
        finishedAt,
      };

      let terminal: TerminalTaskRecord;
      if (outcome.status === 'completed') {
        terminal = { ...base, status: 'completed' };
      } else if (outcome.status === 'cancelled') {
        terminal = { ...base, status: 'cancelled' };
      } else {
        const redacted = this.sanitizeText(outcome.errorMessage, entry);
        const capped = truncateErrorTail(redacted, MAX_TASK_ERROR_CHARS);
        terminal = {
          ...base,
          status: 'failed',
          ...(outcome.errorCode !== undefined ? { errorCode: outcome.errorCode } : {}),
          errorMessage: capped,
        };
      }

      this.recordRecent(terminal);
      if (outcome.status === 'failed' && terminal.status === 'failed') {
        const failedTerminal = terminal;
        safeLog(this.logger, 'warn', 'Task execution failed', () => {
          const sanitize = (text: string) => this.sanitizeText(text, entry);
          const runtimeLabel = sanitize(safeToString(request.runtime ?? 'native'));
          const errDetails = extractSanitizedErrorDetails(outcome.cause, sanitize);
          return {
            operation: 'task.run',
            taskId: failedTerminal.taskId,
            addonId: failedTerminal.addonId,
            actionId: failedTerminal.actionId,
            gameKey: failedTerminal.gameKey,
            runtime: runtimeLabel,
            finishedAt: failedTerminal.finishedAt,
            ...(failedTerminal.errorCode !== undefined
              ? { errorCode: failedTerminal.errorCode }
              : {}),
            ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
            ...(outcome.signal !== undefined ? { signal: outcome.signal } : {}),
            error: failedTerminal.errorMessage,
            ...errDetails,
          };
        });
      }
      this.emitEvent({ seq: terminal.seq, task: terminal }, entry);

      if (!this.isDisposed) {
        this.pumpQueue();
      }
    };

    let abortingOnError = false;
    try {
      if (entry.cancelling || this.isDisposed) {
        finalize({ status: 'cancelled' });
        return;
      }

      const target = await this.resolveLaunchTarget(entry);
      if (!target.ok) {
        finalize(target.outcome);
        return;
      }

      let resolvedEnv: Readonly<Record<string, string>> | undefined;
      if (request.resolveEnv) {
        if (entry.cancelling || this.isDisposed) {
          finalize({ status: 'cancelled' });
          return;
        }
        try {
          const resolved = await request.resolveEnv();
          entry.redactSecrets = createSecretRedactor(resolved.secretValues ?? []);
          resolvedEnv = resolved.env;
        } catch (err) {
          if (entry.cancelling || this.isDisposed) {
            finalize({ status: 'cancelled' });
            return;
          }
          finalize({
            status: 'failed',
            errorCode: isAddonError(err) ? err.code : 'TASK_EXEC_BLOCKED',
            errorMessage: err instanceof Error ? err.message : safeToString(err),
            cause: err,
          });
          return;
        }
      }

      // Unconditionally re-check cancellation / disposal after BOTH realpath() and resolveEnv()
      if (entry.cancelling || this.isDisposed) {
        finalize({ status: 'cancelled' });
        return;
      }

      const parser = new LineBufferedProgressParser({
        format: request.progressFormat,
        progressRegex: request.progressRegex,
      });

      const isPosix = this.targetPlatform !== 'win32';
      let child: ChildProcess;
      try {
        const baseEnv = request.env ?? this.getBaseEnv();
        const sanitizedEnv = buildSanitizedTaskEnv(baseEnv, resolvedEnv, target.runtime);
        child = this.spawnFn(target.spawnCommand, target.spawnArgs, {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: request.cwd ?? target.defaultCwd,
          env: sanitizedEnv,
          ...(isPosix ? { detached: true } : {}),
        });
      } catch (err) {
        finalize({
          status: 'failed',
          errorCode: isAddonError(err) ? err.code : 'TASK_EXEC_BLOCKED',
          errorMessage: err instanceof Error ? err.message : safeToString(err),
          cause: err,
        });
        return;
      }

      entry.child = child;

      let stderrTail = Buffer.alloc(0);
      const appendStderr = (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        if (buf.length === 0) return;
        if (buf.length >= MAX_STDERR_TAIL_BYTES) {
          stderrTail = Buffer.from(buf.subarray(buf.length - MAX_STDERR_TAIL_BYTES));
          return;
        }
        const total = stderrTail.length + buf.length;
        if (total <= MAX_STDERR_TAIL_BYTES) {
          stderrTail = Buffer.concat([stderrTail, buf]);
        } else {
          const keepFromTail = MAX_STDERR_TAIL_BYTES - buf.length;
          stderrTail = Buffer.concat([
            stderrTail.subarray(stderrTail.length - keepFromTail),
            buf,
          ]);
        }
      };

      const applyProgressUpdates = (updates: readonly { percent: number | null; step: string | null }[]) => {
        if (entry.settled || abortingOnError || updates.length === 0) {
          return;
        }
        let changed = false;
        let nextPercent = entry.record.percent;
        let nextStep = entry.record.step;

        for (const u of updates) {
          if (u.percent !== null && u.percent !== nextPercent) {
            nextPercent = u.percent;
            changed = true;
          }
          if (u.step !== null) {
            const redactedStep = truncateTaskStep(
              this.sanitizeText(u.step, entry),
              MAX_TASK_STEP_CHARS
            );
            if (redactedStep !== nextStep) {
              nextStep = redactedStep;
              changed = true;
            }
          }
        }

        if (changed) {
          entry.record = {
            ...entry.record,
            percent: nextPercent,
            step: nextStep,
          };
          this.scheduleProgressEmit(entry);
        }
      };

      const flushStdout = () => {
        applyProgressUpdates(parser.flush());
      };

      child.on('error', (err: Error) => {
        if (abortingOnError) {
          entry.exitAbortController.abort();
          return;
        }
        if (entry.cancelling || this.isDisposed) {
          finalize({ status: 'cancelled' });
          return;
        }
        finalize({
          status: 'failed',
          errorCode: 'TASK_EXEC_BLOCKED',
          errorMessage: err.message || 'Failed to spawn task process',
          cause: err,
        });
      });

      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (abortingOnError) {
          entry.exitAbortController.abort();
          return;
        }
        flushStdout();
        if (entry.cancelling || this.isDisposed) {
          finalize({ status: 'cancelled' });
          return;
        }
        if (code === 0) {
          finalize({ status: 'completed' });
          return;
        }
        const stderrText = stderrTail.toString('utf8').trim();
        const errorMessage =
          stderrText.length > 0
            ? stderrText
            : `Task process exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`;
        finalize({
          status: 'failed',
          errorMessage,
          exitCode: code,
          signal,
        });
      });

      child.stdout?.on('data', (chunk: Buffer | string) => {
        applyProgressUpdates(parser.push(chunk));
      });
      child.stdout?.once('end', flushStdout);
      child.stdout?.once('close', flushStdout);

      child.stderr?.on('data', (chunk: Buffer | string) => {
        appendStderr(chunk);
      });
    } catch (err) {
      if (
        !entry.settled &&
        entry.child &&
        entry.child.exitCode === null &&
        entry.child.signalCode === null
      ) {
        abortingOnError = true;
        this.clearThrottleTimer(entry);
        try {
          entry.child.once?.('close', () => entry.exitAbortController.abort());
        } catch {
          // Ignore broken EventEmitter handles during error cleanup
        }
        try {
          entry.child.on?.('error', () => entry.exitAbortController.abort());
        } catch {
          // Ignore broken EventEmitter handles during error cleanup
        }
        await this.killChildProcessTree(
          entry,
          'Task killTreeFn threw during post-spawn error cleanup'
        );
      }
      if (!entry.settled) {
        if (entry.cancelling || this.isDisposed) {
          finalize({ status: 'cancelled' });
          return;
        }
        finalize({
          status: 'failed',
          errorCode: isAddonError(err) ? err.code : 'TASK_EXEC_BLOCKED',
          errorMessage: err instanceof Error ? err.message : safeToString(err),
          cause: err,
        });
      }
    }
  }

  private scheduleProgressEmit(entry: ActiveEntry): void {
    if (entry.settled) {
      return;
    }

    const now = this.nowFn();
    const elapsed = now - entry.lastProgressEmitAt;

    if (elapsed >= TASK_PROGRESS_THROTTLE_MS) {
      this.clearThrottleTimer(entry);
      entry.lastProgressEmitAt = now;
      const nextSeq = ++this.seq;
      entry.record = { ...entry.record, seq: nextSeq };
      this.emitEvent({ seq: nextSeq, task: entry.record }, entry);
      return;
    }

    entry.pendingProgressEmit = true;
    if (entry.throttleTimer === undefined) {
      const remaining = Math.max(1, TASK_PROGRESS_THROTTLE_MS - elapsed);
      entry.throttleTimer = setTimeout(() => {
        entry.throttleTimer = undefined;
        if (entry.settled || !entry.pendingProgressEmit) {
          return;
        }
        entry.pendingProgressEmit = false;
        entry.lastProgressEmitAt = this.nowFn();
        const nextSeq = ++this.seq;
        entry.record = { ...entry.record, seq: nextSeq };
        this.emitEvent({ seq: nextSeq, task: entry.record }, entry);
      }, remaining);
      entry.throttleTimer.unref?.();
    }
  }

  private clearThrottleTimer(entry: ActiveEntry): void {
    if (entry.throttleTimer !== undefined) {
      clearTimeout(entry.throttleTimer);
      entry.throttleTimer = undefined;
    }
    entry.pendingProgressEmit = false;
  }

  private recordRecent(record: TerminalTaskRecord): void {
    if (this.maxRecentHistory === 0) {
      return;
    }
    this.recent.unshift(record);
    if (this.recent.length > this.maxRecentHistory) {
      this.recent.length = this.maxRecentHistory;
    }
  }

  private emitEvent(event: AddonTaskEvent, entry?: ActiveEntry): void {
    const activeEntry = entry ?? this.active ?? undefined;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        safeLog(this.logger, 'warn', 'Task event listener threw an error', () => ({
          operation: 'task.emitEvent',
          taskId: event.task.taskId,
          error: this.sanitizeText(err instanceof Error ? err.message : safeToString(err), activeEntry),
        }));
      }
    }
  }
}
