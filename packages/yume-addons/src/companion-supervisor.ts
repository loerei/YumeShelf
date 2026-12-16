import { spawn, type ChildProcess } from 'node:child_process';
import { AddonError, isAddonError } from './errors.js';
import { validateExternalExecutablePath } from './external-executable.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import {
  dirnameCrossPlatform,
  isStrictlyContained,
  resolveCrossPlatformPath,
  toPosixPath,
} from './path-utils.js';
import {
  NOOP_LOGGER,
  safeLog,
  type AddonLogger,
  type ExternalExecutableSpec,
} from './types.js';

export const DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5_000;

const BLOCKED_SCRIPT_EXT = /\.(?:bat|cmd)$/i;

export interface CompanionSpawnOptions {
  readonly shell: false;
  readonly windowsHide: true;
  readonly stdio: 'ignore';
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type CompanionSpawnFn = (
  command: string,
  args: readonly string[],
  options: CompanionSpawnOptions
) => ChildProcess;

export type KillTreeFn = (pid: number) => Promise<void> | void;

export interface CompanionSupervisorOptions {
  readonly fs?: IAddonFileSystem;
  readonly gracefulShutdownTimeoutMs?: number;
  readonly spawnFn?: CompanionSpawnFn;
  readonly killTreeFn?: KillTreeFn;
  readonly logger?: AddonLogger;
}

export interface CompanionLaunchRequest {
  readonly addonId: string;
  readonly addonDir: string;
  readonly entryPoint?: string;
  readonly externalExecutablePath?: string;
  readonly externalExecutableSpec?: ExternalExecutableSpec;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

interface TrackedChild {
  readonly addonId: string;
  readonly child: ChildProcess;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function defaultSpawnFn(
  command: string,
  args: readonly string[],
  options: CompanionSpawnOptions
): ChildProcess {
  return spawn(command, [...args], {
    shell: options.shell,
    windowsHide: options.windowsHide,
    stdio: options.stdio,
    cwd: options.cwd,
    env: options.env,
  });
}

function defaultKillTreeFn(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if (getErrCode(err) !== 'ESRCH') {
      throw err;
    }
  }
}

export class CompanionSupervisor implements AsyncDisposable {
  private readonly fs: IAddonFileSystem;
  private readonly gracefulShutdownTimeoutMs: number;
  private readonly spawnFn: CompanionSpawnFn;
  private readonly killTreeFn: KillTreeFn;
  private readonly logger: AddonLogger;
  private readonly tracked = new Map<string, Set<TrackedChild>>();
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(options?: CompanionSupervisorOptions) {
    const timeoutMs = options?.gracefulShutdownTimeoutMs ?? DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(
        `gracefulShutdownTimeoutMs must be a finite positive number (got ${String(timeoutMs)})`
      );
    }

    this.fs = options?.fs ?? new NodeAddonFileSystem();
    this.gracefulShutdownTimeoutMs = timeoutMs;
    this.spawnFn = options?.spawnFn ?? defaultSpawnFn;
    this.killTreeFn = options?.killTreeFn ?? defaultKillTreeFn;
    this.logger = options?.logger ?? NOOP_LOGGER;
  }

