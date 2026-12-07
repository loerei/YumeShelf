import * as crypto from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Writable } from 'node:stream';
import {
  ALLOWED_MODEL_HOSTS,
  BERGAMOT_MODEL_MANIFEST,
  assertValidPairId,
  getBergamotManifestEntry,
  isSafeArtifactFilename,
  type BergamotArtifactSpec,
  type BergamotModelManifestEntry,
} from './model-manifest.js';

export type BergamotModelState =
  | { readonly kind: 'not-installed' }
  | {
      readonly kind: 'downloading';
      readonly downloadedBytes: number;
      readonly totalBytes: number;
      readonly percent: number;
    }
  | { readonly kind: 'installed'; readonly sizeBytes: number };

export interface BergamotModelListItem {
  readonly pairId: string;
  readonly from: string;
  readonly to: string;
  readonly version: string;
  readonly license: string;
  readonly totalBytes: number;
  readonly state: BergamotModelState;
}

export const MAX_REDIRECTS = 5;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_READ_TIMEOUT_MS = 30_000;

const TRANSIENT_FS_RETRY_DELAYS_MS: readonly number[] = [50, 100];

export interface BergamotDownloadProgress {
  readonly pairId: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number;
}

export interface DownloadModelOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: BergamotDownloadProgress) => void;
}

export interface InstalledModelFiles {
  readonly pairId: string;
  readonly dir: string;
  readonly sizeBytes: number;
  readonly files: {
    readonly model: string;
    readonly vocab?: string;
    readonly srcvocab?: string;
    readonly trgvocab?: string;
    readonly lex?: string;
  };
}

export interface BergamotModelManagerFs {
  mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined | void>;
  readdir(dirPath: string): Promise<string[]>;
  stat(targetPath: string): Promise<{ size: number; isDirectory(): boolean; isFile(): boolean }>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  createWriteStream(filePath: string): Writable;
}

export interface BergamotModelManagerOptions {
  readonly userDataDir: string;
  readonly manifest?: readonly BergamotModelManifestEntry[];
  readonly fs?: BergamotModelManagerFs;
  readonly fetch?: typeof fetch;
  readonly targetPlatform?: NodeJS.Platform;
  readonly pathImpl?: typeof path.posix | typeof path.win32;
  readonly requestTimeoutMs?: number;
  readonly idleReadTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

function createDefaultFs(): BergamotModelManagerFs {
  return {
    mkdir: (dirPath, options) => fs.promises.mkdir(dirPath, options),
    readdir: (dirPath) => fs.promises.readdir(dirPath),
    stat: (targetPath) => fs.promises.stat(targetPath),
    rename: (oldPath, newPath) => fs.promises.rename(oldPath, newPath),
    rm: (targetPath, options) => fs.promises.rm(targetPath, options),
    createWriteStream: (filePath) => fs.createWriteStream(filePath),
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

function isTransientFsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM';
}

export function assertAllowlistedHttpsUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Disallowed model URL protocol or credentials: ${parsed.protocol}`);
  }
  if (parsed.port !== '') {
    throw new Error(`Disallowed non-default model URL port: ${parsed.port}`);
  }
  if (!ALLOWED_MODEL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Disallowed model host: ${parsed.hostname}`);
  }
  return parsed;
}

export async function fetchWithAllowlistedRedirects(
  fetchImpl: typeof fetch,
  initialUrl: string,
  signal?: AbortSignal,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<Response> {
  let currentUrl = assertAllowlistedHttpsUrl(initialUrl).toString();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const hopController = new AbortController();
    const onAbort = () => hopController.abort(signal?.reason);
    if (signal?.aborted) {
      hopController.abort(signal.reason);
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(
      () => hopController.abort(new Error(`Request timed out after ${requestTimeoutMs}ms`)),
      requestTimeoutMs
    );
    let res: Response;
    try {
      res = await fetchImpl(currentUrl, { redirect: 'manual', signal: hopController.signal });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${res.status}) missing Location header`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECTS})`);
      }
      currentUrl = assertAllowlistedHttpsUrl(new URL(location, currentUrl).toString()).toString();
      continue;
    }

    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Model download failed with HTTP ${res.status}`);
    }
    return res;
  }
  throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECTS})`);
}

async function finishWriteStream(stream: Writable): Promise<void> {
  if (stream.writableFinished) {
    if (!stream.closed && !stream.destroyed) {
      await abortWriteStream(stream);
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const waitForClose = 'fd' in stream || (stream as { autoDestroy?: boolean }).autoDestroy === true;

    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('finish', onFinish);
      stream.removeListener('close', onClose);
    };
    const onError = (err: Error) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    const onFinish = () => {
      if (!waitForClose || stream.closed || stream.destroyed) {
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      }
    };
    const onClose = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve();
      }
    };

    stream.once('error', onError);
    stream.once('finish', onFinish);
    stream.once('close', onClose);
    stream.end();
  });
}

