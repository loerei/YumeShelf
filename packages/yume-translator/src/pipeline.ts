import { TranslationError } from './errors.js';
import { cancellableSleep } from './retry.js';
import {
  classifyScriptBucket,
  isSuspiciousIdentityTranslation,
  type ScriptBucket,
} from './script-classification.js';
import type {
  ProviderBatchLimits,
  TranslateBatchOptions,
  TranslationCache,
  TranslationLogger,
  TranslationPipelineOptions,
  TranslationProvider,
} from './types.js';

export const DEFAULT_BATCH_TIMEOUT_MS = 600_000;

const BCP47_REGEX = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const NOOP_LOGGER: TranslationLogger = {
  warn() {},
  error() {},
};

function stripLoneSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < input.length) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += input[i] + input[i + 1];
          i += 1;
        }
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Skip lone low surrogate
    } else {
      out += input[i];
    }
  }
  return out;
}

function sanitizeInput(raw: string): string {
  const normalized = stripLoneSurrogates(raw).normalize('NFC');
  return normalized.replace(/[\r\n]+/g, ' ').trim();
}

function assignTranslatedEntry(
  target: Record<string, string>,
  sanitized: string,
  translated: string,
  rawVariantsBySanitized: Map<string, Set<string>>
): void {
  if (!DANGEROUS_KEYS.has(sanitized)) {
    target[sanitized] = translated;
  }
  const variants = rawVariantsBySanitized.get(sanitized);
  if (variants) {
    for (const raw of variants) {
      if (!DANGEROUS_KEYS.has(raw)) {
        target[raw] = translated;
      }
    }
  }
}

function partitionIntoChunks(items: readonly string[], limits: ProviderBatchLimits): string[][] {
  const buckets = new Map<ScriptBucket, string[]>();
  for (const item of items) {
    const bucket = classifyScriptBucket(item);
    let list = buckets.get(bucket);
    if (!list) {
      list = [];
      buckets.set(bucket, list);
    }
    list.push(item);
  }

  const chunks: string[][] = [];
  const maxEncodedBytes = limits.maxEncodedBytesPerBatch;

  for (const bucketItems of buckets.values()) {
    let current: string[] = [];
    let currentChars = 0;
    let currentEncodedBytes = 0;

    for (const item of bucketItems) {
      const itemChars = item.length;
      const itemEncodedBytes = maxEncodedBytes !== undefined ? encodeURIComponent(item).length : 0;
      const sepChars = current.length > 0 ? 1 : 0;
      const sepEncodedBytes = current.length > 0 ? 3 : 0; // encodeURIComponent('\n') === '%0A' (3 bytes)

      const exceedsItems = current.length >= limits.maxItemsPerBatch;
      const exceedsChars = current.length > 0 && currentChars + sepChars + itemChars > limits.maxCharsPerBatch;
      const exceedsBytes =
        maxEncodedBytes !== undefined &&
        current.length > 0 &&
        currentEncodedBytes + sepEncodedBytes + itemEncodedBytes > maxEncodedBytes;

      if (exceedsItems || exceedsChars || exceedsBytes) {
        chunks.push(current);
        current = [item];
        currentChars = itemChars;
        currentEncodedBytes = itemEncodedBytes;
      } else {
        current.push(item);
        currentChars += sepChars + itemChars;
        currentEncodedBytes += sepEncodedBytes + itemEncodedBytes;
      }
    }

    if (current.length > 0) {
      chunks.push(current);
    }
  }

  return chunks;
}

export class TranslationPipeline {
  private readonly provider: TranslationProvider;
  private readonly cache?: TranslationCache;
  private readonly logger: TranslationLogger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(options: TranslationPipelineOptions) {
    this.provider = options.provider;
    this.cache = options.cache;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.now = options.now ?? (() => performance.now());
    this.sleep = options.sleep ?? cancellableSleep;
  }

