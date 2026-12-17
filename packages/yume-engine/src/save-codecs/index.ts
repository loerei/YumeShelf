import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  resolveMaxDecompressedBytes,
  type SaveCodecErrorCode,
} from './errors.js';
import { PureJsonSaveCodec } from './pure-json.js';
import { KeyedJsonSaveCodec } from './keyed-json.js';
import { RpgMakerMvSaveCodec } from './rpg-maker-mv.js';
import { RpgMakerMzSaveCodec } from './rpg-maker-mz.js';
import { WolfSavSaveCodec } from './wolf-sav.js';
import { RenpyPickleSaveCodec } from './renpy-pickle.js';
import { BakinSgsSaveCodec } from './bakin-sgs.js';
import { UnityBinaryFormatterSaveCodec } from './unity-binary-formatter.js';
import { TincDoubleAesJsonSaveCodec } from './tinc-double-aes-json.js';
import { FlashSolSaveCodec, FLASH_SOL_WIRE_META } from './flash-sol.js';
import { UnityEs3SaveCodec, ES3_WIRE_META } from './unity-es3.js';
import { UnityAesJsonSaveCodec, UNITY_AES_JSON_WIRE_META } from './unity-aes-json.js';
import { UnityUtageSaveCodec, UTAGE_WIRE_META } from './unity-utage.js';
import { isDotNetBinaryFormatterMagic, isNonEs3BinaryMagic } from './binary-magic.js';
import { normalizeSaveEngineFamily } from './engine-family.js';
import { sliceUtf8Safe } from './utf8-utils.js';
import { RpgMakerRgssSaveCodec, RGSS_WIRE_META } from './rpg-maker-rgss.js';
import { UnrealGvasSaveCodec, GVAS_WIRE_META } from './unreal-gvas.js';
import {
  isDangerousKey,
  sanitizeDeep,
  createSafeDict,
  safeJsonParse,
  isPlainObject,
  normalizeScalarValue,
  inferScalarTargetType,
} from './sanitize.js';
import type {
  CanonicalSaveStrategy,
  JsonSchemaDeltaEntry,
  JsonSchemaDialect,
  SaveCodecContext,
  SaveCodecOptions,
  SaveUpdatesPayload,
  SupportedSaveStrategy,
} from '../types.js';
import { extractSaveSchema, safeLog, resolveMetadataLabel } from './schema/index.js';
import {
  FungusTypedVariablesDialect,
  GenericJsonDialect,
  JSON_SCHEMA_DIALECTS,
  readSafeDialectId,
  resolveJsonSchemaDialect,
} from './schema/dialects/index.js';
import { applyGenericJsonDelta, extractGenericJsonSchema } from './schema/generic-json.js';
import { applyFlashSolDelta } from './schema/flash-sol.js';
import { applyUnityEs3Delta } from './schema/unity-es3.js';
import { applyRpgMakerRgssDelta } from './schema/rpg-maker-rgss.js';
import { applyUnrealGvasDelta } from './schema/unreal-gvas.js';
import { applyUnityUtageDelta } from './schema/unity-utage.js';

export * from './errors.js';
export * from './sanitize.js';
export * from './lz-string.js';
export * from './pure-json.js';
export * from './keyed-json.js';
export * from './rpg-maker-mv.js';
export * from './rpg-maker-mz.js';
export * from './wolf-sav.js';
export * from './renpy-pickle.js';
export * from './bakin-sgs.js';
export * from './unity-binary-formatter.js';
export * from './tinc-double-aes-json.js';
export * from './flash-sol.js';
export * from './unity-es3.js';
export * from './unity-aes-json.js';
export {
  parseUnityJsonWithNonFinite,
  stringifyUnityJsonWithNonFinite,
  type UnityNonFiniteJsonOptions,
} from './unity-json-nonfinite.js';
export * from './unity-string-extractor.js';
export * from './es3-key-extractor.js';
export { RpgMakerRgssSaveCodec, RGSS_WIRE_META, type RpgMakerRgssWireMeta } from './rpg-maker-rgss.js';
export {
  UnityUtageSaveCodec,
  UTAGE_WIRE_META,
  DEFAULT_UTAGE_CRYPT_KEY,
  compressUtageLzss,
  decompressUtageLzss,
  encryptUtageXor,
  decryptUtageXor,
  type UtageWireMeta,
} from './unity-utage.js';
export { encodeUtageParamKey, decodeUtageParamKey } from './schema/unity-utage.js';
export { UnrealGvasSaveCodec, GVAS_WIRE_META, type UnrealGvasWireMeta } from './unreal-gvas.js';
export {
  loadRubyMarshal,
  loadAllRubyMarshal,
  dumpRubyMarshal,
  dumpAllRubyMarshal,
  RubyObject,
  RubyStruct,
  RubyClass,
  RubyModule,
  RubyRegexp,
  RubyHash,
  RubyRange,
  RubyInteger,
  RubyFloat,
  RUBY_EXTENDS_SYMBOL,
  RUBY_HASH_DEFAULT_SYMBOL,
  type RubyMarshalOptions,
} from './ruby-marshal.js';
export {
  RgssArchiveReader,
  readArchiveEntry,
  readArchiveEntries,
  type RgssArchiveOptions,
} from './rgss-archive.js';
export {
  loadRpgMakerRgssMetadata,
  loadRpgMakerRgssMetadataWithSource,
  type RpgMakerRgssMetadataPaths,
  type RpgMakerRgssMetadataOptions,
  type RpgMakerRgssMetadataWithSource,
} from './rpg-maker-rgss-metadata.js';
export {
  extractSaveSchema,
  safeLog,
  resolveMetadataLabel,
  JSON_SCHEMA_DIALECTS,
  resolveJsonSchemaDialect,
  FungusTypedVariablesDialect,
  GenericJsonDialect,
  extractGenericJsonSchema,
  applyGenericJsonDelta,
};
export { normalizeSaveEngineFamily } from './engine-family.js';
export type {
  AddSaveFieldFn,
  SetSaveTabLabelFn,
  JsonDialectExtractContext,
  JsonSchemaDeltaEntry,
  JsonSchemaDialect,
  GenericJsonExtractOptions,
  GenericJsonDeltaOptions,
  SaveEngineFamily,
} from '../types.js';
export {
  toFungusFlowchartTabId,
  encodeFungusVariableKey,
  decodeFungusVariableKey,
} from './schema/dialects/fungus-typed-variables.js';
export type {
  FungusVariableSlot,
  FungusDecodedVariableKey,
} from './schema/dialects/fungus-typed-variables.js';

