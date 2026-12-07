import { TranslationError } from '@yumeshelf/translator';
import type { ProviderBatchLimits, TranslationProvider } from '@yumeshelf/translator/types';
import { BERGAMOT_MODEL_MANIFEST, planBergamotRoute, type BergamotModelManifestEntry } from './model-manifest';
import type { BergamotModelManager } from './model-manager';
import type { BergamotWorkerHost } from './bergamot-worker-host';

export interface BergamotTranslationProviderOptions {
  readonly modelManager: Pick<BergamotModelManager, 'listModels' | 'getInstalledModelFiles'>;
  readonly workerHost: Pick<BergamotWorkerHost, 'ensureReady' | 'translate'>;
  readonly manifest?: readonly BergamotModelManifestEntry[];
  readonly detectSourceLang?: (
    texts: readonly string[],
    targetLang: string,
    installedPairIds: readonly string[]
  ) => string;
  readonly now?: () => number;
}

const HIRAGANA_OR_KATAKANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF]/;
const CJK_IDEOGRAPH_RE = /[\u4E00-\u9FFF]/;
const CYRILLIC_RE = /[\u0400-\u04FF]/;
const VIETNAMESE_DIACRITIC_RE = /[ăâđêôơưĂÂĐÊÔƠƯ]/;

export function detectBergamotSourceLang(
  texts: readonly string[],
  _targetLang: string,
  installedPairIds: readonly string[]
): string {
  const sample = texts.join(' ');
  if (HIRAGANA_OR_KATAKANA_RE.test(sample)) {
    return 'ja';
  }
  if (HANGUL_RE.test(sample)) {
    return 'ko';
  }
  if (CJK_IDEOGRAPH_RE.test(sample)) {
    const installedSet = new Set(installedPairIds);
    if (installedSet.has('ja-en') && !installedSet.has('zh-en')) {
      return 'ja';
    }
    return 'zh';
  }
  if (VIETNAMESE_DIACRITIC_RE.test(sample)) {
    return 'vi';
  }
  if (CYRILLIC_RE.test(sample)) {
    return 'ru';
  }
  return 'en';
}

export class BergamotTranslationProvider implements TranslationProvider {
  readonly id = 'bergamot' as const;
  readonly limits: ProviderBatchLimits = {
    maxItemsPerBatch: 32,
    maxCharsPerBatch: 4_000,
    maxItemLength: 1_000,
    maxConcurrency: 1,
    interChunkDelayMs: 0,
    maxRetries429: 0,
    maxRetriesTransient: 0,
  };

  readonly #modelManager: Pick<BergamotModelManager, 'listModels' | 'getInstalledModelFiles'>;
  readonly #workerHost: Pick<BergamotWorkerHost, 'ensureReady' | 'translate'>;
  readonly #manifest: readonly BergamotModelManifestEntry[];
  readonly #detectSourceLang: (
    texts: readonly string[],
    targetLang: string,
    installedPairIds: readonly string[]
  ) => string;
  readonly #now: () => number;

  constructor(options: BergamotTranslationProviderOptions) {
    this.#modelManager = options.modelManager;
    this.#workerHost = options.workerHost;
    this.#manifest = options.manifest ?? BERGAMOT_MODEL_MANIFEST;
    this.#detectSourceLang = options.detectSourceLang ?? detectBergamotSourceLang;
    this.#now = options.now ?? (() => performance.now());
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
    if (texts.length === 0) {
      return [];
    }
    if (options.signal.aborted) {
      throw new TranslationError('ABORTED', 'Translation aborted');
    }

    const models = await this.#modelManager.listModels();
    const installedPairIds = models
      .filter((item) => item.state.kind === 'installed')
      .map((item) => item.pairId);

    const sourceLang = this.#detectSourceLang(texts, options.targetLang, installedPairIds);
    const route = planBergamotRoute(
      sourceLang,
      options.targetLang,
      installedPairIds,
      this.#manifest
    );

    if (route.kind === 'noop') {
      return [...texts];
    }

    if (route.kind === 'missing') {
      throw new TranslationError(
        'MODEL_MISSING',
        `Missing required Bergamot offline model(s): ${route.missingPairs.join(', ')}`,
        { missingPairs: route.missingPairs }
      );
    }

    if (route.kind === 'unsupported') {
      throw new TranslationError(
        'MODEL_MISSING',
        `Unsupported Bergamot offline language pair: ${route.sourceLang} -> ${route.targetLang}`,
        { missingPairs: [] }
      );
    }

    if (route.kind === 'direct') {
      const [pairId] = route.pairs;
      const installed = await this.#modelManager.getInstalledModelFiles(pairId);
      if (!installed) {
        throw new TranslationError(
          'MODEL_MISSING',
          `Missing required Bergamot offline model: ${pairId}`,
          { missingPairs: [pairId] }
        );
      }

      const translated = await this.#workerHost.translate(pairId, installed.dir, texts, options.signal);
      if (translated.length !== texts.length) {
        throw new TranslationError(
          'INVALID_RESPONSE',
          `Bergamot worker returned ${translated.length} items for ${texts.length} inputs`
        );
      }
      return translated;
    }

    // Two-hop English pivot: src-en -> en-target
    const [hop1Pair, hop2Pair] = route.pairs;
    const [hop1Files, hop2Files] = await Promise.all([
      this.#modelManager.getInstalledModelFiles(hop1Pair),
      this.#modelManager.getInstalledModelFiles(hop2Pair),
    ]);
    const missingNow: string[] = [];
    if (!hop1Files) missingNow.push(hop1Pair);
    if (!hop2Files) missingNow.push(hop2Pair);
    if (missingNow.length > 0) {
      throw new TranslationError(
        'MODEL_MISSING',
        `Missing required Bergamot offline model(s): ${missingNow.join(', ')}`,
        { missingPairs: missingNow }
      );
    }

    const hop1Result = await this.#workerHost.translate(hop1Pair, hop1Files!.dir, texts, options.signal);
    if (hop1Result.length !== texts.length) {
      throw new TranslationError(
        'INVALID_RESPONSE',
        `Bergamot worker returned ${hop1Result.length} items on pivot hop 1 for ${texts.length} inputs`
      );
    }

    if (options.signal.aborted) {
      throw new TranslationError('ABORTED', 'Translation aborted between pivot hops');
    }

    const hop2Result = await this.#workerHost.translate(hop2Pair, hop2Files!.dir, hop1Result, options.signal);
    if (hop2Result.length !== texts.length) {
      throw new TranslationError(
        'INVALID_RESPONSE',
        `Bergamot worker returned ${hop2Result.length} items on pivot hop 2 for ${texts.length} inputs`
      );
    }

    return hop2Result;
  }

  async testConnection(options: {
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: true; latencyMs: number }> {
    if (options.signal.aborted) {
      throw new TranslationError('ABORTED', 'Connection test aborted');
    }

    const start = this.#now();
    const models = await this.#modelManager.listModels();
    const hasInstalledModel = models.some((item) => item.state.kind === 'installed');
    if (!hasInstalledModel) {
      throw new TranslationError(
        'MODEL_MISSING',
        'No Bergamot offline translation models are installed',
        { missingPairs: [] }
      );
    }

    await this.#workerHost.ensureReady(options.signal);
    const latencyMs = Math.max(0, Math.round(this.#now() - start));
    return { ok: true, latencyMs };
  }
}