async function abortWriteStream(stream: Writable): Promise<void> {
  if (stream.closed || stream.destroyed) {
    return;
  }
  await new Promise<void>((resolve) => {
    const done = () => {
      stream.removeListener('close', done);
      stream.removeListener('error', done);
      resolve();
    };
    stream.once('close', done);
    stream.once('error', done);
    stream.destroy();
  });
}

export class BergamotModelManager {
  readonly modelsRootDir: string;

  readonly #manifest: readonly BergamotModelManifestEntry[];
  readonly #fs: BergamotModelManagerFs;
  readonly #fetch: typeof fetch;
  readonly #path: typeof path.posix | typeof path.win32;
  readonly #requestTimeoutMs: number;
  readonly #idleReadTimeoutMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;

  readonly #activePairOps = new Map<string, 'downloading' | 'deleting'>();
  readonly #downloadProgress = new Map<string, { downloadedBytes: number; totalBytes: number; percent: number }>();

  constructor(options: BergamotModelManagerOptions) {
    const platform = options.targetPlatform ?? process.platform;
    this.#path = options.pathImpl ?? (platform === 'win32' ? path.win32 : path.posix);
    this.modelsRootDir = this.#path.join(options.userDataDir, 'translation-models', 'bergamot');
    this.#manifest = options.manifest ?? BERGAMOT_MODEL_MANIFEST;
    this.#fs = options.fs ?? createDefaultFs();
    this.#fetch = options.fetch ?? fetch;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#idleReadTimeoutMs = options.idleReadTimeoutMs ?? DEFAULT_IDLE_READ_TIMEOUT_MS;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
  }

  #assertContainedPath(targetPath: string): string {
    const resolvedRoot = this.#path.resolve(this.modelsRootDir);
    const resolvedTarget = this.#path.resolve(targetPath);
    const rootPrefix = resolvedRoot.endsWith(this.#path.sep)
      ? resolvedRoot
      : `${resolvedRoot}${this.#path.sep}`;
    if (!resolvedTarget.startsWith(rootPrefix)) {
      throw new Error(`Path escapes Bergamot models directory: ${targetPath}`);
    }
    return resolvedTarget;
  }