export const STRATEGY_CANONICAL_MAP: Record<string, CanonicalSaveStrategy | 'generic'> = Object.assign(
  Object.create(null),
  {
    'renpy': 'renpy-pickle',
    'renpy-pickle': 'renpy-pickle',
    'tinc': 'tinc-double-aes-json',
    'tinc-double-aes-json': 'tinc-double-aes-json',
    'chrono-ecstasy': 'tinc-double-aes-json',
    'wolf': 'wolf-sav',
    'wolf-sav': 'wolf-sav',
    'unity-mono': 'unity-binary-formatter',
    'unity-mono-bin': 'unity-binary-formatter',
    'binary-formatter': 'unity-binary-formatter',
    'modern-save-converter': 'unity-binary-formatter',
    'unity-binary-formatter': 'unity-binary-formatter',
    'bakin': 'bakin-sgs',
    'bakin-sgs': 'bakin-sgs',
    'sgs': 'bakin-sgs',
    'rpgmaker': 'rpg-maker-mz',
    'rpg-maker-mv': 'rpg-maker-mv',
    'rpg-maker-mz': 'rpg-maker-mz',
    'rpg-maker-mv-mz': 'rpg-maker-mv',
    'lz-string': 'rpg-maker-mv',
    'rpgsave': 'rpg-maker-mv',
    'rmmzsave': 'rpg-maker-mz',
    'rpg-maker-rgss': 'rpg-maker-rgss',
    'rgss': 'rpg-maker-rgss',
    'rpg-maker-xp': 'rpg-maker-rgss',
    'rpg-maker-vx': 'rpg-maker-rgss',
    'rpg-maker-vx-ace': 'rpg-maker-rgss',
    'rxdata': 'rpg-maker-rgss',
    'rvdata': 'rpg-maker-rgss',
    'rvdata2': 'rpg-maker-rgss',
    'marshal': 'rpg-maker-rgss',
    'json': 'pure-json',
    'pure-json': 'pure-json',
    'keyed-json': 'keyed-json',
    'simple-keyed': 'keyed-json',
    'simple-keyed-json': 'keyed-json',
    'flash-sol': 'flash-sol',
    'sol': 'flash-sol',
    'flash': 'flash-sol',
    'unity-es3': 'unity-es3',
    'es3': 'unity-es3',
    'unity-aes-json': 'unity-aes-json',
    'unity-aes': 'unity-aes-json',
    'unity-utage': 'unity-utage',
    'utage': 'unity-utage',
    'unreal-gvas': 'unreal-gvas',
    'gvas': 'unreal-gvas',
    'unreal-sav': 'unreal-gvas',
    'generic': 'generic',
  }
);

export function normalizeSaveStrategy(
  strategy?: SupportedSaveStrategy | (string & {}) | string | null
): CanonicalSaveStrategy | 'generic' {
  if (typeof strategy !== 'string' || !strategy.trim()) return 'generic';
  const clean = strategy.toLowerCase().trim();
  return Object.hasOwn(STRATEGY_CANONICAL_MAP, clean)
    ? (STRATEGY_CANONICAL_MAP[clean] as CanonicalSaveStrategy | 'generic')
    : 'generic';
}

