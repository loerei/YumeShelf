import * as crypto from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { AddonError, isAddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { InstalledAddonStore } from './installed-store.js';
import { compareSemver } from './manifest-parser.js';
import { isStrictlyContained, toPosixPath } from './path-utils.js';
import { DEFAULT_FETCH_TIMEOUT_MS, SSRFValidator, safeFetch } from './ssrf-validator.js';
import {
  NOOP_LOGGER,
  safeLog,
  type AddonLogger,
  type AddonManifest,
  type AddonVariantAsset,
  type InstalledAddonRecord,
} from './types.js';
import { DEFAULT_MAX_UNCOMPRESSED_BYTES, ZipExtractor } from './zip-extractor.js';

const ADDON_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;

export interface InstallerOptions {
  readonly fetchFn?: typeof fetch;
  readonly ssrfValidator?: SSRFValidator;
  readonly timeoutMs?: number;
  readonly maxDownloadBytes?: number;
  readonly signal?: AbortSignal;
  readonly logger?: AddonLogger;
  readonly nowFn?: () => number;
}

export interface InstallAddonParams {
  readonly currentAppVersion: string;
  readonly targetOs?: 'win32' | 'linux' | 'darwin';
  readonly targetArch?: 'x64' | 'arm64' | 'x86';
  readonly engineVariant?: string;
  readonly signal?: AbortSignal;
}

export interface LocalImportOptions {
  readonly logger?: AddonLogger;
  readonly nowFn?: () => number;
}

export interface UninstallAddonOptions {
  readonly removeData?: boolean;
  readonly addonDataDir?: string;
}

function normalizeDir(dirPath: string): string {
  return dirPath.replace(/\\/g, '/').replace(/\/+$/, '');
}

function resolveContainedAddonPath(addonsDir: string, id: string): string {
  if (!ADDON_ID_PATTERN.test(id)) {
    throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Invalid add-on id "${id}" for path resolution`, {
      operation: 'installer.containment',
      addonId: id,
    });
  }
  const base = normalizeDir(addonsDir);
  const target = `${base}/${id}`;
  if (!target.startsWith(`${base}/`) || target.includes('..')) {
    throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Add-on path escapes addonsDir: "${id}"`, {
      operation: 'installer.containment',
      addonId: id,
    });
  }
  return target;
}

export function resolveContainedAddonDataPath(addonDataDir: string, id: string): string {
  if (typeof addonDataDir !== 'string' || addonDataDir.trim().length === 0 || addonDataDir.includes('\0')) {
    throw new AddonError('PATH_CONTAINMENT_VIOLATION', 'Invalid addonDataDir for path resolution', {
      operation: 'installer.dataContainment',
      addonId: id,
    });
  }
  if (!ADDON_ID_PATTERN.test(id)) {
    throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Invalid add-on id "${id}" for data path resolution`, {
      operation: 'installer.dataContainment',
      addonId: id,
    });
  }
  const base = toPosixPath(addonDataDir);
  const target = base.endsWith('/') ? `${base}${id}` : `${base}/${id}`;
  if (!isStrictlyContained(base, target) || target.includes('..')) {
    throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Add-on data path escapes addonDataDir: "${id}"`, {
      operation: 'installer.dataContainment',
      addonId: id,
    });
  }
  return target;
}

export function resolveAddonVariant(
  manifest: AddonManifest,
  targetOs: 'win32' | 'linux' | 'darwin',
  targetArch: 'x64' | 'arm64' | 'x86',
  engineVariant?: string
): AddonVariantAsset {
  const variants = manifest.variants;
  if (!variants || variants.length === 0) {
    throw new AddonError('VARIANT_NOT_FOUND', `Add-on "${manifest.id}" has no downloadable variants`, {
      operation: 'installer.resolveVariant',
      addonId: manifest.id,
    });
  }

  for (const variant of variants) {
    const osMatch = !variant.os || variant.os.includes(targetOs);
    const archMatch = !variant.arch || variant.arch.includes(targetArch);
    const engineMatch = !variant.engineVariant || !engineVariant || variant.engineVariant === engineVariant;
    if (osMatch && archMatch && engineMatch) {
      return variant;
    }
  }

  throw new AddonError(
    'VARIANT_NOT_FOUND',
    `No compatible variant found for "${manifest.id}" on ${targetOs}/${targetArch}`,
    { operation: 'installer.resolveVariant', addonId: manifest.id, targetOs, targetArch }
  );
}

