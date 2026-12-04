/**
 * Hardened Ruby Marshal 4.8 Reader & Writer Core
 *
 * Derived from @hyrious/marshal — MIT License, Copyright (c) 2021 hyrious
 * Zero external runtime dependencies; hardened for untrusted save payloads.
 */

import type { EngineLogger } from '../types.js';
import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { safeLog } from './safe-log.js';
import { isDangerousKey, isPlainObject } from './sanitize.js';

export const RUBY_EXTENDS_SYMBOL: unique symbol = Symbol.for('yumeshelf.rubyMarshalExtends');
export const RUBY_HASH_DEFAULT_SYMBOL: unique symbol = Symbol.for('yumeshelf.rubyMarshalHashDefault');
const RPG_MAKER_RGSS_WIRE_META_SYMBOL = Symbol.for('yumeshelf.rpgMakerRgssWireMeta');

const MARSHAL_MAJOR = 0x04;
const MARSHAL_MINOR = 0x08;

const DEFAULT_MAX_DEPTH = 256;
const DEFAULT_MAX_STREAMS = 10_000;
const INITIAL_WRITER_CAPACITY = 256;

// Ruby Marshal 4.8 Type Tags
const T_NIL = 0x30; // '0'
const T_TRUE = 0x54; // 'T'
const T_FALSE = 0x46; // 'F'
const T_FIXNUM = 0x69; // 'i'
const T_EXTENDED = 0x65; // 'e'
const T_UCLASS = 0x43; // 'C'
const T_OBJECT = 0x6f; // 'o'
const T_DATA = 0x64; // 'd'
const T_USERDEF = 0x75; // 'u'
const T_USERMARSHAL = 0x55; // 'U'
const T_FLOAT = 0x66; // 'f'
const T_BIGNUM = 0x6c; // 'l'
const T_STRING = 0x22; // '"'
const T_REGEXP = 0x2f; // '/'
const T_ARRAY = 0x5b; // '['
const T_HASH = 0x7b; // '{'
const T_HASH_DEF = 0x7d; // '}'
const T_STRUCT = 0x53; // 'S'
const T_MODULE_OLD = 0x4d; // 'M'
const T_CLASS = 0x63; // 'c'
const T_MODULE = 0x6d; // 'm'
const T_SYMBOL = 0x3a; // ':'
const T_SYMLINK = 0x3b; // ';'
const T_IVAR = 0x49; // 'I'
const T_LINK = 0x40; // '@'

const B_POSITIVE = 0x2b; // '+'
const B_NEGATIVE = 0x2d; // '-'

const SYM_E = Symbol.for('E');
const SYM_ENCODING = Symbol.for('encoding');

const FIXNUM_MIN = -0x40000000;
const FIXNUM_MAX = 0x3fffffff;

export interface RubyMarshalOptions {
  logger?: EngineLogger;
  maxBufferSizeBytes?: number;
  allowLargeSaves?: boolean;
  maxDepth?: number;
  maxStreams?: number;
  shouldCancel?: () => boolean;
  string?: 'binary' | 'utf8';
  numeric?: 'bigint' | 'wrap';
  hash?: 'object' | 'map' | 'wrap';
  hashSymbolKeysToString?: boolean;
  regexp?: 'wrap';
  ivarToString?: string | false;
  hashStringKeysToSymbol?: boolean;
}

export class RubyObject {
  readonly className!: symbol;
  [key: string]: unknown;
  [key: symbol]: unknown;