export function detectSaveStrategy(
  fileName?: string,
  rawBuffer?: Buffer,
  jsonData?: any,
  options?: SaveCodecOptions
): CanonicalSaveStrategy | null {
  const validBuffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : undefined;

  // Tier 1: Unforgeable internal wire-meta symbols ONLY (cannot be forged by untrusted JSON)
  if (Boolean(jsonData?.[FLASH_SOL_WIRE_META])) return 'flash-sol';
  if (Boolean(jsonData?.[ES3_WIRE_META])) return 'unity-es3';
  if (Boolean(jsonData?.[UNITY_AES_JSON_WIRE_META])) return 'unity-aes-json';
  if (Boolean(jsonData?.[UTAGE_WIRE_META])) return 'unity-utage';
  if (Boolean(jsonData?.[RGSS_WIRE_META])) return 'rpg-maker-rgss';
  if (Boolean(jsonData?.[GVAS_WIRE_META])) return 'unreal-gvas';

  // Tier 2: Positive binary magic (when validBuffer is present) & dedicated single-engine extensions
  if (validBuffer) {
    if (UnrealGvasSaveCodec.sniff(validBuffer)) return 'unreal-gvas';
    if (FlashSolSaveCodec.sniff(validBuffer)) return 'flash-sol';
    if (isDotNetBinaryFormatterMagic(validBuffer)) return 'unity-binary-formatter';
  }

  let baseName = '';
  const hasFileName = typeof fileName === 'string' && fileName.trim() !== '';
  if (hasFileName) {
    const clean = fileName.trim().replace(/\\/g, '/');
    baseName = clean.substring(clean.lastIndexOf('/') + 1).toLowerCase();

    if (baseName.endsWith('.rpgsave')) {
      if (validBuffer && RpgMakerMzSaveCodec.sniff(validBuffer)) {
        return 'rpg-maker-mz';
      }
      return 'rpg-maker-mv';
    }
    if (baseName.endsWith('.rmmzsave')) return 'rpg-maker-mz';
    if (baseName.endsWith('.rxdata') || baseName.endsWith('.rvdata') || baseName.endsWith('.rvdata2')) {
      return 'rpg-maker-rgss';
    }
    if (baseName.endsWith('.sgs')) return 'bakin-sgs';
    if (baseName.endsWith('.sol')) return 'flash-sol';
    if (baseName.endsWith('.es3')) return 'unity-es3';
  }

  // Tier 3a: Own-property $type discriminators
  const ownType =
    jsonData && typeof jsonData === 'object' && Object.hasOwn(jsonData, '$type')
      ? (jsonData as Record<string, unknown>).$type
      : undefined;
  if (ownType === 'TincDoubleAesJsonSave') return 'tinc-double-aes-json';
  if (ownType === 'PureJsonSave') return 'pure-json';
  if (ownType === 'SimpleKeyedSave') return 'keyed-json';
  if (ownType === 'UnityUtageSave') return 'unity-utage';
  if (ownType === 'RpgWolfSavBinaryInspection') return 'wolf-sav';
  if (ownType === 'RenpySave') return 'renpy-pickle';

  // Tier 3b: Full-data replacement write fallback when validBuffer is absent and unityAesKey is cached
  if (Boolean(options?.unityAesKey) && !validBuffer) return 'unity-aes-json';

  // Tier 3c: Engine-aware content sniffing when validBuffer is present
  const engineFamily = normalizeSaveEngineFamily(options?.engine);
  const isUnityScope = engineFamily === 'unity' || Boolean(options?.unityAesKey);
  if (validBuffer) {
    if (isUnityScope) {
      if (TincDoubleAesJsonSaveCodec.sniff(validBuffer, options)) return 'tinc-double-aes-json';
      if (UnityUtageSaveCodec.sniff(validBuffer, { ...options, engine: 'unity' })) return 'unity-utage';
      if (
        validBuffer.length >= 3 &&
        validBuffer[0] === 0x1f &&
        validBuffer[1] === 0x8b &&
        validBuffer[2] === 0x08 &&
        UnityEs3SaveCodec.sniff(validBuffer, { ...options, engine: 'unity' })
      ) {
        return 'unity-es3';
      }
      if (Boolean(options?.unityAesKey) && UnityAesJsonSaveCodec.sniff(validBuffer, { ...options, engine: 'unity' })) {
        return 'unity-aes-json';
      }
      if (UnityEs3SaveCodec.sniff(validBuffer, { ...options, engine: 'unity' })) return 'unity-es3';
      if (isPlainTextWithoutControlChars(validBuffer) && startsWithJsonObjectBrace(validBuffer)) {
        return baseName.endsWith('.json') && baseName.includes('savedata') ? 'keyed-json' : 'pure-json';
      }
      if (!options?.unityAesKey && UnityAesJsonSaveCodec.sniff(validBuffer, { ...options, engine: 'unity' })) {
        return 'unity-aes-json';
      }
    } else if (
      !baseName.endsWith('.sav') &&
      !baseName.endsWith('.save') &&
      !baseName.endsWith('.bin')
    ) {
      if (TincDoubleAesJsonSaveCodec.sniff(validBuffer, options)) return 'tinc-double-aes-json';
      if (UnityUtageSaveCodec.sniff(validBuffer, options)) return 'unity-utage';
      if (UnityEs3SaveCodec.sniff(validBuffer, options)) return 'unity-es3';
      if (UnityAesJsonSaveCodec.sniff(validBuffer, options)) return 'unity-aes-json';
    }
  }

  // Tier 4: Shared extension fallbacks
  if (!hasFileName) {
    return null;
  }

  if (baseName.endsWith('.sav')) {
    return validBuffer && isUnityScope ? null : 'wolf-sav';
  }
  if (baseName.endsWith('.save')) {
    return validBuffer && isUnityScope ? null : 'renpy-pickle';
  }
  if (baseName.endsWith('.bin')) {
    return 'unity-binary-formatter';
  }
  if (baseName.endsWith('.json')) {
    if (baseName.includes('savedata')) return 'keyed-json';
    return 'pure-json';
  }

  return null;
}

export function isSupportedSaveFile(fileName: string): boolean {
  return detectSaveStrategy(fileName) !== null;
}

