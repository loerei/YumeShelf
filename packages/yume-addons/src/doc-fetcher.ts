import { AddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import type { InstalledAddonStore } from './installed-store.js';
import { isStrictlyContained } from './path-utils.js';
import type { AddonRegistryClient } from './registry.js';
import { DEFAULT_FETCH_TIMEOUT_MS, SSRFValidator, safeFetch } from './ssrf-validator.js';
import { NOOP_LOGGER, safeLog, type AddonLogger, type AddonManifest } from './types.js';
import { assertValidAddonId } from './validation-utils.js';

export const MAX_ADDON_DOC_BYTES = 1_048_576;

export type AddonDocType = 'readme' | 'changelog' | 'license';

const DOC_TYPE_CONFIG: Record<
  AddonDocType,
  { readonly filenames: readonly string[]; readonly remoteKey: 'readmeUrl' | 'changelogUrl' | 'licenseUrl' }
> = {
  readme: { filenames: ['README.md'], remoteKey: 'readmeUrl' },
  changelog: { filenames: ['CHANGELOG.md'], remoteKey: 'changelogUrl' },
  license: { filenames: ['LICENSE', 'LICENSE.md', 'LICENSE.txt'], remoteKey: 'licenseUrl' },
};

export interface AddonDocFetcherOptions {
  readonly addonsDir: string;
  readonly fs?: IAddonFileSystem;
  readonly installedStore: InstalledAddonStore;
  readonly registryClient: AddonRegistryClient;
  readonly registryCachePath?: string;
  readonly fetchFn?: typeof fetch;
  readonly ssrfValidator?: SSRFValidator;
  readonly docFetchTimeoutMs?: number;
  readonly maxDocBytes?: number;
  readonly signal?: AbortSignal;
  readonly logger?: AddonLogger;
  readonly getLastKnownCatalog?: () => readonly AddonManifest[] | null;
  readonly setLastKnownCatalog?: (addons: readonly AddonManifest[]) => void;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function createAbortError(message = 'AddonDocFetcher operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export class AddonDocFetcher {
  private readonly normAddonsDir: string;
  private readonly fs: IAddonFileSystem;
  private readonly installedStore: InstalledAddonStore;
  private readonly registryClient: AddonRegistryClient;
  private readonly registryCachePath: string;
  private readonly fetchFn: typeof fetch;
  private readonly ssrfValidator: SSRFValidator;
  private readonly docFetchTimeoutMs: number;
  private readonly maxDocBytes: number;
  private readonly signal?: AbortSignal;
  private readonly logger: AddonLogger;
  private readonly getLastKnownCatalog?: () => readonly AddonManifest[] | null;
  private readonly setLastKnownCatalog?: (addons: readonly AddonManifest[]) => void;

  constructor(options: AddonDocFetcherOptions) {
    const docFetchTimeoutMs = options.docFetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    if (!Number.isFinite(docFetchTimeoutMs) || docFetchTimeoutMs <= 0) {
      throw new RangeError('docFetchTimeoutMs must be a finite positive number');
    }

    const maxDocBytes = options.maxDocBytes ?? MAX_ADDON_DOC_BYTES;
    if (!Number.isFinite(maxDocBytes) || maxDocBytes <= 0) {
      throw new RangeError('maxDocBytes must be a finite positive number');
    }

    this.normAddonsDir = options.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
    this.fs = options.fs ?? new NodeAddonFileSystem();
    this.installedStore = options.installedStore;
    this.registryClient = options.registryClient;
    this.registryCachePath = options.registryCachePath ?? `${this.normAddonsDir}/registry-cache.json`;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.ssrfValidator = options.ssrfValidator ?? new SSRFValidator();
    this.docFetchTimeoutMs = docFetchTimeoutMs;
    this.maxDocBytes = maxDocBytes;
    this.signal = options.signal;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.getLastKnownCatalog = options.getLastKnownCatalog;
    this.setLastKnownCatalog = options.setLastKnownCatalog;
  }

  private readChunkWithAbort(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal
  ): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? createAbortError());
    }
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? createAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  public async getDoc(addonId: string, docType: AddonDocType): Promise<string | null> {
    assertValidAddonId(addonId);
    if (!Object.hasOwn(DOC_TYPE_CONFIG, docType)) {
      throw new Error(`Invalid docType: ${String(docType)}`);
    }
    const { filenames, remoteKey } = DOC_TYPE_CONFIG[docType];

    const installedEnvelope = await this.installedStore.load();
    const installedRecord = installedEnvelope.addons.find((entry) => entry.id === addonId);

    let manifest: AddonManifest | undefined = installedRecord?.manifest;
    if (!manifest) {
      const lastKnown = this.getLastKnownCatalog?.();
      if (lastKnown) {
        manifest = lastKnown.find((entry) => entry.id === addonId);
      }
      if (!manifest) {
        const cached = await this.registryClient.loadCache(this.registryCachePath);
        if (cached) {
          this.setLastKnownCatalog?.(cached.addons);
          manifest = cached.addons.find((entry) => entry.id === addonId);
        }
      }
    }

    if (!installedRecord && !manifest) {
      return null;
    }

    if (installedRecord) {
      const installDir = installedRecord.installDir ?? `${this.normAddonsDir}/${installedRecord.id}`;

      let installDirReal: string | null = null;
      try {
        installDirReal = await this.fs.realpath(installDir);
      } catch (err) {
        if (getErrCode(err) !== 'ENOENT') {
          throw err;
        }
      }

      if (installDirReal !== null) {
        const normInstallDirReal = installDirReal.replace(/\\/g, '/').replace(/\/+$/, '');
        for (const fileName of filenames) {
          const candidate = `${normInstallDirReal}/${fileName}`;

          let candidateReal: string | null = null;
          let docStat: Awaited<ReturnType<IAddonFileSystem['stat']>> | null = null;
          let isSymlink = false;

          try {
            candidateReal = await this.fs.realpath(candidate);
            const candidateLstat = await this.fs.lstat(candidate);
            isSymlink = candidateLstat.isSymbolicLink();
            if (!isSymlink && isStrictlyContained(normInstallDirReal, candidateReal)) {
              docStat = await this.fs.stat(candidateReal);
            }
          } catch (err) {
            if (getErrCode(err) !== 'ENOENT') {
              throw err;
            }
            candidateReal = null;
            docStat = null;
          }

          if (candidateReal !== null) {
            if (isSymlink || !isStrictlyContained(normInstallDirReal, candidateReal)) {
              throw new AddonError(
                'PATH_CONTAINMENT_VIOLATION',
                `Local ${fileName} violates add-on directory containment`,
                { operation: 'addons.getDoc.local', addonId }
              );
            }

            if (docStat !== null) {
              if (!docStat.isFile()) {
                throw new AddonError(
                  'PATH_CONTAINMENT_VIOLATION',
                  `Local ${fileName} is not a regular file`,
                  { operation: 'addons.getDoc.local', addonId }
                );
              }
              if (docStat.size > this.maxDocBytes) {
                throw new AddonError(
                  'ARCHIVE_LIMIT_EXCEEDED',
                  `Local ${fileName} size (${docStat.size}) exceeds ${this.maxDocBytes} bytes`,
                  { operation: 'addons.getDoc.local', addonId, maxBytes: this.maxDocBytes }
                );
              }
              const content = await this.fs.readFile(candidateReal, 'utf8');
              return typeof content === 'string' ? content : content.toString('utf8');
            }
          }
        }
      }
    }

    const remoteUrl = manifest?.[remoteKey];
    if (!remoteUrl) {
      return null;
    }

    const controller = new AbortController();
    const parentSignal = this.signal;
    const onParentAbort = () => {
      controller.abort(parentSignal?.reason ?? createAbortError());
    };
    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      controller.abort(
        new DOMException(
          `Remote ${docType} fetch timed out after ${this.docFetchTimeoutMs}ms`,
          'TimeoutError'
        )
      );
    }, this.docFetchTimeoutMs);
    timer.unref?.();

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let onStreamAbort: (() => void) | undefined;
    let streamCompleted = false;

    try {
      controller.signal.throwIfAborted();

      const response = await safeFetch(remoteUrl, {
        fetchFn: this.fetchFn,
        ssrfValidator: this.ssrfValidator,
        timeoutMs: this.docFetchTimeoutMs,
        signal: controller.signal,
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        safeLog(
          this.logger,
          'warn',
          '[ADDONS][GET_DOC] Remote doc fetch failed with non-2xx status',
          () => ({
            addonId,
            docType,
            status: response.status,
          })
        );
        throw new AddonError(
          'REGISTRY_FETCH_FAILED',
          `Remote ${docType} fetch failed with HTTP ${response.status}`,
          { operation: 'addons.getDoc.remote', status: response.status }
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > this.maxDocBytes) {
          await response.body?.cancel().catch(() => {});
          safeLog(
            this.logger,
            'warn',
            '[ADDONS][GET_DOC] Remote doc Content-Length exceeds limit',
            () => ({
              addonId,
              docType,
              maxBytes: this.maxDocBytes,
              contentLength,
            })
          );
          throw new AddonError(
            'ARCHIVE_LIMIT_EXCEEDED',
            `Remote ${docType} Content-Length (${contentLength}) exceeds ${this.maxDocBytes} bytes`,
            { operation: 'addons.getDoc.remote', maxBytes: this.maxDocBytes }
          );
        }
      }

      if (!response.body) {
        return '';
      }

      reader = response.body.getReader();
      const activeReader = reader;
      onStreamAbort = () => {
        void activeReader.cancel(controller.signal.reason).catch(() => {});
      };
      if (controller.signal.aborted) {
        onStreamAbort();
      } else {
        controller.signal.addEventListener('abort', onStreamAbort, { once: true });
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      while (true) {
        controller.signal.throwIfAborted();
        const { done, value } = await this.readChunkWithAbort(activeReader, controller.signal);
        if (done) {
          streamCompleted = true;
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > this.maxDocBytes) {
            safeLog(
              this.logger,
              'warn',
              '[ADDONS][GET_DOC] Remote doc stream exceeded maximum byte cap',
              () => ({
                addonId,
                docType,
                maxBytes: this.maxDocBytes,
              })
            );
            throw new AddonError(
              'ARCHIVE_LIMIT_EXCEEDED',
              `Remote ${docType} response exceeded ${this.maxDocBytes} bytes`,
              { operation: 'addons.getDoc.remote', maxBytes: this.maxDocBytes }
            );
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }

      controller.signal.throwIfAborted();
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
      if (onStreamAbort) {
        controller.signal.removeEventListener('abort', onStreamAbort);
      }
      if (reader) {
        if (!streamCompleted) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore if lock was already released
        }
      }
    }
  }
}
