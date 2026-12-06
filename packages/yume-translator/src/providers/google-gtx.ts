import { TranslationError } from '../errors.js';
import { fetchWithRetry, type RetryDeps } from '../retry.js';
import type { ProviderBatchLimits, TranslationProvider } from '../types.js';

const GTX_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';

const GOOGLE_GTX_LIMITS: ProviderBatchLimits = {
  maxItemsPerBatch: 15,
  maxCharsPerBatch: 2000,
  maxEncodedBytesPerBatch: 1500,
  maxItemLength: 300,
  maxConcurrency: 1,
  interChunkDelayMs: 600,
  maxRetries429: 2,
  maxRetriesTransient: 2,
};

export interface GoogleGtxProviderOptions {
  readonly fetchFn?: typeof fetch;
  readonly retryDeps?: RetryDeps;
  readonly perAttemptTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

function buildGtxUrl(targetLang: string, query: string): string {
  return `${GTX_ENDPOINT}?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(query)}`;
}

function parseGtxResponse(bodyText: string): string {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bodyText);
  } catch (err) {
    throw new TranslationError('INVALID_RESPONSE', 'Google GTX returned malformed JSON', {
      cause: err,
    });
  }

  if (!Array.isArray(rawJson) || !Array.isArray(rawJson[0])) {
    throw new TranslationError('INVALID_RESPONSE', 'Google GTX returned unexpected payload shape');
  }

  let joined = '';
  for (const segment of rawJson[0] as unknown[]) {
    if (Array.isArray(segment) && typeof segment[0] === 'string') {
      joined += segment[0];
    }
  }
  return joined;
}

export class GoogleGtxProvider implements TranslationProvider {
  readonly id = 'google-gtx' as const;
  readonly limits: ProviderBatchLimits = GOOGLE_GTX_LIMITS;

  private readonly fetchFn?: typeof fetch;
  private readonly retryDeps?: RetryDeps;
  private readonly perAttemptTimeoutMs?: number;
  private readonly maxResponseBytes?: number;

  constructor(options?: GoogleGtxProviderOptions) {
    this.fetchFn = options?.fetchFn;
    this.retryDeps = options?.retryDeps;
    this.perAttemptTimeoutMs = options?.perAttemptTimeoutMs;
    this.maxResponseBytes = options?.maxResponseBytes;
  }

  async translateChunk(
    texts: readonly string[],
    options: {
      targetLang: string;
      signal: AbortSignal;
      deadlineMs: number;
      onRateLimit?: (retryAfterMs: number) => void;
    }
  ): Promise<string[]> {
    if (texts.length === 0) return [];

    const query = texts.join('\n');
    const url = buildGtxUrl(options.targetLang, query);

    const { status, bodyText } = await fetchWithRetry({
      fetchFn: this.fetchFn,
      url,
      init: {
        method: 'GET',
        redirect: 'error',
      },
      signal: options.signal,
      deadlineMs: options.deadlineMs,
      maxRetries429: this.limits.maxRetries429,
      maxRetriesTransient: this.limits.maxRetriesTransient,
      perAttemptTimeoutMs: this.perAttemptTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      onRateLimit: options.onRateLimit,
      deps: this.retryDeps,
    });

    if (status < 200 || status >= 300) {
      throw new TranslationError('UPSTREAM_ERROR', `Google GTX returned HTTP ${status}`, {
        statusCode: status,
      });
    }

    const joinedText = parseGtxResponse(bodyText);

    if (texts.length === 1) {
      return [joinedText];
    }

    const translatedLines = joinedText.split(/\r?\n/);
    if (translatedLines.length !== texts.length) {
      throw new TranslationError(
        'INVALID_RESPONSE',
        `Google GTX line count mismatch: expected ${texts.length}, got ${translatedLines.length}`,
        { bisectCandidate: true }
      );
    }

    return translatedLines;
  }

  async testConnection(options: {
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; latencyMs: number }> {
    const now = this.retryDeps?.now ?? (() => performance.now());
    const timeoutMs = options.timeoutMs ?? 10_000;
    const start = now();
    const deadlineMs = start + timeoutMs;
    const url = buildGtxUrl('en', 'hello');

    const { status, bodyText } = await fetchWithRetry({
      fetchFn: this.fetchFn,
      url,
      init: {
        method: 'GET',
        redirect: 'error',
      },
      signal: options.signal,
      deadlineMs,
      maxRetries429: 0,
      maxRetriesTransient: 0,
      perAttemptTimeoutMs: timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      deps: this.retryDeps,
    });

    if (status < 200 || status >= 300) {
      throw new TranslationError('UPSTREAM_ERROR', `Google GTX connection probe returned HTTP ${status}`, {
        statusCode: status,
      });
    }

    parseGtxResponse(bodyText);

    return {
      ok: true,
      latencyMs: Math.max(0, Math.round(now() - start)),
    };
  }
}
