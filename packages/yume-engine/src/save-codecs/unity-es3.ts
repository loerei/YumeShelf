import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  isZlibBufferLimitError,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { isDangerousKey, isPlainObject, safeJsonParse, sanitizeDeep } from './sanitize.js';
import { safeLog } from './safe-log.js';
import { isNonEs3BinaryMagic } from './binary-magic.js';
import type { SaveCodecContext, SaveCodecOptions } from '../types.js';

export const ES3_WIRE_META = Symbol.for('yumeshelf.es3WireMeta');

export interface Es3WireMeta {
  encrypted: boolean;
  compressed: boolean;
  usedPassword?: string;
  toJSON: () => { encrypted: boolean; compressed: boolean; usedPassword?: string };
  [key: symbol]: () => { encrypted: boolean; compressed: boolean; usedPassword?: string };
}

interface InternalEs3WireMeta extends Es3WireMeta {
  rawKeysByObject?: WeakMap<object, Map<string, string>>;
  rootRawKeys?: Map<string, string>;
  hasRawKeys?: boolean;
}

const SNIFF_PREFIX_BYTES = 16_384;
const MAX_ES3_SERIALIZE_DEPTH = 64;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const maxLookback = Math.min(3, buf.length);
  for (let back = 1; back <= maxLookback; back += 1) {
    const idx = buf.length - back;
    const b = buf[idx];
    // ASCII byte: previous sequence ended cleanly
    if (b < 0x80) {
      return buf;
    }
    // UTF-8 lead byte (>= 0xC0)
    if (b >= 0xc0) {
      let expectedLen = 0;
      if ((b & 0xe0) === 0xc0) expectedLen = 2;
      else if ((b & 0xf0) === 0xe0) expectedLen = 3;
      else if ((b & 0xf8) === 0xf0) expectedLen = 4;
      if (expectedLen > 0 && back < expectedLen) {
        return buf.subarray(0, idx);
      }
      return buf;
    }
  }
  return buf;
}

function decodeBoundedSniffPrefix(raw: Buffer): string | null {
  const sliced = raw.length > SNIFF_PREFIX_BYTES ? trimIncompleteUtf8Tail(raw.subarray(0, SNIFF_PREFIX_BYTES)) : raw;
  let text: string;
  try {
    text = FATAL_UTF8_DECODER.decode(sliced);
  } catch {
    return null;
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return null;
    }
    if (code === 0x7f) {
      return null;
    }
  }
  return text;
}

function isPlainJsonPrefixText(text: string | null): text is string {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    return ch === '{' || ch === '[';
  }
  return false;
}