  #resolvePairDir(pairId: string): string {
    const validPairId = assertValidPairId(pairId);
    return this.#assertContainedPath(this.#path.join(this.modelsRootDir, validPairId));
  }

  #resolveArtifactPath(dirPath: string, filename: string): string {
    if (!isSafeArtifactFilename(filename)) {
      throw new Error(`Unsafe Bergamot artifact filename: ${filename}`);
    }
    return this.#assertContainedPath(this.#path.join(dirPath, filename));
  }

  async #retryOnTransientFsError<T>(operation: () => Promise<T>): Promise<T> {
    const maxAttempts = TRANSIENT_FS_RETRY_DELAYS_MS.length + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await operation();
      } catch (err) {
        lastError = err;
        if (!isTransientFsLockError(err) || attempt === maxAttempts - 1) {
          throw err;
        }
        await this.#sleep(TRANSIENT_FS_RETRY_DELAYS_MS[attempt]);
      }
    }
    throw lastError;
  }

  async #exists(targetPath: string): Promise<boolean> {
    try {
      await this.#fs.stat(targetPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }

  async sweepStaleTempFiles(): Promise<void> {
    let entries: string[];
    try {
      entries = await this.#fs.readdir(this.modelsRootDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }

    for (const entryName of entries) {
      if (!entryName.endsWith('.tmp') && !entryName.includes('.bak.')) {
        continue;
      }
      const pairPrefix = entryName.split('.')[0] ?? '';
      if (this.#activePairOps.has(pairPrefix)) {
        continue;
      }
      const targetPath = this.#assertContainedPath(this.#path.join(this.modelsRootDir, entryName));
      await this.#retryOnTransientFsError(() => this.#fs.rm(targetPath, { recursive: true, force: true })).catch(
        () => {}
      );
    }
  }

  async getInstalledModelFiles(pairId: string): Promise<InstalledModelFiles | null> {
    const validPairId = assertValidPairId(pairId);
    const entry = getBergamotManifestEntry(validPairId, this.#manifest);
    if (!entry) {
      return null;
    }

    const pairDir = this.#resolvePairDir(validPairId);
    const files: {
      model?: string;
      vocab?: string;
      srcvocab?: string;
      trgvocab?: string;
      lex?: string;
    } = {};
    let totalSize = 0;

    for (const spec of entry.artifacts) {
      const filePath = this.#resolveArtifactPath(pairDir, spec.filename);
      try {
        const stat = await this.#fs.stat(filePath);
        if (!stat.isFile()) {
          return null;
        }
        totalSize += stat.size;
        files[spec.role] = filePath;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          return null;
        }
        throw err;
      }
    }

    if (!files.model) {
      return null;
    }

    return {
      pairId: validPairId,
      dir: pairDir,
      sizeBytes: totalSize,
      files: {
        model: files.model,
        ...(files.vocab ? { vocab: files.vocab } : {}),
        ...(files.srcvocab ? { srcvocab: files.srcvocab } : {}),
        ...(files.trgvocab ? { trgvocab: files.trgvocab } : {}),
        ...(files.lex ? { lex: files.lex } : {}),
      },
    };
  }

  async listModels(): Promise<BergamotModelListItem[]> {
    const items: BergamotModelListItem[] = [];
    for (const entry of this.#manifest) {
      let state: BergamotModelState;
      if (this.#activePairOps.get(entry.pairId) === 'downloading') {
        const progress = this.#downloadProgress.get(entry.pairId) ?? {
          downloadedBytes: 0,
          totalBytes: entry.totalBytes,
          percent: 0,
        };
        state = {
          kind: 'downloading',
          downloadedBytes: progress.downloadedBytes,
          totalBytes: progress.totalBytes,
          percent: progress.percent,
        };
      } else {
        const installed = await this.getInstalledModelFiles(entry.pairId);
        state = installed
          ? { kind: 'installed', sizeBytes: installed.sizeBytes }
          : { kind: 'not-installed' };
      }

      items.push({
        pairId: entry.pairId,
        from: entry.from,
        to: entry.to,
        version: entry.version,
        license: entry.license,
        totalBytes: entry.totalBytes,
        state,
      });
    }
    return items;
  }

  async downloadModel(pairId: string, options?: DownloadModelOptions): Promise<InstalledModelFiles> {
    const validPairId = assertValidPairId(pairId);
    const entry = getBergamotManifestEntry(validPairId, this.#manifest);
    if (!entry) {
      throw new Error(`Unknown Bergamot model pair: ${validPairId}`);
    }

    const activeOp = this.#activePairOps.get(validPairId);
    if (activeOp) {
      throw new Error(`Operation already in progress for Bergamot model ${validPairId} (${activeOp})`);
    }

    const finalDir = this.#resolvePairDir(validPairId);
    const tmpDir = this.#assertContainedPath(this.#path.join(this.modelsRootDir, `${validPairId}.tmp`));

    this.#activePairOps.set(validPairId, 'downloading');
    this.#downloadProgress.set(validPairId, {
      downloadedBytes: 0,
      totalBytes: entry.totalBytes,
      percent: 0,
    });

    let swapped = false;
    try {
      await this.#fs.mkdir(this.modelsRootDir, { recursive: true });
      await this.#retryOnTransientFsError(() => this.#fs.rm(tmpDir, { recursive: true, force: true }));
      await this.#fs.mkdir(tmpDir, { recursive: true });

      let pairDownloadedBytes = 0;

      for (const spec of entry.artifacts) {
        const destFilePath = this.#resolveArtifactPath(tmpDir, spec.filename);
        await this.#downloadAndVerifyArtifact(
          validPairId,
          entry.totalBytes,
          spec,
          destFilePath,
          (chunkLen) => {
            pairDownloadedBytes += chunkLen;
            const percent =
              entry.totalBytes > 0
                ? Math.min(100, Math.round((pairDownloadedBytes / entry.totalBytes) * 100))
                : 100;
            this.#downloadProgress.set(validPairId, {
              downloadedBytes: pairDownloadedBytes,
              totalBytes: entry.totalBytes,
              percent,
            });
            options?.onProgress?.({
              pairId: validPairId,
              downloadedBytes: pairDownloadedBytes,
              totalBytes: entry.totalBytes,
              percent,
            });
          },
          options?.signal
        );
      }

      const finalExists = await this.#exists(finalDir);
      if (finalExists) {
        const backupDir = this.#assertContainedPath(
          this.#path.join(this.modelsRootDir, `${validPairId}.bak.${this.#now()}`)
        );
        await this.#retryOnTransientFsError(() => this.#fs.rename(finalDir, backupDir));
        try {
          await this.#retryOnTransientFsError(() => this.#fs.rename(tmpDir, finalDir));
          swapped = true;
        } catch (swapErr) {
          await this.#retryOnTransientFsError(() => this.#fs.rename(backupDir, finalDir)).catch(() => {});
          throw swapErr;
        }
        await this.#retryOnTransientFsError(() =>
          this.#fs.rm(backupDir, { recursive: true, force: true })
        ).catch(() => {});
      } else {
        await this.#retryOnTransientFsError(() => this.#fs.rename(tmpDir, finalDir));
        swapped = true;
      }

      const installed = await this.getInstalledModelFiles(validPairId);
      if (!installed) {
        throw new Error(`Installed Bergamot model files missing after swap for ${validPairId}`);
      }
      return installed;
    } finally {
      if (!swapped) {
        await this.#retryOnTransientFsError(() =>
          this.#fs.rm(tmpDir, { recursive: true, force: true })
        ).catch(() => {});
      }
      this.#downloadProgress.delete(validPairId);
      this.#activePairOps.delete(validPairId);
    }
  }

  async #downloadAndVerifyArtifact(
    pairId: string,
    _pairTotalBytes: number,
    spec: BergamotArtifactSpec,
    destFilePath: string,
    onChunkBytes: (chunkLength: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }

    const res = await fetchWithAllowlistedRedirects(
      this.#fetch,
      spec.url,
      signal,
      this.#requestTimeoutMs
    );
    const body = res.body;
    if (!body) {
      throw new Error(`Model download returned empty body for ${pairId}/${spec.filename}`);
    }

    const reader = body.getReader();
    const writeStream = this.#fs.createWriteStream(destFilePath);
    const hash = crypto.createHash('sha256');
    const streamController = new AbortController();

    let writeStreamError: Error | null = null;
    const onWriteError = (err: Error) => {
      writeStreamError = err;
      if (!streamController.signal.aborted) {
        streamController.abort(err);
      }
    };
    writeStream.on('error', onWriteError);

    const onExternalAbort = () => {
      streamController.abort(signal?.reason);
    };
    if (signal?.aborted) {
      streamController.abort(signal.reason);
    } else {
      signal?.addEventListener('abort', onExternalAbort, { once: true });
    }

    let receivedBytes = 0;
    let streamFinished = false;

    const readNextWithIdleTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (streamController.signal.aborted) {
        throw toAbortError(streamController.signal.reason);
      }

      const readPromise = reader.read();
      readPromise.catch(() => {});

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      try {
        const abortOrTimeout = new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(toAbortError(streamController.signal.reason));
            void reader.cancel().catch(() => {});
          };
          if (streamController.signal.aborted) {
            onAbort();
            return;
          }
          streamController.signal.addEventListener('abort', onAbort, { once: true });
          idleTimer = setTimeout(() => {
            streamController.abort(
              new Error(`Model download stream stalled after ${this.#idleReadTimeoutMs}ms`)
            );
          }, this.#idleReadTimeoutMs);
        });

        const result = await Promise.race([abortOrTimeout, readPromise]);
        if (streamController.signal.aborted) {
          throw toAbortError(streamController.signal.reason);
        }
        return result;
      } finally {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
        }
        if (onAbort) {
          streamController.signal.removeEventListener('abort', onAbort);
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await readNextWithIdleTimeout();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }

        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        receivedBytes += chunk.byteLength;
        if (receivedBytes > spec.bytes) {
          throw new Error(
            `Artifact ${spec.filename} exceeded byte ceiling (${receivedBytes} > ${spec.bytes})`
          );
        }

        hash.update(chunk);

        if (writeStreamError) {
          throw writeStreamError;
        }

        const canContinue = writeStream.write(chunk);
        if (!canContinue) {
          await once(writeStream, 'drain', { signal: streamController.signal });
        }

        onChunkBytes(chunk.byteLength);
      }

      if (writeStreamError) {
        throw writeStreamError;
      }

      await finishWriteStream(writeStream);
      streamFinished = true;

      const actualSha256 = hash.digest('hex').toLowerCase();
      if (actualSha256 !== spec.sha256.toLowerCase()) {
        throw new Error(
          `SHA-256 mismatch for ${pairId}/${spec.filename}: expected ${spec.sha256}, got ${actualSha256}`
        );
      }
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      writeStream.removeListener('error', onWriteError);
      if (!streamFinished) {
        await reader.cancel().catch(() => {});
        await abortWriteStream(writeStream);
      } else {
        reader.releaseLock();
      }
    }
  }

  async deleteModel(pairId: string): Promise<void> {
    const validPairId = assertValidPairId(pairId);
    const activeOp = this.#activePairOps.get(validPairId);
    if (activeOp) {
      throw new Error(`Operation already in progress for Bergamot model ${validPairId} (${activeOp})`);
    }

    const pairDir = this.#resolvePairDir(validPairId);
    this.#activePairOps.set(validPairId, 'deleting');
    try {
      await this.#retryOnTransientFsError(() => this.#fs.rm(pairDir, { recursive: true, force: true }));
    } finally {
      this.#activePairOps.delete(validPairId);
    }
  }
}
