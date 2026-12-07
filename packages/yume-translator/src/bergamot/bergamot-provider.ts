import { TranslationError } from '../errors.js';
import type { ProviderBatchLimits, TranslationProvider } from '../types.js';
import {
  BERGAMOT_MODEL_MANIFEST,
  planBergamotRoute,
  type BergamotModelManifestEntry,
} from './model-manifest.js';
import type { BergamotModelManager } from './model-manager.js';
import type { BergamotWorkerHost } from './bergamot-worker-host.js';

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
const UKRAINIAN_CYRILLIC_RE = /[єіїґЄІЇҐ]/;
const OTHER_NON_RUSSIAN_CYRILLIC_RE = /[ўЎђјљњћџЂЈЉЊЋЏ]/;
// Strictly Vietnamese-exclusive letters and precomposed tone-marked vowels (avoids colliding with fr/pt â/ê/ô)
const VIETNAMESE_EXCLUSIVE_RE = /[ăđơưĂĐƠƯ\u1EA0-\u1EF9]/;

type LatinCandidateLang = 'de' | 'fr' | 'es' | 'pt' | 'vi';
const LATIN_CANDIDATES: readonly LatinCandidateLang[] = ['de', 'fr', 'es', 'pt', 'vi'];
const LATIN_WORD_RE = /[\p{L}]+/gu;

const ENGLISH_MARKERS: ReadonlySet<string> = new Set([
  'the', 'and', 'of', 'to', 'in', 'for', 'with', 'from', 'this', 'that', 'is', 'are',
  'health', 'mana', 'gold', 'level', 'sword', 'item', 'items', 'save', 'skill', 'skills',
  'player', 'money', 'coins', 'quest', 'weapon', 'armor', 'inventory', 'attack', 'defense',
]);

const LATIN_WORD_MARKERS: Readonly<Record<LatinCandidateLang, { strong: ReadonlySet<string>; shared: ReadonlySet<string> }>> = {
  de: {
    strong: new Set([
      'der', 'die', 'das', 'und', 'mit', 'für', 'von', 'auf', 'aus', 'ein', 'eine', 'nicht',
      'ist', 'sind', 'stufe', 'leben', 'geld', 'kraft', 'schwert', 'trank', 'speichern',
      'spielstand', 'gegenstand', 'ausrüstung', 'fähigkeiten', 'gesundheit', 'münzen', 'waffe',
    ]),
    shared: new Set(['in', 'zu', 'im', 'am']),
  },
  fr: {
    strong: new Set([
      'le', 'les', 'des', 'du', 'une', 'et', 'dans', 'pour', 'avec', 'sur', 'pas', 'est',
      'sont', 'niveau', 'épée', 'énergie', 'magie', 'objet', 'objets', 'sauvegarde', 'compétence',
      'équipement', 'pièces', 'santé', 'quête', 'arme', 'armure', 'inventaire', 'argent',
      'personnage', 'joueur', 'partie', 'bouclier',
    ]),
    shared: new Set(['la', 'un', 'de', 'vie', 'or']),
  },
  es: {
    strong: new Set([
      'el', 'los', 'las', 'del', 'una', 'unos', 'unas', 'con', 'sin', 'pero', 'más', 'son',
      'nivel', 'oro', 'poción', 'objeto', 'objetos', 'habilidad', 'guardar', 'partida',
      'dinero', 'monedas', 'salud', 'misión', 'arma', 'armadura', 'inventario', 'personaje',
    ]),
    shared: new Set(['la', 'un', 'de', 'por', 'para', 'está', 'vida', 'espada']),
  },
  pt: {
    strong: new Set([
      'os', 'das', 'dos', 'uma', 'uns', 'umas', 'com', 'sem', 'mais', 'não', 'são', 'você',
      'nível', 'ouro', 'poção', 'habilidade', 'salvar', 'dinheiro', 'moedas', 'equipamento',
      'personagem', 'saúde', 'missão', 'armadura', 'inventário', 'ataque', 'defesa', 'jogo',
      'itens', 'força', 'ganhou',
    ]),
    shared: new Set(['de', 'por', 'para', 'está', 'vida', 'espada', 'arma']),
  },
  vi: {
    strong: new Set([
      'không', 'tên', 'lên', 'vàng', 'máu', 'ngày', 'mê', 'sông', 'tô', 'khô', 'môn', 'bên', 'đồ',
    ]),
    shared: new Set(['cô', 'ô', 'ê']),
  },
};