  constructor(className: symbol) {
    Object.defineProperty(this, 'className', {
      value: className,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
}

export class RubyStruct {
  readonly className!: symbol;
  [key: string]: unknown;
  [key: symbol]: unknown;

  constructor(className: symbol) {
    Object.defineProperty(this, 'className', {
      value: className,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
}

export class RubyClass {
  readonly className: string;

  constructor(className: string) {
    this.className = className;
  }
}

export class RubyModule {
  readonly moduleName: string;

  constructor(moduleName: string) {
    this.moduleName = moduleName;
  }
}

export class RubyRegexp {
  readonly source: string;
  readonly flags: number;

  constructor(source: string, flags = 0) {
    this.source = source;
    this.flags = flags;
  }
}

export interface RubyHash {
  [RUBY_HASH_DEFAULT_SYMBOL]?: unknown;
  [RUBY_EXTENDS_SYMBOL]?: symbol[];
}

export class RubyHash extends Map<unknown, unknown> {}

export class RubyRange {
  readonly begin: unknown;
  readonly end: unknown;
  readonly excludeEnd: boolean;

  constructor(begin: unknown, end: unknown, excludeEnd = false) {
    this.begin = begin;
    this.end = end;
    this.excludeEnd = excludeEnd;
  }
}

export class RubyInteger {
  readonly value: number | bigint;

  constructor(value: number | bigint) {
    this.value = value;
  }
}

export class RubyFloat {
  readonly value: number;
  readonly raw?: string;
  readonly rawBytes?: Uint8Array;

  constructor(value: number, raw?: string, rawBytes?: Uint8Array) {
    this.value = value;
    this.raw = raw;
    this.rawBytes = rawBytes;
  }
}

// Module-scoped metadata WeakMaps so Object.keys() stays clean
const rawStringEncodingMeta = new WeakMap<Uint8Array, string | boolean>();
const userdefObjects = new WeakSet<object>();
const usermarshalObjects = new WeakSet<object>();
const dataObjects = new WeakSet<object>();
const uclassMap = new WeakMap<object, symbol>();

// Lazy singleton TextDecoders / TextEncoder
const utf8Encoder = new TextEncoder();
const textDecoderCache = new Map<string, TextDecoder>();
let utf8FatalDecoder: TextDecoder | undefined;
let shiftJisDecoder: TextDecoder | undefined;
let utf8LenientDecoder: TextDecoder | undefined;

function getUtf8FatalDecoder(): TextDecoder {
  if (!utf8FatalDecoder) {
    utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
  }
  return utf8FatalDecoder;
}

function getUtf8LenientDecoder(): TextDecoder {
  if (!utf8LenientDecoder) {
    utf8LenientDecoder = new TextDecoder('utf-8', { fatal: false });
  }
  return utf8LenientDecoder;
}

function getCachedTextDecoder(encodingLabel: string): TextDecoder {
  const key = encodingLabel.toLowerCase();
  let decoder = textDecoderCache.get(key);
  if (!decoder) {
    decoder = new TextDecoder(encodingLabel);
    textDecoderCache.set(key, decoder);
  }
  return decoder;
}

/**
 * Package-internal helper (not re-exported in save-codecs/index.ts).
 */
export function decodeRubyStringValue(val: unknown): string | undefined {
  if (typeof val === 'string') {
    return val;
  }
  if (val instanceof Uint8Array) {
    try {
      return getUtf8FatalDecoder().decode(val);
    } catch {
      try {
        if (!shiftJisDecoder) {
          shiftJisDecoder = new TextDecoder('shift_jis', { fatal: false });
        }
        return shiftJisDecoder.decode(val);
      } catch {
        return getUtf8LenientDecoder().decode(val);
      }
    }
  }
  return undefined;
}

function toDataView(data: unknown): DataView {
  if (data === null || data === undefined) {
    throw new SaveCodecError('Invalid Ruby Marshal input: null or undefined', 'PARSE_FAILED');
  }
  if (typeof data === 'string') {
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      bytes[i] = data.charCodeAt(i) & 0xff;
    }
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new DataView(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new SaveCodecError('Invalid Ruby Marshal input: expected Buffer, ArrayBuffer, TypedArray, or string', 'PARSE_FAILED');
}

interface ReaderState {
  view: DataView;
  u8: Uint8Array;
  pos: number;
  depth: number;
  maxDepth: number;
  symbols: symbol[];
  objects: unknown[];
  activeStack: Set<object>;
  options: RubyMarshalOptions;
}

function checkCancel(p: ReaderState): void {
  if (p.options.shouldCancel?.()) {
    throw new SaveCodecError('Ruby Marshal decoding cancelled', 'PARSE_FAILED');
  }
}

function readByte(p: ReaderState): number {
  if (p.pos >= p.view.byteLength) {
    throw new SaveCodecError('Unexpected end of Ruby Marshal stream', 'PARSE_FAILED');
  }
  const b = p.u8[p.pos];
  p.pos += 1;
  return b;
}

function readSignedByte(p: ReaderState): number {
  if (p.pos >= p.view.byteLength) {
    throw new SaveCodecError('Unexpected end of Ruby Marshal stream', 'PARSE_FAILED');
  }
  const b = p.view.getInt8(p.pos);
  p.pos += 1;
  return b;
}

function readFixnum(p: ReaderState): number {
  const c = readSignedByte(p);
  if (c === 0) return 0;
  if (c > 0) {
    if (c >= 5) return c - 5;
    if (c > p.view.byteLength - p.pos) {
      throw new SaveCodecError('Truncated Ruby Marshal fixnum', 'PARSE_FAILED');
    }
    let x = 0;
    for (let i = 0; i < c; i += 1) {
      x += readByte(p) * 2 ** (8 * i);
    }
    if (x > 0x7fffffff) {
      throw new SaveCodecError('Ruby Marshal fixnum overflow', 'PARSE_FAILED');
    }
    return x;
  }
  if (c <= -5) return c + 5;
  const len = -c;
  if (len > p.view.byteLength - p.pos) {
    throw new SaveCodecError('Truncated Ruby Marshal fixnum', 'PARSE_FAILED');
  }
  let x = -1;
  for (let i = 0; i < len; i += 1) {
    x &= ~(0xff << (8 * i));
    x |= readByte(p) << (8 * i);
  }
  return x;
}

function assertValidLength(p: ReaderState, n: number, context: string): void {
  if (n < 0 || !Number.isSafeInteger(n) || n > p.view.byteLength - p.pos) {
    throw new SaveCodecError(`Invalid Ruby Marshal ${context} length: ${n}`, 'PARSE_FAILED');
  }
}

function readBytes(p: ReaderState, context = 'byte'): Uint8Array {
  const n = readFixnum(p);
  assertValidLength(p, n, context);
  const slice = p.u8.slice(p.pos, p.pos + n);
  p.pos += n;
  return slice;
}

function assertValidSymbol(val: unknown, context: string): symbol {
  if (typeof val !== 'symbol' || Symbol.keyFor(val) === undefined) {
    throw new SaveCodecError(`Expected Ruby Marshal symbol for ${context}`, 'PARSE_FAILED');
  }
  return val;
}

function readSymbol(p: ReaderState, context = 'symbol'): symbol {
  const val = readAny(p);
  return assertValidSymbol(val, context);
}

function resolveIvarKey(k: unknown, ivarToString: string | false | undefined): string | symbol {
  if (typeof k !== 'symbol') {
    throw new SaveCodecError('Ruby Marshal ivar key must be a symbol', 'PARSE_FAILED');
  }
  const keyName = Symbol.keyFor(k);
  if (keyName === undefined) {
    throw new SaveCodecError('Ruby Marshal ivar symbol has no global key', 'PARSE_FAILED');
  }
  if (ivarToString === false) {
    return k;
  }
  const resolved =
    typeof ivarToString === 'string' && keyName.startsWith('@')
      ? ivarToString + keyName.slice(1)
      : keyName;
  if (isDangerousKey(resolved)) {
    throw new SaveCodecError(`Dangerous Ruby Marshal ivar key rejected: "${resolved}"`, 'PARSE_FAILED');
  }
  return resolved;
}

function ivarSet(
  target: Record<string | symbol, unknown>,
  k: unknown,
  v: unknown,
  ivarToString: string | false | undefined
): void {
  const resolvedKey = resolveIvarKey(k, ivarToString);
  if (typeof resolvedKey === 'string' && isDangerousKey(resolvedKey)) {
    throw new SaveCodecError(`Dangerous Ruby Marshal ivar key rejected: "${resolvedKey}"`, 'PARSE_FAILED');
  }
  target[resolvedKey] = v;
}

function hashSet(
  target: Record<string, unknown> | Map<unknown, unknown>,
  k: unknown,
  v: unknown,
  hashSymbolKeysToString: boolean | undefined
): void {
  let resolvedKey = k;
  if (hashSymbolKeysToString && typeof k === 'symbol') {
    const symName = Symbol.keyFor(k);
    if (symName === undefined) {
      throw new SaveCodecError('Ruby Marshal hash symbol key has no global key', 'PARSE_FAILED');
    }
    resolvedKey = symName;
  }
  if (typeof resolvedKey === 'string' && isDangerousKey(resolvedKey)) {
    throw new SaveCodecError(`Dangerous Ruby Marshal hash key rejected: "${resolvedKey}"`, 'PARSE_FAILED');
  }
  if (target instanceof Map) {
    target.set(resolvedKey, v);
  } else {
    if (typeof resolvedKey === 'symbol') {
      const symName = Symbol.keyFor(resolvedKey);
      if (symName !== undefined && isDangerousKey(symName)) {
        throw new SaveCodecError(`Dangerous Ruby Marshal hash symbol key rejected: "${symName}"`, 'PARSE_FAILED');
      }
      target[resolvedKey as unknown as string] = v;
    } else {
      const strKey = String(resolvedKey);
      if (isDangerousKey(strKey)) {
        throw new SaveCodecError(`Dangerous Ruby Marshal hash key rejected: "${strKey}"`, 'PARSE_FAILED');
      }
      target[strKey] = v;
    }
  }
}

function parseRubyFloat(raw: string): number {
  const cleaned = raw.replace(/\0.*$/, '').trim();
  if (cleaned === 'inf') return Infinity;
  if (cleaned === '-inf') return -Infinity;
  if (cleaned === 'nan') return NaN;
  if (cleaned === '-0' || cleaned === '-0.0') return -0;
  return Number.parseFloat(cleaned);
}

function readBignum(p: ReaderState): number | bigint | RubyInteger {
  const sign = readByte(p);
  if (sign !== B_POSITIVE && sign !== B_NEGATIVE) {
    throw new SaveCodecError(`Invalid Ruby Marshal bignum sign: 0x${sign.toString(16)}`, 'PARSE_FAILED');
  }
  const wordCount = readFixnum(p);
  if (wordCount < 0 || wordCount > Math.floor((p.view.byteLength - p.pos) / 2)) {
    throw new SaveCodecError('Invalid Ruby Marshal bignum length', 'PARSE_FAILED');
  }
  const byteCount = wordCount * 2;
  const bytes = p.u8.subarray(p.pos, p.pos + byteCount);
  p.pos += byteCount;

  let val = 0n;
  for (let i = byteCount - 1; i >= 0; i -= 1) {
    val = (val << 8n) | BigInt(bytes[i]);
  }
  if (sign === B_NEGATIVE) {
    val = -val;
  }

  let result: number | bigint | RubyInteger;
  if (p.options.numeric === 'wrap') {
    result = new RubyInteger(val);
  } else if (p.options.numeric === 'bigint') {
    result = val;
  } else if (val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER)) {
    result = Number(val);
  } else {
    result = val;
  }
  p.objects.push(result);
  return result;
}

function rubyFlagsToJsFlags(flags: number): string {
  let out = '';
  if ((flags & 1) !== 0) out += 'i';
  if ((flags & 4) !== 0) out += 'm';
  return out;
}

function readAny(p: ReaderState): unknown {
  if (p.depth >= p.maxDepth) {
    throw new SaveCodecError(`Ruby Marshal recursion depth exceeded maxDepth (${p.maxDepth})`, 'PARSE_FAILED');
  }
  p.depth += 1;
  try {
    const tag = readByte(p);
    switch (tag) {
      case T_NIL:
        return null;
      case T_TRUE:
        return true;
      case T_FALSE:
        return false;
      case T_FIXNUM: {
        const n = readFixnum(p);
        if (p.options.numeric === 'wrap') {
          return new RubyInteger(n);
        }
        return n;
      }
      case T_SYMBOL: {
        const bytes = readBytes(p, 'symbol');
        const sym = Symbol.for(getUtf8LenientDecoder().decode(bytes));
        p.symbols.push(sym);
        return sym;
      }
      case T_SYMLINK: {
        const idx = readFixnum(p);
        if (idx < 0 || idx >= p.symbols.length) {
          throw new SaveCodecError(`Out-of-bounds Ruby Marshal symlink index: ${idx}`, 'PARSE_FAILED');
        }
        return p.symbols[idx];
      }
      case T_LINK: {
        const idx = readFixnum(p);
        if (idx < 0 || idx >= p.objects.length) {
          throw new SaveCodecError(`Out-of-bounds Ruby Marshal link index: ${idx}`, 'PARSE_FAILED');
        }
        const target = p.objects[idx];
        if (typeof target === 'object' && target !== null && p.activeStack.has(target)) {
          throw new SaveCodecError('Cyclic Ruby Marshal T_LINK reference detected', 'PARSE_FAILED');
        }
        return target;
      }
      case T_FLOAT: {
        const bytes = readBytes(p, 'float');
        const raw = getUtf8LenientDecoder().decode(bytes);
        const num = parseRubyFloat(raw);
        const result = p.options.numeric === 'wrap' ? new RubyFloat(num, raw, bytes) : num;
        p.objects.push(result);
        return result;
      }
      case T_BIGNUM:
        return readBignum(p);
      case T_STRING: {
        const bytes = readBytes(p, 'string');
        const result = p.options.string === 'utf8' ? getUtf8LenientDecoder().decode(bytes) : bytes;
        p.objects.push(result);
        return result;
      }
      case T_REGEXP: {
        const bytes = readBytes(p, 'regexp');
        const flags = readByte(p);
        const source = getUtf8LenientDecoder().decode(bytes);
        let result: RegExp | RubyRegexp;
        if (p.options.regexp === 'wrap') {
          result = new RubyRegexp(source, flags);
        } else {
          try {
            result = new RegExp(source, rubyFlagsToJsFlags(flags));
          } catch (err) {
            throw new SaveCodecError(
              `Invalid Ruby Marshal RegExp pattern: ${err instanceof Error ? err.message : String(err)}`,
              'PARSE_FAILED',
              { cause: err }
            );
          }
        }
        p.objects.push(result);
        return result;
      }
      case T_ARRAY: {
        const n = readFixnum(p);
        assertValidLength(p, n, 'array');
        const arr: unknown[] = new Array(n);
        p.objects.push(arr);
        p.activeStack.add(arr);
        try {
          for (let i = 0; i < n; i += 1) {
            checkCancel(p);
            arr[i] = readAny(p);
          }
        } finally {
          p.activeStack.delete(arr);
        }
        return arr;
      }
      case T_HASH:
      case T_HASH_DEF: {
        const n = readFixnum(p);
        assertValidLength(p, n, 'hash');
        const hashMode = p.options.hash ?? 'object';
        const hash: Record<string, unknown> | Map<unknown, unknown> =
          hashMode === 'wrap'
            ? new RubyHash()
            : hashMode === 'map'
              ? new Map<unknown, unknown>()
              : {};
        p.objects.push(hash);
        p.activeStack.add(hash);
        try {
          for (let i = 0; i < n; i += 1) {
            checkCancel(p);
            const k = readAny(p);
            const v = readAny(p);
            hashSet(hash, k, v, p.options.hashSymbolKeysToString);
          }
          if (tag === T_HASH_DEF) {
            const defVal = readAny(p);
            (hash as Record<symbol, unknown>)[RUBY_HASH_DEFAULT_SYMBOL] = defVal;
          }
        } finally {
          p.activeStack.delete(hash);
        }
        return hash;
      }
      case T_OBJECT: {
        const klass = readSymbol(p, 'T_OBJECT');
        const obj = new RubyObject(klass);
        p.objects.push(obj);
        p.activeStack.add(obj);
        try {
          const n = readFixnum(p);
          assertValidLength(p, n, 'object ivar');
          for (let i = 0; i < n; i += 1) {
            checkCancel(p);
            const k = readAny(p);
            const v = readAny(p);
            ivarSet(obj, k, v, p.options.ivarToString);
          }
        } finally {
          p.activeStack.delete(obj);
        }
        return obj;
      }
      case T_STRUCT: {
        const klass = readSymbol(p, 'T_STRUCT');
        const struct = new RubyStruct(klass);
        p.objects.push(struct);
        p.activeStack.add(struct);
        try {
          const n = readFixnum(p);
          assertValidLength(p, n, 'struct member');
          for (let i = 0; i < n; i += 1) {
            checkCancel(p);
            const k = readSymbol(p, 'T_STRUCT member');
            const v = readAny(p);
            const keyName = Symbol.keyFor(k) as string;
            if (isDangerousKey(keyName)) {
              throw new SaveCodecError(`Dangerous Ruby Marshal struct key rejected: "${keyName}"`, 'PARSE_FAILED');
            }
            struct[keyName] = v;
          }
        } finally {
          p.activeStack.delete(struct);
        }
        return struct;
      }
      case T_CLASS: {
        const bytes = readBytes(p, 'class');
        const cls = new RubyClass(getUtf8LenientDecoder().decode(bytes));
        p.objects.push(cls);
        return cls;
      }
      case T_MODULE:
      case T_MODULE_OLD: {
        const bytes = readBytes(p, 'module');
        const mod = new RubyModule(getUtf8LenientDecoder().decode(bytes));
        p.objects.push(mod);
        return mod;
      }
      case T_USERDEF: {
        const klass = readSymbol(p, 'T_USERDEF');
        const bytes = readBytes(p, 'userdef');
        const obj = new RubyObject(klass);
        obj.data = bytes;
        userdefObjects.add(obj);
        p.objects.push(obj);
        return obj;
      }
      case T_USERMARSHAL: {
        const klass = readSymbol(p, 'T_USERMARSHAL');
        const obj = new RubyObject(klass);
        usermarshalObjects.add(obj);
        p.objects.push(obj);
        p.activeStack.add(obj);
        try {
          obj.data = readAny(p);
        } finally {
          p.activeStack.delete(obj);
        }
        return obj;
      }
      case T_DATA: {
        const klass = readSymbol(p, 'T_DATA');
        const obj = new RubyObject(klass);
        dataObjects.add(obj);
        p.objects.push(obj);
        p.activeStack.add(obj);
        try {
          obj.data = readAny(p);
        } finally {
          p.activeStack.delete(obj);
        }
        return obj;
      }
      case T_UCLASS: {
        const klass = readSymbol(p, 'T_UCLASS');
        const val = readAny(p);
        if (typeof val === 'object' && val !== null) {
          uclassMap.set(val, klass);
        }
        return val;
      }
      case T_EXTENDED: {
        const mod = readSymbol(p, 'T_EXTENDED');
        const val = readAny(p);
        if (typeof val === 'object' && val !== null) {
          const rec = val as Record<symbol, unknown>;
          const existing = Array.isArray(rec[RUBY_EXTENDS_SYMBOL])
            ? (rec[RUBY_EXTENDS_SYMBOL] as symbol[])
            : [];
          existing.push(mod);
          rec[RUBY_EXTENDS_SYMBOL] = existing;
        }
        return val;
      }
      case T_IVAR: {
        const prevObjCount = p.objects.length;
        let o = readAny(p);
        const origO = o;
        const targetObjIndex = p.objects.length > prevObjCount ? prevObjCount : -1;
        const isObj = typeof origO === 'object' && origO !== null;
        const wasActive = isObj && p.activeStack.has(origO);
        if (isObj && !wasActive) {
          p.activeStack.add(origO);
        }
        try {
          const n = readFixnum(p);
          assertValidLength(p, n, 'ivar');
          for (let i = 0; i < n; i += 1) {
            checkCancel(p);
            const k = readAny(p);
            const v = readAny(p);
            if (k === SYM_E) {
              if (origO instanceof Uint8Array) {
                if (v === true && p.options.string !== 'binary') {
                  try {
                    o = getUtf8FatalDecoder().decode(origO);
                  } catch {
                    rawStringEncodingMeta.set(origO, true);
                  }
                } else if (v === false) {
                  rawStringEncodingMeta.set(origO, false);
                }
              }
            } else if (k === SYM_ENCODING) {
              if (!(v instanceof Uint8Array || typeof v === 'string')) {
                throw new SaveCodecError('Invalid Ruby Marshal encoding tag', 'PARSE_FAILED');
              }
              const encName = typeof v === 'string' ? v : getUtf8LenientDecoder().decode(v);
              if (origO instanceof Uint8Array) {
                if (p.options.string === 'binary') {
                  rawStringEncodingMeta.set(origO, encName);
                } else {
                  try {
                    const decoder = getCachedTextDecoder(encName);
                    o = decoder.decode(origO);
                  } catch (err) {
                    rawStringEncodingMeta.set(origO, encName);
                    if (p.options.logger) {
                      safeLog(p.options.logger, 'debug', 'Unsupported Ruby Marshal string encoding; retaining raw bytes', {
                        encoding: encName,
                        error: err instanceof Error ? err.message : String(err),
                      });
                    }
                  }
                }
              }
            } else if (typeof o === 'object' && o !== null && !(o instanceof Uint8Array)) {
              ivarSet(o as Record<string | symbol, unknown>, k, v, p.options.ivarToString);
            }
          }
        } finally {
          if (isObj && !wasActive) {
            p.activeStack.delete(origO);
          }
        }
        if (targetObjIndex >= 0 && p.objects[targetObjIndex] === origO) {
          p.objects[targetObjIndex] = o;
        }
        return o;
      }
      default:
        throw new SaveCodecError(
          `Unknown Ruby Marshal type tag: 0x${tag.toString(16).padStart(2, '0')}`,
          'PARSE_FAILED'
        );
    }
  } finally {
    p.depth -= 1;
  }
}

function assertHeader(view: DataView, pos: number): void {
  if (view.byteLength - pos < 3) {
    throw new SaveCodecError('Truncated Ruby Marshal stream header', 'PARSE_FAILED');
  }
  const major = view.getUint8(pos);
  const minor = view.getUint8(pos + 1);
  if (major !== MARSHAL_MAJOR || minor !== MARSHAL_MINOR) {
    throw new SaveCodecError(
      `Unsupported Ruby Marshal version: ${major}.${minor} (expected 4.8)`,
      'PARSE_FAILED'
    );
  }
}

function createReaderState(view: DataView, options: RubyMarshalOptions): ReaderState {
  const maxDepth =
    typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth) && options.maxDepth > 0
      ? Math.trunc(options.maxDepth)
      : DEFAULT_MAX_DEPTH;
  return {
    view,
    u8: new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
    pos: 0,
    depth: 0,
    maxDepth,
    symbols: [],
    objects: [],
    activeStack: new Set<object>(),
    options,
  };
}

function validateInputAndLimit(data: unknown, options: RubyMarshalOptions): DataView {
  const view = toDataView(data);
  const maxBytes = resolveMaxDecompressedBytes(options);
  if (maxBytes !== undefined && view.byteLength > maxBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(view.byteLength, maxBytes, 'Ruby Marshal payload'),
      'DECOMPRESSION_FAILED'
    );
  }
  return view;
}

export function loadRubyMarshal(data: unknown, options: RubyMarshalOptions = {}): unknown {
  try {
    const view = validateInputAndLimit(data, options);
    assertHeader(view, 0);
    const p = createReaderState(view, options);
    p.pos = 2;
    return readAny(p);
  } catch (err) {
    if (err instanceof SaveCodecError) {
      safeLog(options.logger, 'warn', '[loadRubyMarshal] Decode failed', {
        code: err.code,
        message: err.message,
      });
      throw err;
    }
    const wrapped = new SaveCodecError(
      err instanceof Error ? err.message : String(err),
      'PARSE_FAILED',
      { cause: err }
    );
    safeLog(options.logger, 'warn', '[loadRubyMarshal] Unexpected decode error', {
      message: wrapped.message,
    });
    throw wrapped;
  }
}

export function loadAllRubyMarshal(data: unknown, options: RubyMarshalOptions = {}): unknown[] {
  try {
    const view = validateInputAndLimit(data, options);
    if (view.byteLength < 3) {
      throw new SaveCodecError('Truncated Ruby Marshal stream header', 'PARSE_FAILED');
    }
    const maxStreams =
      typeof options.maxStreams === 'number' && Number.isFinite(options.maxStreams) && options.maxStreams > 0
        ? Math.trunc(options.maxStreams)
        : DEFAULT_MAX_STREAMS;
    const p = createReaderState(view, options);
    const results: unknown[] = [];

    while (p.pos < view.byteLength) {
      if (options.shouldCancel?.()) {
        throw new SaveCodecError('Ruby Marshal decoding cancelled', 'PARSE_FAILED');
      }
      if (results.length >= maxStreams) {
        throw new SaveCodecError(
          `Ruby Marshal stream count exceeded maxStreams (${maxStreams})`,
          'PARSE_FAILED'
        );
      }
      assertHeader(view, p.pos);
      p.pos += 2;
      p.symbols = [];
      p.objects = [];
      p.activeStack.clear();
      p.depth = 0;
      results.push(readAny(p));
    }

    return results;
  } catch (err) {
    if (err instanceof SaveCodecError) {
      safeLog(options.logger, 'warn', '[loadAllRubyMarshal] Decode failed', {
        code: err.code,
        message: err.message,
      });
      throw err;
    }
    const wrapped = new SaveCodecError(
      err instanceof Error ? err.message : String(err),
      'PARSE_FAILED',
      { cause: err }
    );
    safeLog(options.logger, 'warn', '[loadAllRubyMarshal] Unexpected decode error', {
      message: wrapped.message,
    });
    throw wrapped;
  }
}

// ============================================================================
// Writer / Dumper
// ============================================================================

interface WriterState {
  data: Uint8Array;
  pos: number;
  depth: number;
  maxDepth: number;
  maxBytes: number | undefined;
  longScratch: Uint8Array;
  symbols: Map<symbol, number>;
  objects: Map<object, number>;
  nextObjectId: number;
  activeStack: Set<object>;
  options: RubyMarshalOptions;
}

function ensureCapacity(d: WriterState, extraBytes: number): void {
  const required = d.pos + extraBytes;
  if (d.maxBytes !== undefined && required > d.maxBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(required, d.maxBytes, 'Ruby Marshal output'),
      'DECOMPRESSION_FAILED'
    );
  }
  if (required <= d.data.byteLength) {
    return;
  }
  let nextLen = d.data.byteLength;
  while (nextLen < required) {
    nextLen = nextLen * 2;
  }
  if (d.maxBytes !== undefined && nextLen > d.maxBytes) {
    nextLen = Math.max(required, d.maxBytes);
  }
  const next = new Uint8Array(nextLen);
  next.set(d.data.subarray(0, d.pos));
  d.data = next;
}

function wByte(d: WriterState, b: number): void {
  ensureCapacity(d, 1);
  d.data[d.pos] = b & 0xff;
  d.pos += 1;
}

function wBytesRaw(d: WriterState, bytes: Uint8Array): void {
  ensureCapacity(d, bytes.byteLength);
  d.data.set(bytes, d.pos);
  d.pos += bytes.byteLength;
}

function wLong(d: WriterState, x: number): void {
  if (!Number.isInteger(x) || x < -0x80000000 || x > 0x7fffffff) {
    throw new SaveCodecError(`Ruby Marshal long out of 32-bit signed range: ${x}`, 'PARSE_FAILED');
  }
  if (x === 0) {
    wByte(d, 0);
    return;
  }
  if (x > 0 && x < 123) {
    wByte(d, x + 5);
    return;
  }
  if (x < 0 && x > -124) {
    wByte(d, (x - 5) & 0xff);
    return;
  }
  const buf = d.longScratch;
  let count = 0;
  if (x > 0) {
    let v = x;
    while (v !== 0 && count < 4) {
      count += 1;
      buf[count] = v & 0xff;
      v = Math.floor(v / 256);
    }
    buf[0] = count;
  } else {
    let v = x;
    while (v !== -1 && count < 4) {
      count += 1;
      buf[count] = v & 0xff;
      v >>= 8;
    }
    buf[0] = -count & 0xff;
  }
  ensureCapacity(d, count + 1);
  d.data.set(buf.subarray(0, count + 1), d.pos);
  d.pos += count + 1;
}

function wByteString(d: WriterState, bytes: Uint8Array): void {
  wLong(d, bytes.byteLength);
  wBytesRaw(d, bytes);
}

function wSymbol(d: WriterState, sym: symbol): void {
  const existing = d.symbols.get(sym);
  if (existing !== undefined) {
    wByte(d, T_SYMLINK);
    wLong(d, existing);
    return;
  }
  const key = Symbol.keyFor(sym);
  if (key === undefined) {
    throw new SaveCodecError('Cannot serialize non-global Symbol in Ruby Marshal', 'PARSE_FAILED');
  }
  d.symbols.set(sym, d.symbols.size);
  wByte(d, T_SYMBOL);
  wByteString(d, utf8Encoder.encode(key));
}

function wFloat(d: WriterState, val: number, raw?: string, rawBytes?: Uint8Array): void {
  wByte(d, T_FLOAT);
  if (rawBytes !== undefined) {
    wByteString(d, rawBytes);
    return;
  }
  let str: string;
  if (raw !== undefined) {
    str = raw;
  } else if (Number.isNaN(val)) {
    str = 'nan';
  } else if (val === Infinity) {
    str = 'inf';
  } else if (val === -Infinity) {
    str = '-inf';
  } else if (Object.is(val, -0)) {
    str = '-0';
  } else {
    str = String(val);
  }
  wByteString(d, utf8Encoder.encode(str));
}

function wBignum(d: WriterState, val: number | bigint): void {
  if (typeof val === 'number' && !Number.isInteger(val)) {
    throw new SaveCodecError(`Invalid RubyInteger value (expected finite integer): ${val}`, 'PARSE_FAILED');
  }
  let v = typeof val === 'bigint' ? val : BigInt(val);
  wByte(d, T_BIGNUM);
  wByte(d, v < 0n ? B_NEGATIVE : B_POSITIVE);
  if (v < 0n) {
    v = -v;
  }
  const bytes: number[] = [];
  while (v > 0n) {
    bytes.push(Number(v & 0xffn));
    v >>= 8n;
  }
  if (bytes.length % 2 === 1) {
    bytes.push(0);
  }
  wLong(d, bytes.length / 2);
  wBytesRaw(d, Uint8Array.from(bytes));
}

function wIntOrBignum(d: WriterState, val: number | bigint): void {
  if (typeof val === 'bigint') {
    if (val >= BigInt(FIXNUM_MIN) && val <= BigInt(FIXNUM_MAX)) {
      wByte(d, T_FIXNUM);
      wLong(d, Number(val));
    } else {
      wBignum(d, val);
    }
    return;
  }
  if (!Number.isInteger(val)) {
    throw new SaveCodecError(`Invalid RubyInteger value (expected finite integer): ${val}`, 'PARSE_FAILED');
  }
  if (val >= FIXNUM_MIN && val <= FIXNUM_MAX) {
    wByte(d, T_FIXNUM);
    wLong(d, val);
  } else {
    wBignum(d, val);
  }
}

function isInternalSymbol(sym: symbol): boolean {
  return (
    sym === RUBY_EXTENDS_SYMBOL ||
    sym === RUBY_HASH_DEFAULT_SYMBOL ||
    sym === RPG_MAKER_RGSS_WIRE_META_SYMBOL
  );
}

function toIvarSymbol(key: string | symbol, ivarToString: string | false | undefined): symbol {
  if (typeof key === 'symbol') {
    return key;
  }
  if (key.startsWith('@')) {
    return Symbol.for(key);
  }
  if (typeof ivarToString === 'string' && ivarToString.length > 0 && key.startsWith(ivarToString)) {
    return Symbol.for('@' + key.slice(ivarToString.length));
  }
  return Symbol.for('@' + key);
}

function collectIvarEntries(obj: object, ivarToString: string | false | undefined): Array<[symbol, unknown]> {
  const rec = obj as Record<string | symbol, unknown>;
  const entries: Array<[symbol, unknown]> = [];
  for (const k of Object.keys(obj)) {
    entries.push([toIvarSymbol(k, ivarToString), rec[k]]);
  }
  for (const sym of Object.getOwnPropertySymbols(obj)) {
    if (isInternalSymbol(sym)) {
      continue;
    }
    entries.push([sym, rec[sym]]);
  }
  return entries;
}

function wAny(d: WriterState, val: unknown): void {
  if (d.options.shouldCancel?.()) {
    throw new SaveCodecError('Ruby Marshal encoding cancelled', 'PARSE_FAILED');
  }
  if (d.depth >= d.maxDepth) {
    throw new SaveCodecError(`Ruby Marshal encoding depth exceeded maxDepth (${d.maxDepth})`, 'PARSE_FAILED');
  }
  d.depth += 1;
  try {
    if (val === null || val === undefined) {
      wByte(d, T_NIL);
      return;
    }
    if (val === true) {
      wByte(d, T_TRUE);
      return;
    }
    if (val === false) {
      wByte(d, T_FALSE);
      return;
    }
    if (typeof val === 'number') {
      if (Number.isInteger(val) && !Object.is(val, -0)) {
        if (val >= FIXNUM_MIN && val <= FIXNUM_MAX) {
          wByte(d, T_FIXNUM);
          wLong(d, val);
        } else {
          d.nextObjectId += 1;
          wBignum(d, val);
        }
      } else {
        d.nextObjectId += 1;
        wFloat(d, val);
      }
      return;
    }
    if (typeof val === 'bigint') {
      if (val >= BigInt(FIXNUM_MIN) && val <= BigInt(FIXNUM_MAX)) {
        wByte(d, T_FIXNUM);
        wLong(d, Number(val));
      } else {
        d.nextObjectId += 1;
        wBignum(d, val);
      }
      return;
    }
    if (typeof val === 'symbol') {
      wSymbol(d, val);
      return;
    }
    if (typeof val === 'string') {
      d.nextObjectId += 1;
      wByte(d, T_IVAR);
      wByte(d, T_STRING);
      wByteString(d, utf8Encoder.encode(val));
      wLong(d, 1);
      wSymbol(d, SYM_E);
      wByte(d, T_TRUE);
      return;
    }

    if (typeof val !== 'object') {
      throw new SaveCodecError(`Unsupported value type for Ruby Marshal: ${typeof val}`, 'PARSE_FAILED');
    }

    const existingObj = d.objects.get(val);
    if (existingObj !== undefined) {
      if (d.activeStack.has(val)) {
        throw new SaveCodecError('Cyclic object reference cannot be serialized in Ruby Marshal', 'PARSE_FAILED');
      }
      wByte(d, T_LINK);
      wLong(d, existingObj);
      return;
    }

    const rec = val as Record<symbol, unknown>;
    const exts = rec[RUBY_EXTENDS_SYMBOL];
    if (Array.isArray(exts)) {
      for (const mod of exts) {
        if (typeof mod === 'symbol') {
          wByte(d, T_EXTENDED);
          wSymbol(d, mod);
        }
      }
    }

    const uclassSym = uclassMap.get(val);
    if (uclassSym !== undefined) {
      wByte(d, T_UCLASS);
      wSymbol(d, uclassSym);
    }

    if (val instanceof RubyInteger) {
      if (typeof val.value === 'number' && !Number.isInteger(val.value)) {
        throw new SaveCodecError(`Invalid RubyInteger value (expected finite integer): ${val.value}`, 'PARSE_FAILED');
      }
      const isBignum =
        typeof val.value === 'bigint'
          ? val.value < BigInt(FIXNUM_MIN) || val.value > BigInt(FIXNUM_MAX)
          : val.value < FIXNUM_MIN || val.value > FIXNUM_MAX;
      if (isBignum) {
        d.objects.set(val, d.nextObjectId);
        d.nextObjectId += 1;
      }
      wIntOrBignum(d, val.value);
      return;
    }

    if (val instanceof RubyFloat) {
      d.objects.set(val, d.nextObjectId);
      d.nextObjectId += 1;
      wFloat(d, val.value, val.raw, val.rawBytes);
      return;
    }

    if (val instanceof RubyClass) {
      d.objects.set(val, d.nextObjectId);
      d.nextObjectId += 1;
      wByte(d, T_CLASS);
      wByteString(d, utf8Encoder.encode(val.className));
      return;
    }

    if (val instanceof RubyModule) {
      d.objects.set(val, d.nextObjectId);
      d.nextObjectId += 1;
      wByte(d, T_MODULE);
      wByteString(d, utf8Encoder.encode(val.moduleName));
      return;
    }

    if (val instanceof RubyRegexp) {
      d.objects.set(val, d.nextObjectId);
      d.nextObjectId += 1;
      wByte(d, T_REGEXP);
      wByteString(d, utf8Encoder.encode(val.source));
      wByte(d, val.flags & 0xff);
      return;
    }

    if (val instanceof RegExp) {
      d.objects.set(val, d.nextObjectId);
      d.nextObjectId += 1;
      wByte(d, T_REGEXP);
      wByteString(d, utf8Encoder.encode(val.source));
      let flags = 0;
      if (val.ignoreCase) flags |= 1;
      if (val.multiline) flags |= 4;
      wByte(d, flags);
      return;
    }

    if (val instanceof Uint8Array) {
      const encMeta = rawStringEncodingMeta.get(val);
      if (encMeta === false || encMeta === true) {
        wByte(d, T_IVAR);
        d.objects.set(val, d.nextObjectId);
        d.nextObjectId += 1;
        wByte(d, T_STRING);
        wByteString(d, val);
        wLong(d, 1);
        wSymbol(d, SYM_E);
        wByte(d, encMeta ? T_TRUE : T_FALSE);
      } else if (typeof encMeta === 'string') {
        wByte(d, T_IVAR);
        d.objects.set(val, d.nextObjectId);
        d.nextObjectId += 1;
        wByte(d, T_STRING);
        wByteString(d, val);
        wLong(d, 1);
        wSymbol(d, SYM_ENCODING);
        d.nextObjectId += 1;
        wByte(d, T_STRING);
        wByteString(d, utf8Encoder.encode(encMeta));
      } else {
        d.objects.set(val, d.nextObjectId);
        d.nextObjectId += 1;
        wByte(d, T_STRING);
        wByteString(d, val);
      }
      return;
    }

    d.objects.set(val, d.nextObjectId);
    d.nextObjectId += 1;
    d.activeStack.add(val);
    try {
      if (Array.isArray(val)) {
        wByte(d, T_ARRAY);
        wLong(d, val.length);
        for (let i = 0; i < val.length; i += 1) {
          wAny(d, val[i]);
        }
        return;
      }

      if (val instanceof Map) {
        const hasDef = RUBY_HASH_DEFAULT_SYMBOL in val;
        wByte(d, hasDef ? T_HASH_DEF : T_HASH);
        wLong(d, val.size);
        for (const [k, v] of val.entries()) {
          const outKey =
            d.options.hashStringKeysToSymbol && typeof k === 'string' ? Symbol.for(k) : k;
          wAny(d, outKey);
          wAny(d, v);
        }
        if (hasDef) {
          wAny(d, (val as RubyHash)[RUBY_HASH_DEFAULT_SYMBOL]);
        }
        return;
      }

      if (val instanceof RubyStruct) {
        wByte(d, T_STRUCT);
        wSymbol(d, val.className);
        const keys = Object.keys(val);
        const symKeys = Object.getOwnPropertySymbols(val).filter((s) => !isInternalSymbol(s));
        wLong(d, keys.length + symKeys.length);
        for (const k of keys) {
          wSymbol(d, Symbol.for(k));
          wAny(d, val[k]);
        }
        for (const s of symKeys) {
          wSymbol(d, s);
          wAny(d, val[s]);
        }
        return;
      }

      if (val instanceof RubyObject) {
        if (userdefObjects.has(val)) {
          wByte(d, T_USERDEF);
          wSymbol(d, val.className);
          if (!(val.data instanceof Uint8Array)) {
            throw new SaveCodecError('Ruby T_USERDEF data must be Uint8Array', 'PARSE_FAILED');
          }
          wByteString(d, val.data);
          return;
        }
        if (usermarshalObjects.has(val)) {
          wByte(d, T_USERMARSHAL);
          wSymbol(d, val.className);
          wAny(d, val.data);
          return;
        }
        if (dataObjects.has(val)) {
          wByte(d, T_DATA);
          wSymbol(d, val.className);
          wAny(d, val.data);
          return;
        }
        wByte(d, T_OBJECT);
        wSymbol(d, val.className);
        const entries = collectIvarEntries(val, d.options.ivarToString);
        wLong(d, entries.length);
        for (const [k, v] of entries) {
          wSymbol(d, k);
          wAny(d, v);
        }
        return;
      }

      if (val instanceof RubyRange) {
        wByte(d, T_OBJECT);
        wSymbol(d, Symbol.for('Range'));
        wLong(d, 3);
        wSymbol(d, Symbol.for('begin'));
        wAny(d, val.begin);
        wSymbol(d, Symbol.for('end'));
        wAny(d, val.end);
        wSymbol(d, Symbol.for('excl'));
        wAny(d, val.excludeEnd);
        return;
      }

      if (isPlainObject(val)) {
        const hasDef = RUBY_HASH_DEFAULT_SYMBOL in val;
        const strKeys = Object.keys(val);
        const symKeys = Object.getOwnPropertySymbols(val).filter((s) => !isInternalSymbol(s));
        wByte(d, hasDef ? T_HASH_DEF : T_HASH);
        wLong(d, strKeys.length + symKeys.length);
        for (const k of strKeys) {
          const outKey = d.options.hashStringKeysToSymbol ? Symbol.for(k) : k;
          wAny(d, outKey);
          wAny(d, val[k]);
        }
        for (const s of symKeys) {
          wAny(d, s);
          wAny(d, (val as Record<symbol, unknown>)[s]);
        }
        if (hasDef) {
          wAny(d, (val as Record<symbol, unknown>)[RUBY_HASH_DEFAULT_SYMBOL]);
        }
        return;
      }

      throw new SaveCodecError('Unsupported object type for Ruby Marshal serialization', 'PARSE_FAILED');
    } finally {
      d.activeStack.delete(val);
    }
  } finally {
    d.depth -= 1;
  }
}

function createWriterState(options: RubyMarshalOptions): WriterState {
  const maxDepth =
    typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth) && options.maxDepth > 0
      ? Math.trunc(options.maxDepth)
      : DEFAULT_MAX_DEPTH;
  const maxBytes = resolveMaxDecompressedBytes(options);
  return {
    data: new Uint8Array(INITIAL_WRITER_CAPACITY),
    pos: 0,
    depth: 0,
    maxDepth,
    maxBytes,
    longScratch: new Uint8Array(5),
    symbols: new Map<symbol, number>(),
    objects: new Map<object, number>(),
    nextObjectId: 0,
    activeStack: new Set<object>(),
    options,
  };
}

export function dumpRubyMarshal(value: unknown, options: RubyMarshalOptions = {}): Buffer {
  try {
    const d = createWriterState(options);
    wByte(d, MARSHAL_MAJOR);
    wByte(d, MARSHAL_MINOR);
    wAny(d, value);
    return Buffer.from(d.data.subarray(0, d.pos));
  } catch (err) {
    if (err instanceof SaveCodecError) {
      safeLog(options.logger, 'warn', '[dumpRubyMarshal] Encode failed', {
        code: err.code,
        message: err.message,
      });
      throw err;
    }
    const wrapped = new SaveCodecError(
      err instanceof Error ? err.message : String(err),
      'PARSE_FAILED',
      { cause: err }
    );
    safeLog(options.logger, 'warn', '[dumpRubyMarshal] Unexpected encode error', {
      message: wrapped.message,
    });
    throw wrapped;
  }
}

export function dumpAllRubyMarshal(values: unknown[], options: RubyMarshalOptions = {}): Buffer {
  try {
    if (!Array.isArray(values)) {
      throw new SaveCodecError('dumpAllRubyMarshal requires an array of stream values', 'PARSE_FAILED');
    }
    const maxStreams =
      typeof options.maxStreams === 'number' && Number.isFinite(options.maxStreams) && options.maxStreams > 0
        ? Math.trunc(options.maxStreams)
        : DEFAULT_MAX_STREAMS;
    if (values.length > maxStreams) {
      throw new SaveCodecError(
        `Ruby Marshal stream count (${values.length}) exceeded maxStreams (${maxStreams})`,
        'PARSE_FAILED'
      );
    }
    const d = createWriterState(options);
    for (let i = 0; i < values.length; i += 1) {
      if (options.shouldCancel?.()) {
        throw new SaveCodecError('Ruby Marshal encoding cancelled', 'PARSE_FAILED');
      }
      wByte(d, MARSHAL_MAJOR);
      wByte(d, MARSHAL_MINOR);
      d.symbols.clear();
      d.objects.clear();
      d.nextObjectId = 0;
      d.activeStack.clear();
      d.depth = 0;
      wAny(d, values[i]);
    }
    return Buffer.from(d.data.subarray(0, d.pos));
  } catch (err) {
    if (err instanceof SaveCodecError) {
      safeLog(options.logger, 'warn', '[dumpAllRubyMarshal] Encode failed', {
        code: err.code,
        message: err.message,
      });
      throw err;
    }
    const wrapped = new SaveCodecError(
      err instanceof Error ? err.message : String(err),
      'PARSE_FAILED',
      { cause: err }
    );
    safeLog(options.logger, 'warn', '[dumpAllRubyMarshal] Unexpected encode error', {
      message: wrapped.message,
    });
    throw wrapped;
  }
}
