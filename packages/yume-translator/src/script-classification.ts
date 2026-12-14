export type ScriptBucket =
  | 'ja-kana'
  | 'ko'
  | 'cjk-han'
  | 'cyrillic'
  | 'arabic'
  | 'thai'
  | 'hebrew'
  | 'greek'
  | 'devanagari'
  | 'latin-other';

const JA_KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\uFF66-\uFF9F]/;
const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/;
const CJK_HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF]/;
const CYRILLIC_RE = /[\u0400-\u04FF]/;
const ARABIC_RE = /[\u0600-\u06FF]/;
const THAI_RE = /[\u0E00-\u0E7F]/;
const HEBREW_RE = /[\u0590-\u05FF]/;
const GREEK_RE = /[\u0370-\u03FF]/;
const DEVANAGARI_RE = /[\u0900-\u097F]/;

const NATIVE_TARGET_LANGS_BY_BUCKET: Readonly<Record<Exclude<ScriptBucket, 'latin-other'>, ReadonlySet<string>>> = {
  'ja-kana': new Set(['ja']),
  ko: new Set(['ko']),
  'cjk-han': new Set(['zh', 'ja', 'ko']),
  cyrillic: new Set(['ru', 'uk', 'bg', 'sr', 'be', 'mk', 'kk', 'ky', 'mn', 'tg', 'tt', 'uz']),
  arabic: new Set(['ar', 'fa', 'ur', 'ps', 'sd', 'ug', 'ku']),
  thai: new Set(['th']),
  hebrew: new Set(['he', 'iw', 'yi']),
  greek: new Set(['el']),
  devanagari: new Set(['hi', 'mr', 'ne', 'sa']),
};

/**
 * Classifies a text string into a coarse script bucket so translation chunks
 * do not mix incompatible scripts (e.g., English placeholders with CJK names),
 * which can mislead provider-level auto-detection.
 */
export function classifyScriptBucket(text: string): ScriptBucket {
  if (JA_KANA_RE.test(text)) return 'ja-kana';
  if (HANGUL_RE.test(text)) return 'ko';
  if (CJK_HAN_RE.test(text)) return 'cjk-han';
  if (CYRILLIC_RE.test(text)) return 'cyrillic';
  if (ARABIC_RE.test(text)) return 'arabic';
  if (THAI_RE.test(text)) return 'thai';
  if (HEBREW_RE.test(text)) return 'hebrew';
  if (GREEK_RE.test(text)) return 'greek';
  if (DEVANAGARI_RE.test(text)) return 'devanagari';
  return 'latin-other';
}

/**
 * Returns true when a translation result is identical to the source text (`source === translated`)
 * while containing a non-Latin script that is not native to `targetLang`.
 * Such responses indicate an untranslated no-op (e.g., misdetected source language)
 * and must not be persisted into translation caches.
 */
export function isSuspiciousIdentityTranslation(
  source: string,
  translated: string,
  targetLang: string
): boolean {
  if (source !== translated) {
    return false;
  }
  const bucket = classifyScriptBucket(source);
  if (bucket === 'latin-other') {
    return false;
  }
  const baseLang = targetLang.trim().toLowerCase().split(/[-_]/)[0] || '';
  const nativeTargets = NATIVE_TARGET_LANGS_BY_BUCKET[bucket];
  return !nativeTargets.has(baseLang);
}