export function listSupportedSaveExtensions(): string[] {
  return ['.bin', '.es3', '.json', '.rmmzsave', '.rpgsave', '.rvdata', '.rvdata2', '.rxdata', '.sav', '.save', '.sgs', '.sol'];
}

export interface CandidateSaveFileOptions {
  engine?: string | null;
  byteLength?: number;
}

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function isPlainTextWithoutControlChars(buf: Buffer, isTruncated = false): boolean {
  const sample = sliceUtf8Safe(buf, 4096, isTruncated);
  if (sample.length === 0) return false;
  let text: string;
  try {
    text = FATAL_UTF8_DECODER.decode(sample);
  } catch {
    return false;
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f) return false;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
  }
  return true;
}

function startsWithJsonObjectBrace(buf: Buffer, isTruncated = false): boolean {
  const sample = sliceUtf8Safe(buf, 4096, isTruncated);
  let text = sample.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    return ch === '{';
  }
  return false;
}

export function isUnitySniffableSaveName(fileName: string): boolean {
  if (typeof fileName !== 'string') {
    return false;
  }
  const clean = fileName.trim().replace(/\\/g, '/');
  const baseName = clean.substring(clean.lastIndexOf('/') + 1);
  if (!baseName || baseName.startsWith('.')) {
    return false;
  }
  if (!baseName.includes('.')) {
    return true;
  }
  return baseName.toLowerCase().endsWith('.dat');
}

export function isCandidateSaveFile(
  fileName: string,
  headerBytes?: Buffer,
  options?: CandidateSaveFileOptions
): boolean {
  if (isSupportedSaveFile(fileName)) {
    return true;
  }

  if (normalizeSaveEngineFamily(options?.engine) !== 'unity') {
    return false;
  }

  if (!isUnitySniffableSaveName(fileName)) {
    return false;
  }

  if (!Buffer.isBuffer(headerBytes) || headerBytes.length === 0) {
    return false;
  }

  if (isNonEs3BinaryMagic(headerBytes)) {
    return false;
  }

  // Unity Utage binary save (XOR + LZSS + Save/Syst magic)
  if (UnityUtageSaveCodec.sniff(headerBytes, { engine: 'unity' })) {
    return true;
  }

  // GZip ES3 (1f 8b)
  if (headerBytes.length >= 2 && headerBytes[0] === 0x1f && headerBytes[1] === 0x8b) {
    return true;
  }

  const totalBytes =
    typeof options?.byteLength === 'number' && Number.isFinite(options.byteLength)
      ? options.byteLength
      : headerBytes.length;
  const isTruncated = totalBytes > headerBytes.length;

  // Plain text / JSON ES3 ({...}) or Base64 Unity AES-JSON ciphertext
  if (isPlainTextWithoutControlChars(headerBytes, isTruncated)) {
    if (startsWithJsonObjectBrace(headerBytes, isTruncated)) {
      return true;
    }
    if (!isTruncated && UnityAesJsonSaveCodec.sniff(headerBytes, { engine: 'unity' })) {
      return true;
    }
    if (isTruncated && totalBytes >= 44) {
      const b64Bytes =
        headerBytes.length >= 3 &&
        headerBytes[0] === 0xef &&
        headerBytes[1] === 0xbb &&
        headerBytes[2] === 0xbf
          ? headerBytes.subarray(3)
          : headerBytes;
      const sampleText = sliceUtf8Safe(b64Bytes, 4096, isTruncated)
        .toString('utf8')
        .replace(/[\r\n\t ]+/g, '');
      if (sampleText.length >= 44 && /^[A-Za-z0-9+/]+={0,2}$/.test(sampleText)) {
        return true;
      }
    }
    return false;
  }

  // Encrypted AES candidate blocks (>= 16 bytes, 16-byte aligned)
  return totalBytes >= 16 && totalBytes % 16 === 0;
}

function normalizeStrategy(
  strategy: string,
  context?: SaveCodecContext,
  rawBuffer?: Buffer,
  jsonData?: any
): string {
  const norm = (strategy || '').toLowerCase().trim();
  if (norm) return norm;

  const detected = detectSaveStrategy(
    context?.fileName,
    rawBuffer,
    jsonData,
    context?.options
  );
  if (detected) return detected;

  return 'unknown';
}