function isAsciiWhitespaceByte(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function isValidEs3HeaderBlock(block: Buffer): boolean {
  if (block.length < 2) return false;
  if (block[0] === 0x1f && block[1] === 0x8b) return true;
  if (block.length >= 3 && block[0] === 0xef && block[1] === 0xbb && block[2] === 0xbf) {
    return true;
  }
  for (let i = 0; i < block.length; i += 1) {
    const b = block[i];
    if (isAsciiWhitespaceByte(b)) continue;
    return b === 0x7b || b === 0x5b; // '{' or '['
  }
  return true; // All 16 bytes are ASCII whitespace
}

function scanBalancedBracket(src: string, start: number): number {
  const len = src.length;
  let depth = 0;
  let i = start;

  while (i < len) {
    const ch = src[i];
    if (ch === '"') {
      i += 1;
      while (i < len) {
        const sc = src[i];
        if (sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '{' || ch === '[') {
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === '}' || ch === ']') {
      depth -= 1;
      i += 1;
      if (depth === 0) {
        return i;
      }
      continue;
    }

    i += 1;
  }

  return -1;
}

interface NormalizedEs3Result {
  normalized: string;
  rawKeyBySentinel: Map<string, string> | null;
}

function scanAndNormalizeEs3Json(src: string, collectRawKeys: boolean): NormalizedEs3Result {
  const chunks: string[] = [];
  const stack: Array<'{' | '['> = [];
  let rawKeyBySentinel: Map<string, string> | null = null;
  let sentinelPrefix = '';
  let sentinelIdx = 0;
  let lastIdx = 0;
  let i = 0;
  let expectKey = false;
  const len = src.length;

  const recordReplacement = (start: number, end: number, replacement: string, nextI: number): void => {
    chunks.push(src.slice(lastIdx, start));
    chunks.push(replacement);
    lastIdx = end;
    expectKey = false;
    i = nextI;
  };

  const allocateSentinel = (rawKey: string): string => {
    if (!rawKeyBySentinel) {
      rawKeyBySentinel = new Map<string, string>();
      let nonce = crypto.randomBytes(8).toString('hex');
      sentinelPrefix = `__yume_es3_rk_${nonce}:`;
      while (src.includes(sentinelPrefix)) {
        nonce = crypto.randomBytes(8).toString('hex');
        sentinelPrefix = `__yume_es3_rk_${nonce}:`;
      }
    }
    const sentinel = `${sentinelPrefix}${sentinelIdx}`;
    sentinelIdx += 1;
    rawKeyBySentinel.set(sentinel, rawKey);
    return JSON.stringify(sentinel);
  };

  const skipWhitespace = (idx: number): number => {
    while (
      idx < len &&
      (src[idx] === ' ' || src[idx] === '\t' || src[idx] === '\n' || src[idx] === '\r')
    ) {
      idx += 1;
    }
    return idx;
  };

  while (i < len) {
    const ch = src[i];

    // Skip string literals verbatim
    if (ch === '"') {
      expectKey = false;
      i += 1;
      while (i < len) {
        const sc = src[i];
        if (sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    if (expectKey && (ch === '{' || ch === '[')) {
      const keyStart = i;
      const end = scanBalancedBracket(src, keyStart);
      if (end === -1) {
        expectKey = false;
        break;
      }
      const lookahead = skipWhitespace(end);
      if (lookahead < len && src[lookahead] === ':') {
        const rawKey = src.slice(keyStart, end);
        const replacement = collectRawKeys ? allocateSentinel(rawKey) : JSON.stringify(rawKey);
        recordReplacement(keyStart, end, replacement, lookahead + 1);
        continue;
      }
      expectKey = false;
      i = end;
      continue;
    }

    if (ch === '{') {
      stack.push('{');
      expectKey = true;
      i += 1;
      continue;
    }

    if (ch === '[') {
      stack.push('[');
      expectKey = false;
      i += 1;
      continue;
    }

    if (ch === '}') {
      if (stack.length > 0 && stack[stack.length - 1] === '{') {
        stack.pop();
      }
      expectKey = false;
      i += 1;
      continue;
    }

    if (ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === '[') {
        stack.pop();
      }
      expectKey = false;
      i += 1;
      continue;
    }

    if (ch === ',') {
      expectKey = stack.length > 0 && stack[stack.length - 1] === '{';
      i += 1;
      continue;
    }

    if (expectKey && (ch === 't' || ch === 'f' || ch === 'n')) {
      const keyword =
        ch === 't' && src.startsWith('true', i)
          ? 'true'
          : ch === 'f' && src.startsWith('false', i)
            ? 'false'
            : ch === 'n' && src.startsWith('null', i)
              ? 'null'
              : null;
      if (keyword !== null) {
        const keywordEnd = i + keyword.length;
        const lookahead = skipWhitespace(keywordEnd);
        if (lookahead < len && src[lookahead] === ':') {
          const replacement = collectRawKeys ? allocateSentinel(keyword) : `"${keyword}"`;
          recordReplacement(i, keywordEnd, replacement, lookahead + 1);
          continue;
        }
        expectKey = false;
        i = keywordEnd;
        continue;
      }
    }

    if (expectKey && (ch === '-' || (ch >= '0' && ch <= '9'))) {
      const numStart = i;
      if (ch === '-') {
        i += 1;
      }
      const digitStart = i;
      while (i < len && src[i] >= '0' && src[i] <= '9') {
        i += 1;
      }
      if (i > digitStart) {
        if (i < len && src[i] === '.' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9') {
          i += 1;
          while (i < len && src[i] >= '0' && src[i] <= '9') {
            i += 1;
          }
        }
        if (i < len && (src[i] === 'e' || src[i] === 'E')) {
          let expIdx = i + 1;
          if (expIdx < len && (src[expIdx] === '+' || src[expIdx] === '-')) {
            expIdx += 1;
          }
          const expDigitsStart = expIdx;
          while (expIdx < len && src[expIdx] >= '0' && src[expIdx] <= '9') {
            expIdx += 1;
          }
          if (expIdx > expDigitsStart) {
            i = expIdx;
          }
        }
        const numEnd = i;
        const lookahead = skipWhitespace(numEnd);
        if (lookahead < len && src[lookahead] === ':') {
          const rawKey = src.slice(numStart, numEnd);
          const replacement = collectRawKeys ? allocateSentinel(rawKey) : `"${rawKey}"`;
          recordReplacement(numStart, numEnd, replacement, lookahead + 1);
          continue;
        }
      }
      expectKey = false;
      continue;
    }

    expectKey = false;
    i += 1;
  }

  if (chunks.length === 0) {
    return { normalized: src, rawKeyBySentinel };
  }
  chunks.push(src.slice(lastIdx));
  return { normalized: chunks.join(''), rawKeyBySentinel };
}

/**
 * Converts ES3 unquoted dictionary keys (numeric, object, array, boolean, null)
 * into valid JSON string keys without altering string literals.
 * Returns `src` directly when zero unquoted keys are found.
 */
export function normalizeEs3Json(src: string): string {
  return scanAndNormalizeEs3Json(src, false).normalized;
}

function normalizeEs3JsonWithRawKeys(src: string): NormalizedEs3Result {
  return scanAndNormalizeEs3Json(src, true);
}

function exceedsBracketDepth(src: string, maxDepth: number): boolean {
  let depth = 0;
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === '"') {
      i += 1;
      while (i < len) {
        const sc = src[i];
        if (sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > maxDepth) {
        return true;
      }
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
    }
    i += 1;
  }
  return false;
}

function getContainerDepth(val: unknown, depth = 0): number {
  if (!Array.isArray(val) && !isPlainObject(val)) {
    return depth - 1;
  }
  if (depth > MAX_ES3_SERIALIZE_DEPTH) {
    return depth;
  }
  let max = depth;
  const children = Array.isArray(val) ? val : Object.values(val);
  for (let i = 0; i < children.length; i += 1) {
    const d = getContainerDepth(children[i], depth + 1);
    if (d > MAX_ES3_SERIALIZE_DEPTH) return d;
    if (d > max) max = d;
  }
  return max;
}

function computeCompactDtoKey(rawKey: string, depth = 0): string {
  if (depth > MAX_ES3_SERIALIZE_DEPTH) {
    throw new SaveCodecError('ES3 non-string key exceeded maximum nesting depth', 'PARSE_FAILED');
  }
  if (
    rawKey === 'true' ||
    rawKey === 'false' ||
    rawKey === 'null' ||
    /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawKey)
  ) {
    return rawKey;
  }
  const normalized = normalizeEs3Json(rawKey);
  if (exceedsBracketDepth(normalized, MAX_ES3_SERIALIZE_DEPTH + 1)) {
    throw new SaveCodecError('ES3 non-string key exceeded maximum nesting depth', 'PARSE_FAILED');
  }
  const parsed = safeJsonParse(normalized);
  if (getContainerDepth(parsed) > MAX_ES3_SERIALIZE_DEPTH) {
    throw new SaveCodecError('ES3 non-string key exceeded maximum nesting depth', 'PARSE_FAILED');
  }
  return JSON.stringify(parsed);
}

function restoreRawKeysInTree(
  root: Record<string, unknown>,
  rawKeyBySentinel: Map<string, string>
): { rawKeysByObject: WeakMap<object, Map<string, string>>; rootRawKeys: Map<string, string> | undefined } {
  const rawKeysByObject = new WeakMap<object, Map<string, string>>();
  let rootRawKeys: Map<string, string> | undefined;
  const visited = new WeakSet<object>();
  const workStack: Array<{ node: unknown; isRoot: boolean }> = [{ node: root, isRoot: true }];

  while (workStack.length > 0) {
    const current = workStack.pop()!;
    const node = current.node;
    if (!node || typeof node !== 'object') continue;
    if (visited.has(node)) continue;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        workStack.push({ node: node[i], isRoot: false });
      }
      continue;
    }

    if (!isPlainObject(node)) {
      continue;
    }

    const keys = Object.keys(node);
    let hasSentinel = false;
    for (const k of keys) {
      if (rawKeyBySentinel.has(k)) {
        hasSentinel = true;
        break;
      }
    }

    if (!hasSentinel) {
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        workStack.push({ node: node[keys[i]], isRoot: false });
      }
      continue;
    }

    const usedKeys = new Set<string>();
    for (const k of keys) {
      if (!rawKeyBySentinel.has(k)) {
        usedKeys.add(k);
      }
    }

    const objRawKeys = new Map<string, string>();
    const rebuiltEntries: Array<[string, unknown]> = [];

    for (const k of keys) {
      const val = node[k];
      workStack.push({ node: val, isRoot: false });

      const rawKey = rawKeyBySentinel.get(k);
      if (rawKey === undefined) {
        rebuiltEntries.push([k, val]);
        continue;
      }

      const compactKey = computeCompactDtoKey(rawKey);
      let dtoKey = compactKey;
      if (usedKeys.has(dtoKey) || isDangerousKey(dtoKey)) {
        let suffix = 1;
        while (
          usedKeys.has(`${compactKey} (es3#${suffix})`) ||
          isDangerousKey(`${compactKey} (es3#${suffix})`)
        ) {
          suffix += 1;
        }
        dtoKey = `${compactKey} (es3#${suffix})`;
      }
      usedKeys.add(dtoKey);
      objRawKeys.set(dtoKey, rawKey);
      rebuiltEntries.push([dtoKey, val]);
    }

    for (const k of keys) {
      delete node[k];
    }
    for (const [targetKey, val] of rebuiltEntries) {
      Object.defineProperty(node, targetKey, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    rawKeysByObject.set(node, objRawKeys);
    if (current.isRoot) {
      rootRawKeys = objRawKeys;
    }
  }

  return { rawKeysByObject, rootRawKeys };
}

function isOmittedJsonValue(val: unknown): boolean {
  const t = typeof val;
  return t === 'undefined' || t === 'function' || t === 'symbol';
}

function resolveToJson(val: unknown, key: string): unknown {
  if (val && typeof val === 'object' && typeof (val as { toJSON?: unknown }).toJSON === 'function') {
    return (val as { toJSON: (k: string) => unknown }).toJSON(key);
  }
  return val;
}

function serializeEs3Json(root: unknown, meta: InternalEs3WireMeta): string {
  const chunks: string[] = [];
  const activeStack = new WeakSet<object>();

  const serializeValue = (val: unknown, depth: number): void => {
    if (val === null) {
      chunks.push('null');
      return;
    }

    const t = typeof val;
    if (t === 'boolean') {
      chunks.push(val ? 'true' : 'false');
      return;
    }
    if (t === 'number') {
      if (!Number.isFinite(val as number)) {
        chunks.push('null');
      } else if (Object.is(val, -0)) {
        chunks.push('0');
      } else {
        chunks.push(String(val));
      }
      return;
    }
    if (t === 'string') {
      chunks.push(JSON.stringify(val));
      return;
    }
    if (t === 'bigint') {
      throw new SaveCodecError('Cannot serialize BigInt value in ES3 save', 'PARSE_FAILED');
    }
    if (t !== 'object') {
      chunks.push('null');
      return;
    }

    const obj = val as object;
    if (depth > MAX_ES3_SERIALIZE_DEPTH) {
      throw new SaveCodecError('ES3 save serialization exceeded maximum depth limit', 'PARSE_FAILED');
    }
    if (activeStack.has(obj)) {
      throw new SaveCodecError('Circular reference detected while serializing ES3 save', 'PARSE_FAILED');
    }

    activeStack.add(obj);
    try {
      if (Array.isArray(obj)) {
        chunks.push('[');
        for (let i = 0; i < obj.length; i += 1) {
          if (i > 0) chunks.push(',');
          const elem = resolveToJson(obj[i], String(i));
          if (isOmittedJsonValue(elem)) {
            chunks.push('null');
          } else {
            serializeValue(elem, depth + 1);
          }
        }
        chunks.push(']');
        return;
      }

      if (obj instanceof Set) {
        chunks.push('{}');
        return;
      }

      const rawKeys =
        depth === 0
          ? (meta.rawKeysByObject?.get(obj) ?? meta.rootRawKeys)
          : meta.rawKeysByObject?.get(obj);

      const rec = obj as Record<string, unknown>;
      chunks.push('{');
      let wroteAny = false;
      for (const key of Object.keys(rec)) {
        if (isDangerousKey(key)) {
          continue;
        }
        if (depth === 0 && (key === '_userMappings' || key === '$type')) {
          continue;
        }
        const propVal = resolveToJson(rec[key], key);
        if (isOmittedJsonValue(propVal)) {
          continue;
        }
        if (wroteAny) {
          chunks.push(',');
        }
        wroteAny = true;
        const rawKey = rawKeys?.get(key);
        chunks.push(rawKey !== undefined ? rawKey : JSON.stringify(key));
        chunks.push(':');
        serializeValue(propVal, depth + 1);
      }
      chunks.push('}');
    } finally {
      activeStack.delete(obj);
    }
  };

  const resolvedRoot = resolveToJson(root, '');
  if (isOmittedJsonValue(resolvedRoot)) {
    return 'undefined';
  }
  serializeValue(resolvedRoot, 0);
  return chunks.join('');
}

function hasEs3PlainJsonMarkers(prefixText: string): boolean {
  if (prefixText.includes('"__type"')) {
    return true;
  }
  return normalizeEs3Json(prefixText) !== prefixText;
}

function createEs3WireMeta(
  encrypted: boolean,
  compressed: boolean,
  usedPassword?: string,
  rawKeysByObject?: WeakMap<object, Map<string, string>>,
  rootRawKeys?: Map<string, string>,
  hasRawKeys?: boolean
): Es3WireMeta {
  const wireMeta: Es3WireMeta = {
    encrypted,
    compressed,
    toJSON() {
      return {
        encrypted: this.encrypted,
        compressed: this.compressed,
        ...(this.usedPassword !== undefined ? { usedPassword: '[REDACTED]' } : {}),
      };
    },
    [Symbol.for('nodejs.util.inspect.custom')]() {
      return this.toJSON();
    },
  };
  if (usedPassword !== undefined) {
    Object.defineProperty(wireMeta, 'usedPassword', {
      value: usedPassword,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  if (hasRawKeys) {
    Object.defineProperty(wireMeta, 'hasRawKeys', {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    if (rawKeysByObject) {
      Object.defineProperty(wireMeta, 'rawKeysByObject', {
        value: rawKeysByObject,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    if (rootRawKeys) {
      Object.defineProperty(wireMeta, 'rootRawKeys', {
        value: rootRawKeys,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
  }
  return wireMeta;
}

function parseEs3PlainBytes(
  plainBytes: Buffer,
  encrypted: boolean,
  compressed: boolean,
  usedPassword: string | undefined,
  maxDecompressedBytes: number | undefined
): Record<string, unknown> {
  if (maxDecompressedBytes !== undefined && plainBytes.length > maxDecompressedBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(plainBytes.length, maxDecompressedBytes, 'ES3 save'),
      'DECOMPRESSION_FAILED'
    );
  }
  let text = plainBytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const { normalized, rawKeyBySentinel } = normalizeEs3JsonWithRawKeys(text);
  const parsed = safeJsonParse(normalized);
  if (!isPlainObject(parsed)) {
    throw new SaveCodecError('Decoded ES3 save payload must be a JSON object', 'PARSE_FAILED');
  }
  let rawKeysByObject: WeakMap<object, Map<string, string>> | undefined;
  let rootRawKeys: Map<string, string> | undefined;
  const hasRawKeys = Boolean(rawKeyBySentinel && rawKeyBySentinel.size > 0);
  if (rawKeyBySentinel && rawKeyBySentinel.size > 0) {
    const restored = restoreRawKeysInTree(parsed, rawKeyBySentinel);
    rawKeysByObject = restored.rawKeysByObject;
    rootRawKeys = restored.rootRawKeys;
  }
  (parsed as Record<symbol, unknown>)[ES3_WIRE_META] = createEs3WireMeta(
    encrypted,
    compressed,
    usedPassword,
    rawKeysByObject,
    rootRawKeys,
    hasRawKeys
  );
  return parsed;
}

function isGzipMagic(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08;
}

function isAesCbcBlockAligned(buf: Buffer): boolean {
  return buf.length >= 32 && (buf.length - 16) % 16 === 0;
}

export class UnityEs3SaveCodec {
  static sniff(rawBuffer: Buffer | undefined, options?: SaveCodecOptions): boolean {
    if (!rawBuffer || rawBuffer.length === 0) return false;
    const normalizedEngine =
      typeof options?.engine === 'string' ? options.engine.trim().toLowerCase() : '';

    const prefixText = decodeBoundedSniffPrefix(rawBuffer);
    if (prefixText !== null) {
      return isPlainJsonPrefixText(prefixText) && hasEs3PlainJsonMarkers(prefixText);
    }

    if (isNonEs3BinaryMagic(rawBuffer)) {
      return false;
    }

    if (isGzipMagic(rawBuffer)) {
      return !normalizedEngine || normalizedEngine === 'unity';
    }

    if (normalizedEngine === 'unity' && isAesCbcBlockAligned(rawBuffer)) {
      return true;
    }

    return false;
  }

  static decode(rawData: Buffer, context?: SaveCodecContext): Record<string, unknown> {
    if (!rawData || rawData.length === 0) {
      throw new SaveCodecError('ES3 save buffer is empty', 'PARSE_FAILED');
    }

    const maxDecompressedBytes = resolveMaxDecompressedBytes(context?.options);
    if (maxDecompressedBytes !== undefined && rawData.length > maxDecompressedBytes) {
      throw new SaveCodecError(
        formatSaveTooLargeCodecMessage(rawData.length, maxDecompressedBytes, 'ES3 save'),
        'DECOMPRESSION_FAILED'
      );
    }

    const gunzipOpts =
      maxDecompressedBytes !== undefined ? { maxOutputLength: maxDecompressedBytes } : undefined;
    const password =
      context?.options?.password !== undefined ? context.options.password : context?.password;

    // 1. GZip transport (Mode 2)
    if (isGzipMagic(rawData)) {
      try {
        const plainBytes = zlib.gunzipSync(rawData, gunzipOpts);
        const decoded = parseEs3PlainBytes(plainBytes, false, true, undefined, maxDecompressedBytes);
        if (context?.options?.logger) {
          safeLog(context.options.logger, 'debug', 'Decoded GZip ES3 save', {
            compressed: true,
            encrypted: false,
          });
        }
        return decoded;
      } catch (err: unknown) {
        if (maxDecompressedBytes !== undefined && isZlibBufferLimitError(err)) {
          throw new SaveCodecError(
            formatSaveTooLargeCodecMessage(null, maxDecompressedBytes, 'Decompressed ES3 save'),
            'DECOMPRESSION_FAILED',
            { cause: err }
          );
        }
        const zlibCode =
          err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
        const canFallThroughToAes =
          isAesCbcBlockAligned(rawData) &&
          (zlibCode === 'Z_DATA_ERROR' || zlibCode === 'Z_BUF_ERROR');
        if (!canFallThroughToAes) {
          if (err instanceof SaveCodecError) throw err;
          throw new SaveCodecError('Failed to decompress GZip ES3 save', 'DECOMPRESSION_FAILED', {
            cause: err,
          });
        }
      }
    }

    // 2. Plain JSON UTF-8 prefix (Mode 1) - checked before AES-128-CBC so 16-byte-aligned JSON isn't misclassified
    const prefixText = decodeBoundedSniffPrefix(rawData);
    if (isPlainJsonPrefixText(prefixText)) {
      try {
        const decoded = parseEs3PlainBytes(rawData, false, false, undefined, maxDecompressedBytes);
        if (context?.options?.logger) {
          safeLog(context.options.logger, 'debug', 'Decoded plain JSON ES3 save', {
            compressed: false,
            encrypted: false,
          });
        }
        return decoded;
      } catch (err: unknown) {
        if (err instanceof SaveCodecError) throw err;
        throw new SaveCodecError('Failed to parse plain ES3 JSON save', 'PARSE_FAILED', {
          cause: err,
        });
      }
    }

    // 3. AES-128-CBC transport (Modes 3 & 4)
    if (isAesCbcBlockAligned(rawData)) {
      if (password === undefined) {
        throw new SaveCodecError('ES3 save is encrypted and requires a password', 'ES3_KEY_REQUIRED');
      }

      try {
        const iv = rawData.subarray(0, 16);
        const ciphertext = rawData.subarray(16);
        const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');

        if (ciphertext.length > 4096) {
          // O(1) Tail PKCS#7 padding pre-check (32 bytes)
          const penultBlock = rawData.subarray(rawData.length - 32, rawData.length - 16);
          const lastBlock = rawData.subarray(rawData.length - 16);
          const tailDecipher = crypto.createDecipheriv('aes-128-cbc', key, penultBlock);
          tailDecipher.update(lastBlock);
          tailDecipher.final();

          // O(1) Header magic pre-check (16 bytes)
          const headDecipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
          headDecipher.setAutoPadding(false);
          const headPlain = Buffer.concat([
            headDecipher.update(ciphertext.subarray(0, 16)),
            headDecipher.final(),
          ]);
          if (!isValidEs3HeaderBlock(headPlain)) {
            throw new SaveCodecError(
              'Invalid ES3 password or corrupted encrypted payload',
              'ES3_KEY_INVALID'
            );
          }
        }

        const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

        let compressed = false;
        let plainBytes = decrypted;
        if (isGzipMagic(decrypted)) {
          compressed = true;
          plainBytes = zlib.gunzipSync(decrypted, gunzipOpts);
        }

        const decoded = parseEs3PlainBytes(
          plainBytes,
          true,
          compressed,
          password,
          maxDecompressedBytes
        );
        if (context?.options?.logger) {
          safeLog(context.options.logger, 'debug', 'Decoded encrypted ES3 save', {
            compressed,
            encrypted: true,
          });
        }
        return decoded;
      } catch (err: unknown) {
        if (maxDecompressedBytes !== undefined && isZlibBufferLimitError(err)) {
          throw new SaveCodecError(
            formatSaveTooLargeCodecMessage(null, maxDecompressedBytes, 'Decompressed ES3 save'),
            'DECOMPRESSION_FAILED',
            { cause: err }
          );
        }
        if (err instanceof SaveCodecError && err.code === 'DECOMPRESSION_FAILED') {
          throw err;
        }
        throw new SaveCodecError(
          'Invalid ES3 password or corrupted encrypted payload',
          'ES3_KEY_INVALID',
          { cause: err }
        );
      }
    }

    // 4. Unrecognized format
    throw new SaveCodecError('Unrecognized or malformed ES3 save payload', 'PARSE_FAILED');
  }

  static encode(jsonData: any, context?: SaveCodecContext): Buffer {
    const meta = jsonData?.[ES3_WIRE_META] as InternalEs3WireMeta | undefined;
    const encrypted = Boolean(meta?.encrypted);
    const compressed = Boolean(meta?.compressed);

    let password: string | undefined;
    if (encrypted) {
      password =
        context?.options?.password !== undefined
          ? context.options.password
          : context?.password !== undefined
            ? context.password
            : meta?.usedPassword;
      if (password === undefined) {
        throw new SaveCodecError('ES3 save is encrypted and requires a password', 'ES3_KEY_REQUIRED');
      }
    }

    const hasRawKeys = Boolean(
      meta && (meta.hasRawKeys || (meta.rootRawKeys && meta.rootRawKeys.size > 0))
    );
    let jsonText: string;
    if (hasRawKeys && meta) {
      jsonText = serializeEs3Json(jsonData, meta);
    } else {
      const cleanData = sanitizeDeep(jsonData);
      if (cleanData && typeof cleanData === 'object') {
        delete cleanData._userMappings;
        delete cleanData.$type;
      }
      jsonText = JSON.stringify(cleanData);
    }

    let payload: Buffer = Buffer.from(jsonText, 'utf8');
    if (compressed) {
      payload = zlib.gzipSync(payload);
    }

    if (encrypted) {
      const iv = crypto.randomBytes(16);
      const key = crypto.pbkdf2Sync(Buffer.from(password!, 'utf8'), iv, 100, 16, 'sha1');
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([iv, cipher.update(payload), cipher.final()]);
    }

    return payload;
  }
}