async function transactionalDirectorySwap(
  fs: IAddonFileSystem,
  installedStore: InstalledAddonStore,
  logger: AddonLogger,
  stagingDir: string,
  targetDir: string,
  backupDir: string,
  record: InstalledAddonRecord
): Promise<void> {
  let hasBackup = false;
  let swapped = false;

  try {
    if (await fs.exists(targetDir)) {
      await fs.rename(targetDir, backupDir);
      hasBackup = true;
    }
    await fs.rename(stagingDir, targetDir);
    swapped = true;
    await installedStore.upsert(record);
  } catch (err) {
    try {
      if (swapped) {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
      if (hasBackup) {
        await fs.rename(backupDir, targetDir);
      }
    } catch (rollbackErr) {
      safeLog(logger, 'warn', 'Addon install rollback failed', () => ({
        operation: 'install.rollback',
        addonId: record.id,
        error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      }));
    }
    throw err;
  }

  if (hasBackup) {
    await fs.rm(backupDir, { recursive: true, force: true }).catch((cleanupErr) => {
      safeLog(logger, 'warn', 'Post-commit backupDir cleanup failed', () => ({
        operation: 'install.cleanupBackup',
        addonId: record.id,
        error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      }));
    });
  }
}

export class AddonInstaller {
  private readonly addonsDir: string;
  private readonly fs: IAddonFileSystem;
  private readonly zipExtractor: ZipExtractor;
  private readonly installedStore: InstalledAddonStore;
  private readonly fetchFn: typeof fetch;
  private readonly ssrfValidator: SSRFValidator;
  private readonly timeoutMs: number;
  private readonly maxDownloadBytes: number;
  private readonly defaultSignal?: AbortSignal;
  private readonly logger: AddonLogger;
  private readonly nowFn: () => number;

  constructor(
    addonsDir: string,
    fs?: IAddonFileSystem,
    zipExtractor?: ZipExtractor,
    installedStore?: InstalledAddonStore,
    options?: InstallerOptions
  ) {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`timeoutMs must be a finite positive number (got ${String(timeoutMs)})`);
    }
    const maxDownloadBytes = options?.maxDownloadBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
    if (!Number.isFinite(maxDownloadBytes) || maxDownloadBytes <= 0) {
      throw new RangeError(
        `maxDownloadBytes must be a finite positive number (got ${String(maxDownloadBytes)})`
      );
    }

    this.addonsDir = normalizeDir(addonsDir);
    this.fs = fs ?? new NodeAddonFileSystem();
    this.zipExtractor = zipExtractor ?? new ZipExtractor(this.fs);
    this.installedStore =
      installedStore ?? new InstalledAddonStore(`${this.addonsDir}/installed.json`, this.fs);
    this.fetchFn = options?.fetchFn ?? globalThis.fetch;
    this.ssrfValidator = options?.ssrfValidator ?? new SSRFValidator();
    this.timeoutMs = timeoutMs;
    this.maxDownloadBytes = maxDownloadBytes;
    this.defaultSignal = options?.signal;
    this.logger = options?.logger ?? NOOP_LOGGER;
    this.nowFn = options?.nowFn ?? Date.now;
  }

  private async downloadAndHash(
    url: string,
    stagingArchivePath: string,
    signal?: AbortSignal
  ): Promise<string> {
    const response = await safeFetch(url, {
      fetchFn: this.fetchFn,
      ssrfValidator: this.ssrfValidator,
      timeoutMs: this.timeoutMs,
      signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AddonError('REGISTRY_FETCH_FAILED', `Download failed with HTTP ${response.status}`, {
        operation: 'installer.download',
        status: response.status,
      });
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > this.maxDownloadBytes) {
        await response.body?.cancel().catch(() => {});
        throw new AddonError(
          'ARCHIVE_LIMIT_EXCEEDED',
          `Download Content-Length (${contentLength}) exceeds maxDownloadBytes (${this.maxDownloadBytes})`,
          { operation: 'installer.download' }
        );
      }
    }

    if (response.body === null) {
      await this.fs.writeFile(stagingArchivePath, Buffer.alloc(0));
      return crypto.createHash('sha256').digest('hex');
    }

    const ws = this.fs.createWriteStream(stagingArchivePath);
    const hash = crypto.createHash('sha256');
    const reader = response.body.getReader();

    let inactivityTimedOut = false;
    let totalBytes = 0;
    let writeStreamError: unknown;
    ws.on('error', (err) => {
      writeStreamError = err;
    });

    const onAbort = () => {
      reader.cancel(signal?.reason ?? new DOMException('Aborted', 'AbortError')).catch(() => {});
    };

    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    try {
      while (true) {
        signal?.throwIfAborted();
        if (writeStreamError !== undefined) {
          throw writeStreamError;
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
            timer = setTimeout(() => {
              inactivityTimedOut = true;
              const timeoutErr = new DOMException(
                `Download stalled for ${this.timeoutMs}ms`,
                'TimeoutError'
              );
              reader.cancel(timeoutErr).catch(() => {});
              reject(timeoutErr);
            }, this.timeoutMs);
            timer.unref?.();

            reader.read().then(resolve, reject);
          });
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }

        if (inactivityTimedOut) {
          throw new DOMException(`Download stalled for ${this.timeoutMs}ms`, 'TimeoutError');
        }
        signal?.throwIfAborted();
        if (writeStreamError !== undefined) {
          throw writeStreamError;
        }

        const { done, value } = readResult;
        if (done) break;

        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > this.maxDownloadBytes) {
            await reader.cancel().catch(() => {});
            throw new AddonError(
              'ARCHIVE_LIMIT_EXCEEDED',
              `Download exceeded maxDownloadBytes (${this.maxDownloadBytes})`,
              { operation: 'installer.download' }
            );
          }
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(buf);
          if (!ws.write(buf)) {
            await once(ws, 'drain', signal ? { signal } : undefined);
          }
          if (writeStreamError !== undefined) {
            throw writeStreamError;
          }
        }
      }

      ws.end();
      await finished(ws);
      return hash.digest('hex');
    } catch (err) {
      ws.destroy();
      await finished(ws).catch(() => {});
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: unknown }).code === 'ENOSPC'
      ) {
        throw new AddonError(
          'DISK_SPACE_INSUFFICIENT',
          'Disk space exhausted while downloading add-on archive',
          { operation: 'installer.download' },
          { cause: err }
        );
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
  }

  async install(manifest: AddonManifest, params: InstallAddonParams): Promise<InstalledAddonRecord> {
    const signal = params.signal ?? this.defaultSignal;
    signal?.throwIfAborted();

    const targetDir = resolveContainedAddonPath(this.addonsDir, manifest.id);

    if (manifest.minAppVersion && compareSemver(params.currentAppVersion, manifest.minAppVersion) < 0) {
      throw new AddonError(
        'APP_VERSION_INCOMPATIBLE',
        `Add-on "${manifest.id}" requires app version >= ${manifest.minAppVersion} (current: ${params.currentAppVersion})`,
        {
          operation: 'installer.checkAppVersion',
          addonId: manifest.id,
          minAppVersion: manifest.minAppVersion,
          currentAppVersion: params.currentAppVersion,
        }
      );
    }

    const targetOs =
      params.targetOs ??
      (process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux');
    const targetArch =
      params.targetArch ??
      (process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'x64');

    const isManifestOnly =
      (manifest.strategy === 'launch-args' && (!manifest.variants || manifest.variants.length === 0)) ||
      ((manifest.strategy === 'companion' || manifest.strategy === 'task') &&
        manifest.externalExecutable !== undefined &&
        (!manifest.variants || manifest.variants.length === 0));

    const variant = isManifestOnly
      ? undefined
      : resolveAddonVariant(manifest, targetOs, targetArch, params.engineVariant);

    if (variant && (!variant.downloadUrl || !variant.sha256)) {
      throw new AddonError(
        'MANIFEST_INVALID',
        `Add-on "${manifest.id}" variant is missing downloadUrl or sha256 required for remote installation`,
        { operation: 'installer.validateVariant', addonId: manifest.id, version: manifest.version }
      );
    }

    await this.fs.mkdir(this.addonsDir, { recursive: true });
    const ts = this.nowFn();
    const stagingArchivePath = `${this.addonsDir}/.staging_${manifest.id}_${ts}.zip`;
    const stagingDir = `${this.addonsDir}/.staging_${manifest.id}_${ts}`;
    const backupDir = `${this.addonsDir}/.backup_${manifest.id}_${ts}`;

    try {
      if (variant) {
        const actualSha256 = await this.downloadAndHash(variant.downloadUrl, stagingArchivePath, signal);
        if (actualSha256.toLowerCase() !== variant.sha256.toLowerCase()) {
          throw new AddonError(
            'CHECKSUM_MISMATCH',
            `SHA-256 mismatch for "${manifest.id}": expected ${variant.sha256}, got ${actualSha256}`,
            { operation: 'installer.verifyChecksum', addonId: manifest.id, version: manifest.version }
          );
        }

        await this.zipExtractor.extract(stagingArchivePath, stagingDir, { signal });
      } else {
        await this.fs.mkdir(stagingDir, { recursive: true });
        await this.fs.writeFile(`${stagingDir}/manifest.json`, JSON.stringify(manifest, null, 2));
      }

      const record: InstalledAddonRecord = {
        id: manifest.id,
        version: manifest.version,
        installedAt: new Date(this.nowFn()).toISOString(),
        pinned: false,
        autoUpdate: true,
        ...(variant?.id ? { selectedVariant: variant.id } : {}),
        installDir: targetDir,
        manifest,
      };

      await transactionalDirectorySwap(
        this.fs,
        this.installedStore,
        this.logger,
        stagingDir,
        targetDir,
        backupDir,
        record
      );

      return record;
    } catch (err) {
      safeLog(this.logger, 'warn', 'Cleaning up staging artifacts after install failure', () => ({
        operation: 'installer.cleanupStaging',
        addonId: manifest.id,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (isAddonError(err) || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
        throw err;
      }
      throw err;
    } finally {
      await this.fs.unlink(stagingArchivePath).catch(() => {});
      await this.fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async uninstall(id: string, options?: UninstallAddonOptions): Promise<void> {
    const targetDir = resolveContainedAddonPath(this.addonsDir, id);
    const dataDir =
      options?.removeData === true && options.addonDataDir !== undefined
        ? resolveContainedAddonDataPath(options.addonDataDir, id)
        : undefined;
    await this.fs.rm(targetDir, { recursive: true, force: true });
    if (dataDir !== undefined) {
      await this.fs.rm(dataDir, { recursive: true, force: true });
    }
    await this.installedStore.remove(id);
  }
}

export class LocalArchiveImporter {
  private readonly addonsDir: string;
  private readonly fs: IAddonFileSystem;
  private readonly zipExtractor: ZipExtractor;
  private readonly installedStore: InstalledAddonStore;
  private readonly logger: AddonLogger;
  private readonly nowFn: () => number;

  constructor(
    addonsDir: string,
    fs?: IAddonFileSystem,
    zipExtractor?: ZipExtractor,
    installedStore?: InstalledAddonStore,
    options?: LocalImportOptions
  ) {
    this.addonsDir = normalizeDir(addonsDir);
    this.fs = fs ?? new NodeAddonFileSystem();
    this.zipExtractor = zipExtractor ?? new ZipExtractor(this.fs);
    this.installedStore =
      installedStore ?? new InstalledAddonStore(`${this.addonsDir}/installed.json`, this.fs);
    this.logger = options?.logger ?? NOOP_LOGGER;
    this.nowFn = options?.nowFn ?? Date.now;
  }

  async importArchive(
    archivePath: string,
    manifest: AddonManifest,
    params?: { readonly currentAppVersion?: string; readonly signal?: AbortSignal }
  ): Promise<InstalledAddonRecord> {
    params?.signal?.throwIfAborted();
    const targetDir = resolveContainedAddonPath(this.addonsDir, manifest.id);

    if (
      params?.currentAppVersion &&
      manifest.minAppVersion &&
      compareSemver(params.currentAppVersion, manifest.minAppVersion) < 0
    ) {
      throw new AddonError(
        'APP_VERSION_INCOMPATIBLE',
        `Add-on "${manifest.id}" requires app version >= ${manifest.minAppVersion} (current: ${params.currentAppVersion})`,
        { operation: 'localImporter.checkAppVersion', addonId: manifest.id }
      );
    }

    await this.fs.mkdir(this.addonsDir, { recursive: true });
    const ts = this.nowFn();
    const stagingDir = `${this.addonsDir}/.staging_${manifest.id}_${ts}`;
    const backupDir = `${this.addonsDir}/.backup_${manifest.id}_${ts}`;

    try {
      await this.zipExtractor.extract(archivePath, stagingDir, { signal: params?.signal });

      const record: InstalledAddonRecord = {
        id: manifest.id,
        version: manifest.version,
        installedAt: new Date(this.nowFn()).toISOString(),
        pinned: false,
        autoUpdate: false,
        installDir: targetDir,
        manifest,
      };

      await transactionalDirectorySwap(
        this.fs,
        this.installedStore,
        this.logger,
        stagingDir,
        targetDir,
        backupDir,
        record
      );

      return record;
    } finally {
      await this.fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