export async function decodeSaveFile(
  strategy: string,
  rawBuffer: Buffer,
  context?: SaveCodecContext
): Promise<any> {
  const norm = normalizeStrategy(strategy, context, rawBuffer, undefined);

  switch (norm) {
    case 'pure-json':
    case 'json':
      return PureJsonSaveCodec.decode(rawBuffer, context);

    case 'keyed-json':
    case 'simple-keyed':
    case 'simple-keyed-json':
      return KeyedJsonSaveCodec.decode(rawBuffer, context);

    case 'tinc-double-aes-json':
    case 'chrono-ecstasy':
    case 'tinc':
      return TincDoubleAesJsonSaveCodec.decode(rawBuffer, context);

    case 'rpg-maker-mv':
    case 'rpg-maker-mv-mz':
    case 'rpgsave':
    case 'lz-string':
      return RpgMakerMvSaveCodec.decode(rawBuffer, context);

    case 'rpg-maker-mz':
    case 'rmmzsave':
    case 'rpgmaker':
      return RpgMakerMzSaveCodec.decode(rawBuffer, context);

    case 'wolf-sav':
    case 'wolf':
      return WolfSavSaveCodec.decode(rawBuffer);

    case 'renpy':
    case 'renpy-pickle':
      return RenpyPickleSaveCodec.decode(rawBuffer, context);

    case 'bakin-sgs':
    case 'bakin':
    case 'sgs':
      return BakinSgsSaveCodec.decode(rawBuffer);

    case 'unity-binary-formatter':
    case 'unity-mono':
    case 'unity-mono-bin':
    case 'binary-formatter':
    case 'modern-save-converter':
      return UnityBinaryFormatterSaveCodec.decode(rawBuffer, context);

    case 'flash-sol':
    case 'sol':
    case 'flash':
      return FlashSolSaveCodec.decode(rawBuffer, context);

    case 'unity-es3':
    case 'es3':
      return UnityEs3SaveCodec.decode(rawBuffer, context);

    case 'unity-aes-json':
    case 'unity-aes':
      return UnityAesJsonSaveCodec.decode(rawBuffer, context);

    case 'unity-utage':
    case 'utage':
      return UnityUtageSaveCodec.decode(rawBuffer, context);

    case 'rpg-maker-rgss':
    case 'rgss':
    case 'rpg-maker-xp':
    case 'rpg-maker-vx':
    case 'rpg-maker-vx-ace':
    case 'rxdata':
    case 'rvdata':
    case 'rvdata2':
    case 'marshal':
      return RpgMakerRgssSaveCodec.decode(rawBuffer, context);

    case 'unreal-gvas':
    case 'gvas':
    case 'unreal-sav':
      return UnrealGvasSaveCodec.decode(rawBuffer, context);

    default:
      throw new SaveCodecError(
        `Unsupported save codec strategy: "${strategy}"`,
        'UNSUPPORTED_FORMAT'
      );
  }
}

export async function encodeSaveFile(
  strategy: string,
  jsonData: any,
  context?: SaveCodecContext
): Promise<Buffer> {
  const norm = normalizeStrategy(strategy, context, undefined, jsonData);

  switch (norm) {
    case 'pure-json':
    case 'json':
      return PureJsonSaveCodec.encode(jsonData, context);

    case 'keyed-json':
    case 'simple-keyed':
    case 'simple-keyed-json':
      return KeyedJsonSaveCodec.encode(jsonData, context);

    case 'tinc-double-aes-json':
    case 'chrono-ecstasy':
    case 'tinc':
      return TincDoubleAesJsonSaveCodec.encode(jsonData, context);

    case 'rpg-maker-mv':
    case 'rpg-maker-mv-mz':
    case 'rpgsave':
    case 'lz-string':
      return RpgMakerMvSaveCodec.encode(jsonData, context);

    case 'rpg-maker-mz':
    case 'rmmzsave':
    case 'rpgmaker':
      return RpgMakerMzSaveCodec.encode(jsonData, context);

    case 'wolf-sav':
    case 'wolf':
      return WolfSavSaveCodec.encode(jsonData);

    case 'renpy':
    case 'renpy-pickle':
      return RenpyPickleSaveCodec.encode(jsonData, context);

    case 'bakin-sgs':
    case 'bakin':
    case 'sgs':
      return BakinSgsSaveCodec.encode(jsonData);

    case 'unity-binary-formatter':
    case 'unity-mono':
    case 'unity-mono-bin':
    case 'binary-formatter':
    case 'modern-save-converter':
      return UnityBinaryFormatterSaveCodec.encode(jsonData, context);

    case 'flash-sol':
    case 'sol':
    case 'flash':
      return FlashSolSaveCodec.encode(jsonData, context);

    case 'unity-es3':
    case 'es3':
      return UnityEs3SaveCodec.encode(jsonData, context);

    case 'unity-aes-json':
    case 'unity-aes':
      return UnityAesJsonSaveCodec.encode(jsonData, context);

    case 'unity-utage':
    case 'utage':
      return UnityUtageSaveCodec.encode(jsonData, context);

    case 'rpg-maker-rgss':
    case 'rgss':
    case 'rpg-maker-xp':
    case 'rpg-maker-vx':
    case 'rpg-maker-vx-ace':
    case 'rxdata':
    case 'rvdata':
    case 'rvdata2':
    case 'marshal':
      return RpgMakerRgssSaveCodec.encode(jsonData, context);

    case 'unreal-gvas':
    case 'gvas':
    case 'unreal-sav':
      return UnrealGvasSaveCodec.encode(jsonData, context);

    default:
      throw new SaveCodecError(
        `Unsupported save codec strategy: "${strategy}"`,
        'UNSUPPORTED_FORMAT'
      );
  }
}

function extractRpgMakerRootForUpdate(save: Record<string, unknown>): Record<string, unknown> {
  if (isPlainObject(save.contents)) return save.contents;
  if (isPlainObject(save.data) && !('@a' in save.data)) return save.data;
  return save;
}

function unwrapRpgMakerContainerForUpdate(obj: unknown): unknown {
  if (!obj || typeof obj !== 'object') return obj;
  const rec = obj as Record<string, unknown>;
  if (rec._data !== undefined) return unwrapRpgMakerContainerForUpdate(rec._data);
  if (rec.data !== undefined) return unwrapRpgMakerContainerForUpdate(rec.data);
  if (rec['@a'] !== undefined) return rec['@a'];
  return obj;
}

