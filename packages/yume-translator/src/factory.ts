import { TranslationError } from './errors.js';
import { AzureTranslatorProvider } from './providers/azure.js';
import { DeepLProvider } from './providers/deepl.js';
import { GoogleGtxProvider } from './providers/google-gtx.js';
import { OpenAiCompatibleProvider } from './providers/openai-compatible.js';
import type { RetryDeps } from './retry.js';
import type {
  SaveEditorTranslationConfig,
  TranslationProvider,
  TranslationProviderSecrets,
} from './types.js';

export interface CreateTranslationProviderDeps {
  readonly fetchFn?: typeof fetch;
  readonly retryDeps?: RetryDeps;
  readonly perAttemptTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export function createTranslationProvider(
  config: SaveEditorTranslationConfig,
  secrets: TranslationProviderSecrets = {},
  deps: CreateTranslationProviderDeps = {}
): TranslationProvider {
  switch (config.provider) {
    case 'google-gtx':
      return new GoogleGtxProvider({
        fetchFn: deps.fetchFn,
        retryDeps: deps.retryDeps,
        perAttemptTimeoutMs: deps.perAttemptTimeoutMs,
        maxResponseBytes: deps.maxResponseBytes,
      });
    case 'azure':
      return new AzureTranslatorProvider({
        apiKey: secrets.azureApiKey ?? '',
        region: config.azure?.region,
        endpoint: config.azure?.endpoint,
        fetchFn: deps.fetchFn,
        retryDeps: deps.retryDeps,
        perAttemptTimeoutMs: deps.perAttemptTimeoutMs,
        maxResponseBytes: deps.maxResponseBytes,
      });
    case 'deepl':
      return new DeepLProvider({
        apiKey: secrets.deeplApiKey ?? '',
        tier: config.deepl?.tier,
        endpoint: config.deepl?.endpoint,
        fetchFn: deps.fetchFn,
        retryDeps: deps.retryDeps,
        perAttemptTimeoutMs: deps.perAttemptTimeoutMs,
        maxResponseBytes: deps.maxResponseBytes,
      });
    case 'openai':
      return new OpenAiCompatibleProvider({
        baseUrl: config.openai?.baseUrl ?? '',
        model: config.openai?.model ?? '',
        apiKey: secrets.openaiApiKey,
        fetchFn: deps.fetchFn,
        retryDeps: deps.retryDeps,
        perAttemptTimeoutMs: deps.perAttemptTimeoutMs,
        maxResponseBytes: deps.maxResponseBytes,
      });
    case 'bergamot':
      throw new TranslationError(
        'INVALID_ENDPOINT',
        'Bergamot offline translation requires an Electron-side provider instance'
      );
    default: {
      const exhaustive: never = config.provider;
      throw new TranslationError('INVALID_ENDPOINT', `Unsupported translation provider "${String(exhaustive)}"`);
    }
  }
}