  private safeWarn(message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.logger.warn(message, context);
    } catch {
      // Defensive: host logger must never abort translation jobs
    }
  }

  private safeError(message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.logger.error(message, context);
    } catch {
      // Defensive: host logger must never abort translation jobs
    }
  }

  async translateBatch(
    texts: readonly string[],
    options: TranslateBatchOptions
  ): Promise<Record<string, string>> {
    if (typeof options.targetLang !== 'string' || !BCP47_REGEX.test(options.targetLang)) {
      throw new TranslationError(
        'INVALID_RESPONSE',
        `Invalid targetLang "${String(options.targetLang)}": expected BCP-47 language tag`
      );
    }

    if (options.signal?.aborted) {
      throw new TranslationError('ABORTED', 'Translation batch aborted');
    }

    const limits = this.provider.limits;
    const rawVariantsBySanitized = new Map<string, Set<string>>();
    const uniqueSanitized: string[] = [];

    for (const raw of texts) {
      if (typeof raw !== 'string') continue;
      if (DANGEROUS_KEYS.has(raw)) continue;
      const sanitized = sanitizeInput(raw);
      if (sanitized.length === 0) continue;
      if (DANGEROUS_KEYS.has(sanitized)) continue;
      if (sanitized.length > limits.maxItemLength) continue;
      if (
        limits.maxEncodedBytesPerBatch !== undefined &&
        encodeURIComponent(sanitized).length > limits.maxEncodedBytesPerBatch
      ) {
        continue;
      }

      let variants = rawVariantsBySanitized.get(sanitized);
      if (!variants) {
        variants = new Set<string>();
        rawVariantsBySanitized.set(sanitized, variants);
        uniqueSanitized.push(sanitized);
      }
      if (raw !== sanitized && !DANGEROUS_KEYS.has(raw)) {
        variants.add(raw);
      }
    }

    const total = uniqueSanitized.length;
    const results: Record<string, string> = {};

    if (total === 0) {
      options.onProgress?.({
        completed: 0,
        total: 0,
        status: 'complete',
      });
      return results;
    }

    let completed = 0;
    const misses: string[] = [];

    if (this.cache) {
      const cached = await this.cache.getMany(options.targetLang, uniqueSanitized);
      const cachedPartial: Record<string, string> = {};
      let hitCount = 0;

      for (const sanitized of uniqueSanitized) {
        const hit = cached.get(sanitized);
        if (hit !== undefined) {
          assignTranslatedEntry(results, sanitized, hit, rawVariantsBySanitized);
          assignTranslatedEntry(cachedPartial, sanitized, hit, rawVariantsBySanitized);
          hitCount += 1;
        } else {
          misses.push(sanitized);
        }
      }

      if (hitCount > 0) {
        completed = hitCount;
        options.onProgress?.({
          completed,
          total,
          status: completed === total ? 'complete' : 'translating',
          partialTranslations: cachedPartial,
        });
      }
    } else {
      misses.push(...uniqueSanitized);
    }

    if (misses.length === 0) {
      return results;
    }

    const deadlineMs =
      options.deadlineMs ?? this.now() + (options.timeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS);
    const chunks = partitionIntoChunks(misses, limits);
    const maxConcurrency = Math.max(1, limits.maxConcurrency);

    const poolAbort = new AbortController();
    const onParentAbort = () => poolAbort.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) {
        poolAbort.abort(options.signal.reason);
      } else {
        options.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    let nextChunkIndex = 0;
    let firstError: unknown = undefined;

    const translateChunkWithBisect = async (chunk: readonly string[]): Promise<string[]> => {
      if (poolAbort.signal.aborted) {
        throw new TranslationError('ABORTED', 'Translation batch aborted');
      }

      try {
        return await this.provider.translateChunk(chunk, {
          targetLang: options.targetLang,
          signal: poolAbort.signal,
          deadlineMs,
          onRateLimit: (retryAfterMs: number) => {
            if (!poolAbort.signal.aborted) {
              options.onProgress?.({
                completed,
                total,
                status: 'rate-limited',
                retryAfterMs,
              });
            }
          },
        });
      } catch (err) {
        if (err instanceof TranslationError && err.bisectCandidate) {
          if (chunk.length <= 1) {
            throw err;
          }
          this.safeWarn('Bisecting translation chunk after structural drift', {
            provider: this.provider.id,
            chunkSize: chunk.length,
          });
          const mid = Math.floor(chunk.length / 2);
          const left = await translateChunkWithBisect(chunk.slice(0, mid));
          if (poolAbort.signal.aborted) {
            throw new TranslationError('ABORTED', 'Translation batch aborted');
          }
          const right = await translateChunkWithBisect(chunk.slice(mid));
          return [...left, ...right];
        }
        throw err;
      }
    };

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (poolAbort.signal.aborted) break;

        const chunkIndex = nextChunkIndex;
        if (chunkIndex >= chunks.length) break;
        nextChunkIndex += 1;

        const chunk = chunks[chunkIndex];

        try {
          if (chunkIndex > 0 && limits.interChunkDelayMs > 0) {
            await this.sleep(limits.interChunkDelayMs, poolAbort.signal);
          }

          if (poolAbort.signal.aborted) break;

          const translated = await translateChunkWithBisect(chunk);

          if (poolAbort.signal.aborted) break;

          if (translated.length !== chunk.length) {
            throw new TranslationError(
              'INVALID_RESPONSE',
              `Provider returned ${translated.length} items for chunk of ${chunk.length}`
            );
          }

          const cacheEntries = new Map<string, string>();
          const partial: Record<string, string> = {};

          for (let i = 0; i < chunk.length; i += 1) {
            const sanitized = chunk[i];
            const value = translated[i];
            if (!isSuspiciousIdentityTranslation(sanitized, value, options.targetLang)) {
              cacheEntries.set(sanitized, value);
            }
            assignTranslatedEntry(results, sanitized, value, rawVariantsBySanitized);
            assignTranslatedEntry(partial, sanitized, value, rawVariantsBySanitized);
          }

          if (this.cache && cacheEntries.size > 0) {
            await this.cache.setMany(options.targetLang, cacheEntries);
          }

          if (poolAbort.signal.aborted) break;

          completed += chunk.length;
          options.onProgress?.({
            completed,
            total,
            status: completed === total ? 'complete' : 'translating',
            partialTranslations: partial,
          });
        } catch (err) {
          if (firstError === undefined) {
            firstError = err;
            if (!poolAbort.signal.aborted) {
              poolAbort.abort(err);
            }
          }
          if (!(err instanceof TranslationError && err.code === 'ABORTED')) {
            this.safeError('Translation chunk failed', {
              provider: this.provider.id,
              chunkIndex,
            });
          }
          break;
        }
      }
    };

    const workerCount = Math.min(maxConcurrency, chunks.length);
    const workers = Array.from({ length: workerCount }, () => runWorker());

    try {
      await Promise.allSettled(workers);
    } finally {
      if (options.signal) {
        options.signal.removeEventListener('abort', onParentAbort);
      }
    }

    if (firstError !== undefined) {
      throw firstError;
    }

    if (options.signal?.aborted) {
      throw new TranslationError('ABORTED', 'Translation batch aborted');
    }

    return results;
  }
}