function applyRpgMakerDelta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown
): void {
  const root = extractRpgMakerRootForUpdate(decoded);

  if (tabId === 'variables') {
    const container = unwrapRpgMakerContainerForUpdate(root.variables ?? root._variables);
    if (Array.isArray(container) && /^\d+$/.test(key)) {
      const idx = Number.parseInt(key, 10);
      const val = normalizeScalarValue(rawVal, inferScalarTargetType(container[idx], 'number'));
      container[idx] = val;
      return;
    }
    if (isPlainObject(container) && (/^\d+$/.test(key) || Object.hasOwn(container, key))) {
      const val = normalizeScalarValue(rawVal, inferScalarTargetType(container[key], 'number'));
      container[key] = val;
      return;
    }
    root[key] = normalizeScalarValue(rawVal, inferScalarTargetType(root[key], 'number'));
    return;
  }

  if (tabId === 'switches') {
    const container = unwrapRpgMakerContainerForUpdate(root.switches ?? root._switches);
    const val = normalizeScalarValue(rawVal, 'boolean');
    if (Array.isArray(container) && /^\d+$/.test(key)) {
      container[Number.parseInt(key, 10)] = val;
      return;
    }
    if (isPlainObject(container)) {
      container[key] = val;
    }
    return;
  }

  const party = isPlainObject(root.party)
    ? root.party
    : isPlainObject(root._party)
      ? root._party
      : null;

  if (tabId === 'party') {
    if (key === 'gold') {
      const val = normalizeScalarValue(rawVal, 'number');
      if (party && '_gold' in party) party._gold = val;
      else if (party && 'gold' in party) party.gold = val;
      else if ('_gold' in root) root._gold = val;
      else if ('gold' in root) root.gold = val;
      else if (party) party._gold = val;
      return;
    }
    if (key === 'steps') {
      const val = normalizeScalarValue(rawVal, 'number');
      if (party && '_steps' in party) party._steps = val;
      else if (party && 'steps' in party) party.steps = val;
      else if (party) party._steps = val;
      return;
    }
    if (party) {
      party[key] = normalizeScalarValue(rawVal, inferScalarTargetType(party[key], 'number'));
    }
    return;
  }

  if (tabId === 'items' || tabId === 'weapons' || tabId === 'armors') {
    if (party) {
      const propKey = `_${tabId}`;
      const existingContainer = party[propKey] ?? party[tabId];
      const inv = unwrapRpgMakerContainerForUpdate(existingContainer);
      const rawNum = normalizeScalarValue(rawVal, 'number') as number;
      const qty = Math.trunc(rawNum);
      if (qty <= 0) {
        if (isPlainObject(inv)) {
          delete inv[key];
        }
      } else if (isPlainObject(inv)) {
        inv[key] = qty;
      } else {
        const fresh: Record<string, unknown> = { [key]: qty };
        party[propKey] = fresh;
      }
    }
    return;
  }

  if (tabId === 'system') {
    const system = isPlainObject(root.system)
      ? root.system
      : isPlainObject(root._system)
        ? root._system
        : null;
    if (key === 'playtime') {
      const existing = system?._playtime ?? system?.playtime ?? root._playtime ?? root.playtime;
      const val = normalizeScalarValue(rawVal, inferScalarTargetType(existing, 'string'));
      if (system && '_playtime' in system) system._playtime = val;
      else if (system && 'playtime' in system) system.playtime = val;
      else if ('_playtime' in root) root._playtime = val;
      else if ('playtime' in root) root.playtime = val;
      return;
    }
    if (key === 'framesOnSave') {
      const val = normalizeScalarValue(rawVal, 'number');
      if (system && '_framesOnSave' in system) system._framesOnSave = val;
      else if (system) system.framesOnSave = val;
      return;
    }
    if (key === 'saveCount') {
      const val = normalizeScalarValue(rawVal, 'number');
      if (system && '_saveCount' in system) system._saveCount = val;
      else if (system) system.saveCount = val;
      return;
    }
  }
}

function applyRenpyDelta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown
): void {
  if (tabId === 'switches') {
    const val = normalizeScalarValue(rawVal, 'boolean');
    if (isPlainObject(decoded.switches)) {
      decoded.switches[key] = val;
    } else {
      decoded[key] = val;
    }
    return;
  }

  if (Object.hasOwn(decoded, key)) {
    decoded[key] = normalizeScalarValue(rawVal, inferScalarTargetType(decoded[key], 'number'));
    return;
  }

  if (key.startsWith('store.') && isPlainObject(decoded.store)) {
    const shortKey = key.slice(6);
    const targetKey = Object.hasOwn(decoded.store, key) ? key : shortKey;
    decoded.store[targetKey] = normalizeScalarValue(
      rawVal,
      inferScalarTargetType(decoded.store[targetKey], 'number')
    );
    return;
  }

  if (key.startsWith('persistent.') && isPlainObject(decoded.persistent)) {
    const shortKey = key.slice(11);
    const targetKey = Object.hasOwn(decoded.persistent, key) ? key : shortKey;
    decoded.persistent[targetKey] = normalizeScalarValue(
      rawVal,
      inferScalarTargetType(decoded.persistent[targetKey], 'boolean')
    );
    return;
  }

  if (isPlainObject(decoded.variables)) {
    decoded.variables[key] = normalizeScalarValue(
      rawVal,
      inferScalarTargetType(decoded.variables[key], 'number')
    );
    return;
  }

  decoded[key] = normalizeScalarValue(rawVal, 'number');
}