function countMatches(sample: string, re: RegExp): number {
  const matches = sample.match(re);
  return matches ? matches.length : 0;
}

function detectLatinSourceLang(sample: string, installedSet: ReadonlySet<string>): string {
  const scores: Record<LatinCandidateLang, number> = { de: 0, fr: 0, es: 0, pt: 0, vi: 0 };

  // Distinctive diacritics and punctuation
  scores.de += countMatches(sample, /[äöüßÄÖÜ]/g) * 3;
  scores.es += countMatches(sample, /[ñÑ¿¡]/g) * 4;
  scores.pt += countMatches(sample, /[ãõÃÕ]/g) * 4;
  scores.fr += countMatches(sample, /[œæùîûŒÆÙÎÛ]/g) * 3;

  // Shared diacritics with lighter weight
  const cedilla = countMatches(sample, /[çÇ]/g);
  scores.fr += cedilla;
  scores.pt += cedilla;

  const circumflex = countMatches(sample, /[âêôÂÊÔ]/g);
  scores.fr += circumflex;
  scores.pt += circumflex;
  scores.vi += circumflex;

  const grave = countMatches(sample, /[àèÀÈ]/g);
  scores.fr += grave;

  const eAcute = countMatches(sample, /[éÉ]/g);
  scores.fr += eAcute;
  scores.es += eAcute;
  scores.pt += eAcute;

  const otherAcute = countMatches(sample, /[áíóúÁÍÓÚ]/g);
  scores.es += otherAcute;
  scores.pt += otherAcute;

  let enScore = 0;
  const words = sample.toLowerCase().match(LATIN_WORD_RE) ?? [];
  for (const word of words) {
    if (ENGLISH_MARKERS.has(word)) {
      enScore += 2;
    }
    for (const lang of LATIN_CANDIDATES) {
      const markers = LATIN_WORD_MARKERS[lang];
      if (markers.strong.has(word)) {
        scores[lang] += 2;
      } else if (markers.shared.has(word)) {
        scores[lang] += 1;
      }
    }
  }

  let bestLang: LatinCandidateLang | null = null;
  let bestScore = 0;
  for (const lang of LATIN_CANDIDATES) {
    const score = scores[lang];
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    } else if (score > 0 && score === bestScore && bestLang !== null) {
      const currInstalled = installedSet.has(`${lang}-en`);
      const bestInstalled = installedSet.has(`${bestLang}-en`);
      if (currInstalled && !bestInstalled) {
        bestLang = lang;
      }
    }
  }

  if (bestLang && bestScore >= 2 && bestScore > enScore) {
    return bestLang;
  }
  return 'en';
}

export function detectBergamotSourceLang(
  texts: readonly string[],
  _targetLang: string,
  installedPairIds: readonly string[]
): string {
  const sample = texts.join(' ').normalize('NFC');
  if (HIRAGANA_OR_KATAKANA_RE.test(sample)) {
    return 'ja';
  }
  if (HANGUL_RE.test(sample)) {
    return 'ko';
  }
  const installedSet = new Set(installedPairIds);
  if (CJK_IDEOGRAPH_RE.test(sample)) {
    if (installedSet.has('ja-en') && !installedSet.has('zh-en')) {
      return 'ja';
    }
    return 'zh';
  }
  if (VIETNAMESE_EXCLUSIVE_RE.test(sample)) {
    return 'vi';
  }
  if (CYRILLIC_RE.test(sample)) {
    if (UKRAINIAN_CYRILLIC_RE.test(sample)) {
      return 'uk';
    }
    if (OTHER_NON_RUSSIAN_CYRILLIC_RE.test(sample)) {
      return 'und';
    }
    return 'ru';
  }
  return detectLatinSourceLang(sample, installedSet);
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
