import { TranslationError, redactErrorCause, redactSecrets } from '../errors.js';
import { fetchWithRetry, type RetryDeps } from '../retry.js';
import type { ProviderBatchLimits, TranslationProvider } from '../types.js';
import { validateEndpointUrl } from '../url-validation.js';

const DEEPL_FREE_BASE_URL = 'https://api-free.deepl.com';
const DEEPL_PRO_BASE_URL = 'https://api.deepl.com';

const DEEPL_LIMITS: ProviderBatchLimits = {
  maxItemsPerBatch: 50,
  maxCharsPerBatch: 100_000,
  maxItemLength: 500,
  maxConcurrency: 2,
  interChunkDelayMs: 100,
  maxRetries429: 3,
  maxRetriesTransient: 2,
};

export interface DeepLProviderOptions {
  readonly apiKey: string;
  readonly tier?: 'auto' | 'free' | 'pro';
  readonly endpoint?: string;
  readonly fetchFn?: typeof fetch;
  readonly retryDeps?: RetryDeps;
  readonly perAttemptTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

function mapTargetLangToDeepL(targetLang: string): string {
  const lower = targetLang.trim().toLowerCase();
  switch (lower) {
    case 'en':
      return 'EN-US';
    case 'pt':
      return 'PT-BR';
    case 'zh-cn':
    case 'zh-hans':
      return 'ZH-HANS';
    case 'zh-tw':
    case 'zh-hant':
      return 'ZH-HANT';
    case 'ja':
      return 'JA';
    case 'vi':
      return 'VI';
    default:
      return targetLang.trim().toUpperCase();
  }
}

export class DeepLProvider implements TranslationProvider {
  readonly id = 'deepl' as const;
  readonly limits: ProviderBatchLimits = DEEPL_LIMITS;

  readonly #apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn?: typeof fetch;
  private readonly retryDeps?: RetryDeps;
  private readonly perAttemptTimeoutMs?: number;
  private readonly maxResponseBytes?: number;

  constructor(options: DeepLProviderOptions) {
    const trimmedKey = options.apiKey.trim();
    if (!trimmedKey) {
      throw new TranslationError('AUTH_FAILED', 'DeepL API key is required');
    }
    this.#apiKey = trimmedKey;

    if (options.endpoint) {
      this.baseUrl = validateEndpointUrl(options.endpoint, { allowLoopbackHttp: false });
    } else {
      const tier = options.tier ?? 'auto';
      if (tier === 'free') {
        this.baseUrl = DEEPL_FREE_BASE_URL;
      } else if (tier === 'pro') {
        this.baseUrl = DEEPL_PRO_BASE_URL;
      } else {
        this.baseUrl = trimmedKey.endsWith(':fx') ? DEEPL_FREE_BASE_URL : DEEPL_PRO_BASE_URL;
      }
    }

    this.fetchFn = options.fetchFn;
    this.retryDeps = options.retryDeps;
    this.perAttemptTimeoutMs = options.perAttemptTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes;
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
    const secrets = [this.#apiKey];
    const url = `${this.baseUrl}/v2/translate`;

    const { status, bodyText } = await fetchWithRetry({
      fetchFn: this.fetchFn,
      url,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `DeepL-Auth-Key ${this.#apiKey}`,
        },
        body: JSON.stringify({
          text: [...texts],
          target_lang: mapTargetLangToDeepL(options.targetLang),
        }),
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
      secrets,
    });

    if (status < 200 || status >= 300) {
      if (status === 401 || status === 403) {
        throw new TranslationError('AUTH_FAILED', redactSecrets(`DeepL authentication failed (HTTP ${status})`, secrets), {
          statusCode: status,
          secrets,
        });
      }
      if (status === 456) {
        throw new TranslationError('QUOTA_EXCEEDED', redactSecrets('DeepL character quota exceeded (HTTP 456)', secrets), {
          statusCode: 456,
          secrets,
        });
      }
      throw new TranslationError('UPSTREAM_ERROR', redactSecrets(`DeepL returned HTTP ${status}`, secrets), {
        statusCode: status,
        secrets,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      throw new TranslationError('INVALID_RESPONSE', 'DeepL returned malformed JSON', {
        cause: redactErrorCause(err, secrets),
        secrets,
      });
    }

    const translations = (parsed as { translations?: unknown })?.translations;
    if (!Array.isArray(translations) || translations.length !== texts.length) {
      throw new TranslationError(
        'INVALID_RESPONSE',
        `DeepL response length mismatch: expected ${texts.length}`
      );
    }

    const out: string[] = [];
    for (const item of translations) {
      const text = (item as { text?: unknown })?.text;
      if (typeof text !== 'string') {
        throw new TranslationError('INVALID_RESPONSE', 'DeepL response item missing translation text');
      }
      out.push(text);
    }

    return out;
  }

  async testConnection(options: {
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; latencyMs: number }> {
    const now = this.retryDeps?.now ?? (() => performance.now());
    const timeoutMs = options.timeoutMs ?? 10_000;
    const start = now();
    const deadlineMs = start + timeoutMs;
    const secrets = [this.#apiKey];
    const url = `${this.baseUrl}/v2/usage`;

    const { status } = await fetchWithRetry({
      fetchFn: this.fetchFn,
      url,
      init: {
        method: 'GET',
        headers: {
          Authorization: `DeepL-Auth-Key ${this.#apiKey}`,
        },
        redirect: 'error',
      },
      signal: options.signal,
      deadlineMs,
      maxRetries429: 0,
      maxRetriesTransient: 0,
      perAttemptTimeoutMs: timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      deps: this.retryDeps,
      secrets,
    });

    if (status === 401 || status === 403) {
      throw new TranslationError('AUTH_FAILED', redactSecrets(`DeepL authentication failed (HTTP ${status})`, secrets), {
        statusCode: status,
        secrets,
      });
    }
    if (status === 456) {
      throw new TranslationError('QUOTA_EXCEEDED', 'DeepL character quota exceeded (HTTP 456)', {
        statusCode: 456,
        secrets,
      });
    }
    if (status < 200 || status >= 300) {
      throw new TranslationError('UPSTREAM_ERROR', redactSecrets(`DeepL usage probe returned HTTP ${status}`, secrets), {
        statusCode: status,
        secrets,
      });
    }

    return {
      ok: true,
      latencyMs: Math.max(0, Math.round(now() - start)),
    };
  }
}
