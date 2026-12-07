export type TranslationProviderId = 'google-gtx' | 'azure' | 'deepl' | 'openai' | 'bergamot';

export interface SaveEditorTranslationConfig {
  readonly provider: TranslationProviderId;
  readonly azure?: { readonly region: string; readonly endpoint?: string };
  readonly deepl?: { readonly tier?: 'auto' | 'free' | 'pro'; readonly endpoint?: string };
  readonly openai?: { readonly baseUrl: string; readonly model: string };
  readonly bergamot?: { readonly idleTimeoutMs?: number };
}

export interface TranslationProviderSecrets {
  readonly azureApiKey?: string;
  readonly deeplApiKey?: string;
  readonly openaiApiKey?: string;
}

export type TranslationErrorCode =
  | 'AUTH_FAILED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'INVALID_ENDPOINT'
  | 'INVALID_RESPONSE'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'UPSTREAM_ERROR'
  | 'ABORTED'
  | 'MODEL_MISSING'
  | 'WORKER_CRASHED';

export interface ProviderBatchLimits {
  readonly maxItemsPerBatch: number;
  readonly maxCharsPerBatch: number;
  readonly maxEncodedBytesPerBatch?: number;
  readonly maxItemLength: number;
  readonly maxConcurrency: number;
  readonly interChunkDelayMs: number;
  readonly maxRetries429: number;
  readonly maxRetriesTransient: number;
}

export interface TranslationCache {
  getMany(targetLang: string, keys: readonly string[]): Promise<Map<string, string>>;
  setMany(targetLang: string, entries: ReadonlyMap<string, string>): Promise<void>;
}

export interface TranslationProgressEvent {
  readonly completed: number;
  readonly total: number;
  readonly status: 'translating' | 'rate-limited' | 'complete';
  readonly partialTranslations?: Readonly<Record<string, string>>;
  readonly retryAfterMs?: number;
}

export interface TranslationLogger {
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface TranslationProvider {
  readonly id: TranslationProviderId;
  readonly limits: ProviderBatchLimits;
  translateChunk(
    texts: readonly string[],
    options: {
      targetLang: string;
      signal: AbortSignal;
      deadlineMs: number;
      onRateLimit?: (retryAfterMs: number) => void;
    }
  ): Promise<string[]>;
  testConnection(options: { signal: AbortSignal; timeoutMs?: number }): Promise<{ ok: true; latencyMs: number }>;
}

export interface TranslationPipelineOptions {
  readonly provider: TranslationProvider;
  readonly cache?: TranslationCache;
  readonly logger?: TranslationLogger;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface TranslateBatchOptions {
  readonly targetLang: string;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly timeoutMs?: number;
  readonly onProgress?: (event: TranslationProgressEvent) => void;
}