function isJsonDialectStrategy(strategy: CanonicalSaveStrategy | 'generic'): boolean {
  switch (strategy) {
    case 'unity-aes-json':
    case 'pure-json':
    case 'keyed-json':
    case 'unity-binary-formatter':
    case 'generic':
      return true;
    default:
      return false;
  }
}

function snapshotDialectArray(
  raw: readonly JsonSchemaDialect[]
): readonly JsonSchemaDialect[] {
  const len = raw.length;
  const copy = new Array<JsonSchemaDialect>(len);
  for (let i = 0; i < len; i += 1) {
    if (Object.hasOwn(raw, i)) {
      copy[i] = raw[i];
    }
  }
  return copy;
}

export async function applySaveUpdates(
  strategy: SupportedSaveStrategy | (string & {}),
  rawBuffer: Buffer,
  updates: SaveUpdatesPayload,
  options?: SaveCodecOptions
): Promise<Buffer> {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
    return rawBuffer;
  }

  const maxDecompressedBytes = resolveMaxDecompressedBytes(options);
  if (maxDecompressedBytes !== undefined && rawBuffer.length > maxDecompressedBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(rawBuffer.length, maxDecompressedBytes, 'Save buffer'),
      'DECOMPRESSION_FAILED'
    );
  }

  const canonical = normalizeSaveStrategy(strategy);
  const effectiveStrategy: CanonicalSaveStrategy | 'generic' =
    canonical !== 'generic'
      ? canonical
      : (() => {
          const detected = detectSaveStrategy(options?.fileName, rawBuffer, undefined, options);
          return detected ? normalizeSaveStrategy(detected) : 'generic';
        })();

  const { dialects: rawDialects, ...restOptions } = options ?? {};
  const snapshotDialects: readonly JsonSchemaDialect[] | undefined = Array.isArray(rawDialects)
    ? snapshotDialectArray(rawDialects)
    : undefined;
  if (rawDialects !== undefined && !Array.isArray(rawDialects) && options?.logger) {
    safeLog(
      options.logger,
      'warn',
      '[applySaveUpdates] Ignoring non-array options.dialects; falling back to default dialects',
      {
        rawType: rawDialects === null ? 'null' : typeof rawDialects,
      }
    );
  }

  const mergedOptions: SaveCodecOptions = {
    ...restOptions,
    ...(snapshotDialects !== undefined ? { dialects: snapshotDialects } : {}),
    originalBuffer: options?.originalBuffer ?? rawBuffer,
    maxBufferSizeBytes:
      options?.allowLargeSaves === true || options?.maxBufferSizeBytes === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : maxDecompressedBytes,
    exeDir: options?.exeDir ?? options?.paths?.exeDir,
    saveDir: options?.saveDir ?? options?.paths?.saveDir,
    dataDir: options?.dataDir ?? options?.paths?.dataDir,
    langDataDir: options?.langDataDir ?? options?.paths?.langDataDir,
    paths: options?.paths ?? {
      exeDir: options?.exeDir,
      saveDir: options?.saveDir,
      dataDir: options?.dataDir,
      langDataDir: options?.langDataDir,
    },
  };

  const context: SaveCodecContext = {
    fileName: options?.fileName,
    gameKey: options?.gameKey,
    options: mergedOptions,
    assemblyPath: options?.assemblyPath,
    converterPath: options?.converterPath,
  };

  const decoded = await decodeSaveFile(effectiveStrategy, rawBuffer, context);
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new SaveCodecError('Decoded save payload is not a plain object', 'PARSE_FAILED');
  }

  const jsonDialect = isJsonDialectStrategy(effectiveStrategy)
    ? resolveJsonSchemaDialect(decoded, snapshotDialects, options?.logger)
    : undefined;
  const rawApplyDeltas = jsonDialect?.applyDeltas;
  const useBatchApplyDeltas = typeof rawApplyDeltas === 'function';
  if (jsonDialect && rawApplyDeltas !== undefined && !useBatchApplyDeltas && options?.logger) {
    safeLog(
      options.logger,
      'warn',
      '[applySaveUpdates] Ignoring non-function dialect.applyDeltas; falling back to per-entry applyDelta',
      {
        dialectId: readSafeDialectId(jsonDialect),
        applyDeltasType: rawApplyDeltas === null ? 'null' : typeof rawApplyDeltas,
      }
    );
  }
  const jsonDeltaEntries: JsonSchemaDeltaEntry[] = [];

  for (const [qualifiedKey, rawVal] of Object.entries(updates)) {
    const colonIdx = qualifiedKey.indexOf(':');
    if (colonIdx === -1) {
      safeLog(options?.logger, 'warn', '[applySaveUpdates] Skipping malformed qualified key without delimiter', {
        qualifiedKey,
      });
      continue;
    }

    const tabId = qualifiedKey.slice(0, colonIdx);
    const key = qualifiedKey.slice(colonIdx + 1);

    if (
      !tabId ||
      !key ||
      isDangerousKey(tabId) ||
      isDangerousKey(key) ||
      key.split(/[.:/\\[\]]/).some((seg) => isDangerousKey(seg))
    ) {
      safeLog(options?.logger, 'warn', '[applySaveUpdates] Prototype pollution attempt or dangerous key rejected', {
        qualifiedKey,
      });
      continue;
    }

    switch (effectiveStrategy) {
      case 'wolf-sav': {
        if (tabId !== 'variables') {
          safeLog(options?.logger, 'warn', '[applySaveUpdates:wolf] Skipping non-variable tab for Wolf RPG save', {
            qualifiedKey,
          });
          continue;
        }

        const sysMatch = /^sys_(\d+)$/.exec(key);
        const numMatch = /^\d+$/.test(key);
        if (!sysMatch && !numMatch) {
          safeLog(options?.logger, 'warn', '[applySaveUpdates:wolf] Skipping non-variable key for Wolf RPG save', {
            qualifiedKey,
          });
          continue;
        }

        const numVal = typeof rawVal === 'number' ? rawVal : Number(rawVal);
        const finiteTrunc = Number.isFinite(numVal) ? Math.trunc(numVal) : 0;
        const clampedVal = Math.max(
          -2147483648,
          Math.min(2147483647, Object.is(finiteTrunc, -0) ? 0 : finiteTrunc)
        );

        const wolfData = decoded as Record<string, unknown>;
        if (!isPlainObject(wolfData.variables)) {
          wolfData.variables = {};
        }
        const wolfVars = wolfData.variables as Record<string, number>;

        if (sysMatch) {
          const sysIndex = Number.parseInt(sysMatch[1], 10);
          const maxSysVars =
            typeof wolfData._sysVarCount === 'number' && wolfData._sysVarCount > 0
              ? wolfData._sysVarCount
              : 5000;
          if (sysIndex >= maxSysVars) {
            safeLog(options?.logger, 'warn', '[applySaveUpdates:wolf] Out-of-bounds sys variable index', {
              sysIndex,
              max: maxSysVars,
              qualifiedKey,
            });
            continue;
          }
          wolfVars[key] = clampedVal;
        } else {
          const numericIndex = Number.parseInt(key, 10);
          const maxNumVars =
            typeof wolfData._numTables === 'number' && wolfData._numTables > 0
              ? wolfData._numTables * 100
              : typeof wolfData._sysVarCount === 'number' && wolfData._sysVarCount > 0
                ? wolfData._sysVarCount
                : 5000;
          if (numericIndex >= maxNumVars) {
            safeLog(options?.logger, 'warn', '[applySaveUpdates:wolf] Out-of-bounds numeric variable index', {
              numericIndex,
              max: maxNumVars,
              qualifiedKey,
            });
            continue;
          }
          wolfVars[key] = clampedVal;
        }
        break;
      }

      case 'rpg-maker-mv':
      case 'rpg-maker-mz': {
        applyRpgMakerDelta(decoded as Record<string, unknown>, tabId, key, rawVal);
        break;
      }

      case 'renpy-pickle': {
        applyRenpyDelta(decoded as Record<string, unknown>, tabId, key, rawVal);
        break;
      }

      case 'tinc-double-aes-json': {
        const tincData = decoded as Record<string, unknown>;
        if (tabId === 'switches' && isPlainObject(tincData.switches)) {
          tincData.switches[key] = normalizeScalarValue(rawVal, 'boolean');
        } else {
          tincData[key] = normalizeScalarValue(
            rawVal,
            inferScalarTargetType(tincData[key], 'number')
          );
        }
        break;
      }

      case 'flash-sol': {
        applyFlashSolDelta(
          decoded as Record<string, unknown>,
          tabId,
          key,
          rawVal,
          options?.logger
        );
        break;
      }

      case 'unity-es3': {
        applyUnityEs3Delta(
          decoded as Record<string, unknown>,
          tabId,
          key,
          rawVal,
          options?.logger
        );
        break;
      }

      case 'rpg-maker-rgss': {
        applyRpgMakerRgssDelta(
          decoded as Record<string, unknown>,
          tabId,
          key,
          rawVal,
          options?.logger
        );
        break;
      }

      case 'unreal-gvas': {
        applyUnrealGvasDelta(
          decoded as Record<string, unknown>,
          tabId,
          key,
          rawVal,
          options?.logger
        );
        break;
      }

      case 'unity-utage': {
        applyUnityUtageDelta(
          decoded as Record<string, unknown>,
          tabId,
          key,
          rawVal,
          options?.logger
        );
        break;
      }

      case 'unity-aes-json':
      case 'pure-json':
      case 'keyed-json':
      case 'unity-binary-formatter':
      case 'generic': {
        if (jsonDialect) {
          if (useBatchApplyDeltas) {
            jsonDeltaEntries.push({ tabId, key, rawVal });
          } else {
            jsonDialect.applyDelta(
              decoded as Record<string, unknown>,
              tabId,
              key,
              rawVal,
              options?.logger
            );
          }
        }
        break;
      }

      default:
        break;
    }
  }

  if (jsonDialect && useBatchApplyDeltas && jsonDeltaEntries.length > 0) {
    if (options?.logger) {
      safeLog(
        options.logger,
        'debug',
        '[applySaveUpdates] Dispatching JSON dialect delta batch',
        {
          strategy: effectiveStrategy,
          dialectId: readSafeDialectId(jsonDialect),
          entryCount: jsonDeltaEntries.length,
        }
      );
    }
    rawApplyDeltas.call(
      jsonDialect,
      decoded as Record<string, unknown>,
      jsonDeltaEntries,
      options?.logger
    );
  }

  return await encodeSaveFile(effectiveStrategy, decoded, context);
}