  async launch(gameKey: string, request: CompanionLaunchRequest): Promise<ChildProcess | null> {
    if (this.disposed) {
      return null;
    }

    let executablePath: string;
    let defaultCwd: string;

    if (!request.entryPoint) {
      if (!request.externalExecutablePath) {
        throw new AddonError(
          'EXTERNAL_EXECUTABLE_MISSING',
          `Companion "${request.addonId}" requires an external executable path`,
          { operation: 'companion.launch', addonId: request.addonId }
        );
      }
      const externalExeReal = toPosixPath(
        await validateExternalExecutablePath(
          this.fs,
          request.externalExecutablePath,
          request.externalExecutableSpec
        )
      );
      executablePath = externalExeReal;
      defaultCwd = dirnameCrossPlatform(externalExeReal);
    } else {
      if (BLOCKED_SCRIPT_EXT.test(request.entryPoint)) {
        throw new AddonError(
          'COMPANION_EXEC_BLOCKED',
          `Blocked raw batch/cmd companion entryPoint "${request.entryPoint}"`,
          { operation: 'companion.launch', addonId: request.addonId }
        );
      }

      let addonDirReal: string;
      let entryReal: string;
      try {
        addonDirReal = toPosixPath(await this.fs.realpath(request.addonDir));
        const candidate = resolveCrossPlatformPath(addonDirReal, request.entryPoint);
        entryReal = toPosixPath(await this.fs.realpath(candidate));
      } catch (err) {
        throw new AddonError(
          'PATH_CONTAINMENT_VIOLATION',
          `Failed to resolve companion entryPoint "${request.entryPoint}"`,
          { operation: 'companion.launch', addonId: request.addonId },
          { cause: err }
        );
      }

      if (!isStrictlyContained(addonDirReal, entryReal)) {
        throw new AddonError(
          'PATH_CONTAINMENT_VIOLATION',
          `Companion entryPoint "${request.entryPoint}" escapes addonDir`,
          { operation: 'companion.launch', addonId: request.addonId }
        );
      }

      if (
        request.externalExecutableSpec &&
        request.externalExecutableSpec.required !== false &&
        !request.externalExecutablePath
      ) {
        throw new AddonError(
          'EXTERNAL_EXECUTABLE_MISSING',
          `Companion "${request.addonId}" requires an external executable path`,
          { operation: 'companion.launch', addonId: request.addonId }
        );
      }

      if (request.externalExecutablePath !== undefined) {
        await validateExternalExecutablePath(
          this.fs,
          request.externalExecutablePath,
          request.externalExecutableSpec
        );
      }

      executablePath = entryReal;
      defaultCwd = addonDirReal;
    }

    // Re-check disposed AFTER async realpath/validation to prevent TOCTOU spawn after dispose()
    if (this.disposed) {
      return null;
    }

    let child: ChildProcess;
    try {
      child = this.spawnFn(executablePath, request.args ?? [], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
        cwd: request.cwd ?? defaultCwd,
        env: request.env,
      });
    } catch (err) {
      if (isAddonError(err)) throw err;
      throw new AddonError(
        'COMPANION_EXEC_BLOCKED',
        `Failed to spawn companion "${request.addonId}"`,
        { operation: 'companion.spawn', addonId: request.addonId },
        { cause: err }
      );
    }

    let bucket = this.tracked.get(gameKey);
    if (!bucket) {
      bucket = new Set<TrackedChild>();
      this.tracked.set(gameKey, bucket);
    }
    const entry: TrackedChild = { addonId: request.addonId, child };
    bucket.add(entry);

    const deregister = () => {
      bucket?.delete(entry);
      if (bucket && bucket.size === 0) {
        this.tracked.delete(gameKey);
      }
    };

    child.once('exit', deregister);
    child.once('close', deregister);
    child.once('error', deregister);

    return child;
  }

  private async terminateChild(entry: TrackedChild): Promise<void> {
    const { child, addonId } = entry;
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch (err) {
      if (getErrCode(err) === 'ESRCH') {
        return;
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;

    const exitPromise = new Promise<void>((resolve) => {
      const done = () => {
        exited = true;
        resolve();
      };
      child.once('exit', done);
      child.once('close', done);
      child.once('error', done);
    });
    exitPromise.catch(() => {});

    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.gracefulShutdownTimeoutMs);
      timer.unref?.();
    });

    try {
      await Promise.race([exitPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }

    if (!exited && child.exitCode === null && child.signalCode === null) {
      safeLog(this.logger, 'warn', 'Companion did not exit gracefully; escalating to SIGKILL / killTreeFn', () => ({
        operation: 'companion.escalateKill',
        addonId,
        pid: child.pid,
      }));
      if (typeof child.pid === 'number') {
        await Promise.resolve(this.killTreeFn(child.pid)).catch(() => {});
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }

  async stop(gameKey: string): Promise<void> {
    const bucket = this.tracked.get(gameKey);
    if (!bucket) return;
    this.tracked.delete(gameKey);

    // LIFO teardown order
    const entries = [...bucket].reverse();
    for (const entry of entries) {
      await this.terminateChild(entry);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.disposePromise) {
      return this.disposePromise;
    }
    const keys = [...this.tracked.keys()];
    this.disposePromise = Promise.all(keys.map((k) => this.stop(k))).then(() => undefined);
    return this.disposePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
