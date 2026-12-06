import { TranslationError, redactErrorCause, redactSecrets } from '../errors.js';
import { fetchWithRetry, type RetryDeps } from '../retry.js';
import type { ProviderBatchLimits, TranslationProvider } from '../types.js';
import { validateEndpointUrl } from '../url-validation.js';

const DEFAULT_AZURE_ENDPOINT = 'https://api.cognitive.microsofttranslator.com';

const AZURE_LIMITS: ProviderBatchLimits = {
  maxItemsPerBatch: 100,
  maxCharsPerBatch: 45_000,
  maxItemLength: 500,
  maxConcurrency: 2,
  interChunkDelayMs: 100,
  maxRetries429: 3,
  maxRetriesTransient: 2,
};

export interface AzureProviderOptions {
  readonly apiKey: string;
  readonly region?: string;
  readonly endpoint?: string;
  readonly fetchFn?: typeof fetch;
  readonly retryDeps?: RetryDeps;
  readonly perAttemptTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

function isAzureQuotaError(status: number, bodyText: string): boolean {
  if (status === 403 || status === 429) {
    try {
      const parsed = JSON.parse(bodyText) as { error?: { code?: number; message?: string } };
      const code = parsed?.error?.code;
      if (code === 403001 || code === 429001 || code === 403000) {
        return true;
      }
      if (typeof parsed?.error?.message === 'string' && /quota|out of call volume/i.test(parsed.error.message)) {
        return true;
      }
    } catch {
      if (/quota|out of call volume/i.test(bodyText)) {
        return true;
      }
    }
  }
  return false;
}

export class AzureTranslatorProvider implements TranslationProvider {
  readonly id = 'azure' as const;
  readonly limits: ProviderBatchLimits = AZURE_LIMITS;

  readonly #apiKey: string;
  private readonly region?: string;
  private readonly endpoint: string;
  private readonly fetchFn?: typeof fetch;
  private readonly retryDeps?: RetryDeps;
  private readonly perAttemptTimeoutMs?: number;
  private readonly maxResponseBytes?: number;

  constructor(options: AzureProviderOptions) {
    const trimmedKey = options.apiKey.trim();
    if (!trimmedKey) {
      throw new TranslationError('AUTH_FAILED', 'Azure Translator API key is required');
    }
    this.#apiKey = trimmedKey;
    const trimmedRegion = options.region?.trim();
    this.region = trimmedRegion ? trimmedRegion : undefined;
    this.endpoint = options.endpoint
      ? validateEndpointUrl(options.endpoint, { allowLoopbackHttp: false })
      : DEFAULT_AZURE_ENDPOINT;
    this.fetchFn = options.fetchFn;
    this.retryDeps = options.retryDeps;
    this.perAttemptTimeoutMs = options.perAttemptTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Ocp-Apim-Subscription-Key': this.#apiKey,
    };
    if (this.region) {
      headers['Ocp-Apim-Subscription-Region'] = this.region;
    }
    return headers;
  }

  private async executeTranslate(
    texts: readonly string[],
    options: {
      targetLang: string;
      signal: AbortSignal;
      deadlineMs: number;
      maxRetries429: number;
      maxRetriesTransient: number;
      perAttemptTimeoutMs?: number;
      onRateLimit?: (retryAfterMs: number) => void;
    }
  ): Promise<string[]> {
    const secrets = [this.#apiKey];
    const url = `${this.endpoint}/translate?api-version=3.0&to=${encodeURIComponent(options.targetLang)}`;

    const { status, bodyText } = await fetchWithRetry({
      fetchFn: this.fetchFn,
      url,
      init: {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(texts.map((text) => ({ Text: text }))),
        redirect: 'error',
      },
      signal: options.signal,
      deadlineMs: options.deadlineMs,
      maxRetries429: options.maxRetries429,
      maxRetriesTransient: options.maxRetriesTransient,
      perAttemptTimeoutMs: options.perAttemptTimeoutMs ?? this.perAttemptTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      onRateLimit: options.onRateLimit,
      deps: this.retryDeps,
      secrets,
    });

    if (status < 200 || status >= 300) {
      if (isAzureQuotaError(status, bodyText)) {
        throw new TranslationError('QUOTA_EXCEEDED', redactSecrets(`Azure Translator quota exceeded (HTTP ${status})`, secrets), {
          statusCode: status,
          secrets,
        });
      }
      if (status === 401 || status === 403) {
        throw new TranslationError('AUTH_FAILED', redactSecrets(`Azure Translator authentication failed (HTTP ${status})`, secrets), {
          statusCode: status,
          secrets,
        });
      }
      throw new TranslationError('UPSTREAM_ERROR', redactSecrets(`Azure Translator returned HTTP ${status}`, secrets), {
        statusCode: status,
        secrets,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      throw new TranslationError('INVALID_RESPONSE', 'Azure Translator returned malformed JSON', {
        cause: redactErrorCause(err, secrets),
        secrets,
      });
    }

    if (!Array.isArray(parsed) || parsed.length !== texts.length) {
      throw new TranslationError(
        'INVALID_RESPONSE',
        `Azure Translator response length mismatch: expected ${texts.length}`
      );
    }

    const out: string[] = [];
    for (const item of parsed) {
      const translations = (item as { translations?: unknown })?.translations;
      const firstText = Array.isArray(translations)
        ? (translations[0] as { text?: unknown })?.text
        : undefined;
      if (typeof firstText !== 'string') {
        throw new TranslationError('INVALID_RESPONSE', 'Azure Translator response item missing translation text');
      }
      out.push(firstText);
    }

    return out;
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
    return this.executeTranslate(texts, {
      targetLang: options.targetLang,
      signal: options.signal,
      deadlineMs: options.deadlineMs,
      maxRetries429: this.limits.maxRetries429,
      maxRetriesTransient: this.limits.maxRetriesTransient,
      onRateLimit: options.onRateLimit,
    });
  }

  async testConnection(options: {
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; latencyMs: number }> {
    const now = this.retryDeps?.now ?? (() => performance.now());
    const timeoutMs = options.timeoutMs ?? 10_000;
    const start = now();
    const deadlineMs = start + timeoutMs;

    await this.executeTranslate(['OK'], {
      targetLang: 'en',
      signal: options.signal,
      deadlineMs,
      maxRetries429: 0,
      maxRetriesTransient: 0,
      perAttemptTimeoutMs: timeoutMs,
    });

    return {
      ok: true,
      latencyMs: Math.max(0, Math.round(now() - start)),
    };
  }
}
