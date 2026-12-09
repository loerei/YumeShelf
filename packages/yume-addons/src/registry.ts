import { AddonError, isAddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { parseAddonManifest } from './manifest-parser.js';
import { DEFAULT_FETCH_TIMEOUT_MS, SSRFValidator, safeFetch } from './ssrf-validator.js';
import { NOOP_LOGGER, safeLog, type AddonLogger, type AddonManifest } from './types.js';

export const DEFAULT_ADDON_REGISTRY_URL =
  'https://raw.githubusercontent.com/yumeshelf/addon-registry/main/registry.json';
export const DEFAULT_MAX_REGISTRY_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface RegistryCacheEnvelope {
  readonly schemaVersion: 1;
  readonly lastSyncedAt: string;
  readonly addons: readonly AddonManifest[];
}

export interface RegistryClientOptions {
  readonly registryUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly ssrfValidator?: SSRFValidator;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly nowFn?: () => number;
  readonly logger?: AddonLogger;
}

export function resolveRegistryUrlFromEnv(
  env?: Readonly<Record<string, string | undefined>>
): string {
  const custom = env?.YUMESHELF_ADDON_REGISTRY_URL?.trim();
  return custom && custom.length > 0 ? custom : DEFAULT_ADDON_REGISTRY_URL;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

export class AddonRegistryClient {
  private readonly fs: IAddonFileSystem;
  private readonly registryUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly ssrfValidator: SSRFValidator;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly defaultSignal?: AbortSignal;
  private readonly nowFn: () => number;
  private readonly logger: AddonLogger;

  constructor(fs?: IAddonFileSystem, options?: RegistryClientOptions) {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`timeoutMs must be a finite positive number (got ${String(timeoutMs)})`);
    }
    const maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_MAX_REGISTRY_RESPONSE_BYTES;
    if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new RangeError(
        `maxResponseBytes must be a finite positive number (got ${String(maxResponseBytes)})`
      );
    }

    this.fs = fs ?? new NodeAddonFileSystem();
    this.registryUrl = options?.registryUrl ?? DEFAULT_ADDON_REGISTRY_URL;
    this.fetchFn = options?.fetchFn ?? globalThis.fetch;
    this.ssrfValidator = options?.ssrfValidator ?? new SSRFValidator();
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.defaultSignal = options?.signal;
    this.nowFn = options?.nowFn ?? Date.now;
    this.logger = options?.logger ?? NOOP_LOGGER;
  }

  async loadCache(cachePath: string): Promise<RegistryCacheEnvelope | null> {
    let rawText: string;
    try {
      const content = await this.fs.readFile(cachePath, 'utf8');
      rawText = typeof content === 'string' ? content : content.toString('utf8');
    } catch (err) {
      if (getErrCode(err) === 'ENOENT') {
        return null;
      }
      throw new AddonError(
        'REGISTRY_FETCH_FAILED',
        `Failed to read registry cache at "${cachePath}"`,
        { operation: 'registry.loadCache' },
        { cause: err }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      await this.quarantineCorruptCache(cachePath, err);
      return null;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      await this.quarantineCorruptCache(cachePath, new Error('Cache root is not an object'));
      return null;
    }

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.schemaVersion !== 'number' || !Number.isInteger(obj.schemaVersion)) {
      await this.quarantineCorruptCache(cachePath, new Error('Missing or non-integer schemaVersion'));
      return null;
    }

    if (obj.schemaVersion > 1) {
      throw new AddonError(
        'MANIFEST_VERSION_UNSUPPORTED',
        `Unsupported registry cache schemaVersion: ${obj.schemaVersion} (expected 1)`,
        { operation: 'registry.loadCache', schemaVersion: obj.schemaVersion }
      );
    }

    if (obj.schemaVersion !== 1 || !Array.isArray(obj.addons)) {
      await this.quarantineCorruptCache(cachePath, new Error('Invalid registry cache envelope'));
      return null;
    }

    try {
      const addons = obj.addons.map((item) => parseAddonManifest(item));
      const lastSyncedAt =
        typeof obj.lastSyncedAt === 'string' ? obj.lastSyncedAt : new Date(this.nowFn()).toISOString();
      return {
        schemaVersion: 1,
        lastSyncedAt,
        addons,
      };
    } catch (err) {
      await this.quarantineCorruptCache(cachePath, err);
      return null;
    }
  }

  private async quarantineCorruptCache(cachePath: string, reason: unknown): Promise<void> {
    const corruptPath = `${cachePath}.corrupt.${this.nowFn()}`;
    try {
      await this.fs.rename(cachePath, corruptPath);
    } catch (renameErr) {
      if (getErrCode(renameErr) !== 'ENOENT') {
        throw new AddonError(
          'REGISTRY_FETCH_FAILED',
          `Failed to quarantine corrupt registry cache "${cachePath}"`,
          { operation: 'registry.quarantineCache' },
          { cause: renameErr }
        );
      }
    }
    safeLog(this.logger, 'warn', 'Quarantined corrupt registry cache file', () => ({
      operation: 'registry.quarantineCache',
      corruptPath,
      error: reason instanceof Error ? reason.message : String(reason),
    }));
  }

  private async readBoundedText(response: Response, combinedSignal: AbortSignal): Promise<string> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => {});
        throw new AddonError(
          'REGISTRY_FETCH_FAILED',
          `Registry response Content-Length (${contentLength}) exceeds maxResponseBytes (${this.maxResponseBytes})`,
          { operation: 'registry.readBody' }
        );
      }
    }

    if (response.body === null) {
      return '';
    }

    const reader = response.body.getReader();
    const onAbort = () => {
      reader.cancel(combinedSignal.reason).catch(() => {});
    };
    if (combinedSignal.aborted) {
      onAbort();
    } else {
      combinedSignal.addEventListener('abort', onAbort, { once: true });
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        combinedSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > this.maxResponseBytes) {
            await reader.cancel().catch(() => {});
            throw new AddonError(
              'REGISTRY_FETCH_FAILED',
              `Registry response exceeded maxResponseBytes (${this.maxResponseBytes})`,
              { operation: 'registry.readBody' }
            );
          }
          chunks.push(value);
        }
      }
      combinedSignal.throwIfAborted();
      return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
    } catch (err) {
      if (isAddonError(err)) throw err;
      throw new AddonError(
        'REGISTRY_FETCH_FAILED',
        `Failed reading registry response body: ${err instanceof Error ? err.message : String(err)}`,
        { operation: 'registry.readBody' },
        { cause: err }
      );
    } finally {
      combinedSignal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
  }

  async fetchRegistry(
    cachePath?: string,
    overrides?: { readonly signal?: AbortSignal }
  ): Promise<RegistryCacheEnvelope> {
    const callerSignal = overrides?.signal ?? this.defaultSignal;
    const controller = new AbortController();

    const onCallerAbort = () => {
      controller.abort(callerSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (callerSignal?.aborted) {
      onCallerAbort();
    } else {
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Registry fetch timed out after ${this.timeoutMs}ms`, 'TimeoutError'));
    }, this.timeoutMs);
    timer.unref?.();

    let fetchErr: unknown;
    try {
      const response = await safeFetch(this.registryUrl, {
        fetchFn: this.fetchFn,
        ssrfValidator: this.ssrfValidator,
        timeoutMs: this.timeoutMs,
        signal: controller.signal,
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AddonError(
          'REGISTRY_FETCH_FAILED',
          `Registry fetch failed with HTTP ${response.status}`,
          { operation: 'registry.fetch', status: response.status }
        );
      }

      const bodyText = await this.readBoundedText(response, controller.signal);
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bodyText);
      } catch (err) {
        throw new AddonError(
          'REGISTRY_FETCH_FAILED',
          'Registry response is not valid JSON',
          { operation: 'registry.parseJson' },
          { cause: err }
        );
      }

      const rawAddons = Array.isArray(rawJson)
        ? rawJson
        : typeof rawJson === 'object' && rawJson !== null && Array.isArray((rawJson as Record<string, unknown>).addons)
          ? ((rawJson as Record<string, unknown>).addons as unknown[])
          : null;

      if (!rawAddons) {
        throw new AddonError('REGISTRY_FETCH_FAILED', 'Registry payload missing addons array', {
          operation: 'registry.parsePayload',
        });
      }

      const addons = rawAddons.map((entry) => parseAddonManifest(entry));
      const envelope: RegistryCacheEnvelope = {
        schemaVersion: 1,
        lastSyncedAt: new Date(this.nowFn()).toISOString(),
        addons,
      };

      if (cachePath) {
        await this.fs.writeFileAtomic(cachePath, JSON.stringify(envelope, null, 2));
      }

      return envelope;
    } catch (err) {
      fetchErr = err;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }

    // Never fall back to cache on SSRF_BLOCKED
    if (isAddonError(fetchErr) && fetchErr.code === 'SSRF_BLOCKED') {
      throw fetchErr;
    }

    if (cachePath) {
      const cached = await this.loadCache(cachePath);
      if (cached) {
        safeLog(this.logger, 'warn', 'Falling back to cached add-on registry after fetch failure', () => ({
          operation: 'registry.offlineFallback',
          error: fetchErr instanceof Error ? fetchErr.message : String(fetchErr),
        }));
        return cached;
      }
    }

    if (isAddonError(fetchErr)) {
      throw fetchErr;
    }
    throw new AddonError(
      'REGISTRY_FETCH_FAILED',
      `Failed to fetch add-on registry: ${fetchErr instanceof Error ? fetchErr.message : String(fetchErr)}`,
      { operation: 'registry.fetch' },
      { cause: fetchErr }
    );
  }
}
