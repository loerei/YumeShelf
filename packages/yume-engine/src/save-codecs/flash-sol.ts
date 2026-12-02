import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { isDangerousKey } from './sanitize.js';
import { safeLog } from './safe-log.js';
import { DEFAULT_MAX_DECOMPRESSED_BYTES, type SaveCodecContext } from '../types.js';

export const FLASH_SOL_WIRE_META = Symbol.for('yumeshelf.flashSolWireMeta');

const LSO_MAGIC = 0x00bf;
const LSO_HEADER_MIN_BYTES = 22;
const LSO_DEFAULT_PADDING = Buffer.from([0x00, 0x04, 0x00, 0x00, 0x00, 0x00]);
const MAX_DEPTH = 256;
const MAX_REF_TABLE_SIZE = 1_000_000;
const MAX_SPARSE_ARRAY_INDEX = 1_000_000;
const AMF0_MAX_STRING_BYTES = 65535;
const INT29_MIN = -0x10000000;
const INT29_MAX = 0x0fffffff;

const RESERVED_ROOT_KEYS = new Set(['_userMappings', '$type']);

export interface FlashSolTraitInfo {
  className: string;
  isDynamic: boolean;
  isExternalizable: boolean;
  sealedNames: string[];
}

export interface FlashSolArrayMeta {
  denseCount: number;
  associativeKeys: string[];
}

export interface FlashSolAmf0ObjectMeta {
  kind: 'object' | 'ecmaArray' | 'strictArray' | 'typedObject';
  className?: string;
  associativeCount?: number;
}

export type FlashSolOpaqueValue =
  | { kind: 'amf0Xml'; bytes: Buffer }
  | { kind: 'byteArray'; marker: 0x0c; bytes: Buffer }
  | { kind: 'xml'; marker: 0x07 | 0x0b; bytes: Buffer }
  | {
      kind: 'vector';
      marker: 0x0d | 0x0e | 0x0f | 0x10;
      fixed: boolean;
      typeName?: string;
      items: unknown[];
    }
  | {
      kind: 'externalizable';
      className: string;
      wrappedValue?: unknown;
      rawBytes?: Buffer;
    };

export interface FlashSolWireMeta {
  amfVersion: 0 | 3;
  soName: string;
  headerPadding?: Buffer;
  datePaths: Map<string, { marker: 'amf0' | 'amf3'; timezone?: number }>;
  numberKinds: Map<string, 'int29' | 'double'>;
  amf3SwitchPaths: Set<string>;
  traits: WeakMap<object, FlashSolTraitInfo>;
  amf0ObjectKinds: WeakMap<object, FlashSolAmf0ObjectMeta>;
  amf0DateTimezones: WeakMap<Date, number>;
  arrayKinds: WeakMap<unknown[], FlashSolArrayMeta>;
  opaqueValues: WeakMap<object, FlashSolOpaqueValue>;
}

function getBaseName(filePath?: string): string | undefined {
  if (typeof filePath !== 'string' || filePath.trim() === '') return undefined;
  const normalized = filePath.trim().replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function deriveSoNameFromContext(fileName?: string): string {
  const baseName = getBaseName(fileName);
  if (!baseName) return 'save';
  const dotIdx = baseName.lastIndexOf('.');
  const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : dotIdx === 0 ? '' : baseName;
  return stem || 'save';
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object') return false;
  if (
    Array.isArray(val) ||
    val instanceof Date ||
    val instanceof RegExp ||
    val instanceof Set ||
    val instanceof Map ||
    Buffer.isBuffer(val)
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function makeChildPath(parent: string, key: string): string {
  return parent ? `${parent}/${encodeURIComponent(key)}` : encodeURIComponent(key);
}

function isCanonicalArrayIndex(key: string): boolean {
  if (!/^(0|[1-9]\d*)$/.test(key)) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff;
}

function createEmptyWireMeta(amfVersion: 0 | 3, soName: string): FlashSolWireMeta {
  return {
    amfVersion,
    soName,
    datePaths: new Map(),
    numberKinds: new Map(),
    amf3SwitchPaths: new Set(),
    traits: new WeakMap(),
    amf0ObjectKinds: new WeakMap(),
    amf0DateTimezones: new WeakMap(),
    arrayKinds: new WeakMap(),
    opaqueValues: new WeakMap(),
  };
}

class LsoReader {
  private offset = 0;
  private readonly amf0Objects: unknown[] = [];
  private readonly amf3Strings: string[] = [];
  private readonly amf3Traits: FlashSolTraitInfo[] = [];
  private readonly amf3Objects: unknown[] = [];
  private readonly buf: Buffer;
  private readonly context?: SaveCodecContext;
  private readonly wireMeta: FlashSolWireMeta;

  constructor(buf: Buffer, wireMeta: FlashSolWireMeta, context?: SaveCodecContext) {
    this.buf = buf;
    this.wireMeta = wireMeta;
    this.context = context;
  }

  private checkCancel(): void {
    if (this.context?.options?.shouldCancel?.()) {
      throw new SaveCodecError('Flash .sol decoding cancelled by user', 'PARSE_FAILED');
    }
  }

  private ensureBytes(needed: number, label: string): void {
    if (needed < 0 || this.offset + needed > this.buf.length) {
      throw new SaveCodecError(
        `Truncated or out-of-bounds LSO/AMF ${label} (needed ${needed} bytes at offset ${this.offset}, length ${this.buf.length})`,
        'PARSE_FAILED'
      );
    }
  }

  private ensureCount(count: number, label: string): void {
    if (count < 0 || count > this.buf.length - this.offset) {
      throw new SaveCodecError(
        `Malformed LSO/AMF ${label} count (${count}) exceeds remaining payload bytes (${this.buf.length - this.offset})`,
        'PARSE_FAILED'
      );
    }
  }

  private readU8(): number {
    this.ensureBytes(1, 'uint8');
    return this.buf[this.offset++];
  }

  private readU16BE(): number {
    this.ensureBytes(2, 'uint16BE');
    const val = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return val;
  }

  private readI16BE(): number {
    this.ensureBytes(2, 'int16BE');
    const val = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return val;
  }

  private readU32BE(): number {
    this.ensureBytes(4, 'uint32BE');
    const val = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  private readI32BE(): number {
    this.ensureBytes(4, 'int32BE');
    const val = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  private readDoubleBE(): number {
    this.ensureBytes(8, 'doubleBE');
    const val = this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return val;
  }

  private readUtf8(byteLen: number, label: string): string {
    this.ensureBytes(byteLen, label);
    const str = this.buf.subarray(this.offset, this.offset + byteLen).toString('utf8');
    this.offset += byteLen;
    return str;
  }

  private readU29(): number {
    let acc = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.readU8();
      if (b < 0x80) {
        return (acc << 7) | b;
      }
      acc = (acc << 7) | (b & 0x7f);
    }
    const b4 = this.readU8();
    return (acc << 8) | b4;
  }

  private pushAmf0Object(obj: unknown): void {
    if (this.amf0Objects.length >= MAX_REF_TABLE_SIZE) {
      throw new SaveCodecError('AMF0 object reference table limit exceeded', 'PARSE_FAILED');
    }
    this.amf0Objects.push(obj);
  }

  private pushAmf3String(str: string): void {
    if (this.amf3Strings.length >= MAX_REF_TABLE_SIZE) {
      throw new SaveCodecError('AMF3 string reference table limit exceeded', 'PARSE_FAILED');
    }
    this.amf3Strings.push(str);
  }

  private pushAmf3Trait(trait: FlashSolTraitInfo): void {
    if (this.amf3Traits.length >= MAX_REF_TABLE_SIZE) {
      throw new SaveCodecError('AMF3 trait reference table limit exceeded', 'PARSE_FAILED');
    }
    this.amf3Traits.push(trait);
  }

  private pushAmf3Object(obj: unknown): void {
    if (this.amf3Objects.length >= MAX_REF_TABLE_SIZE) {
      throw new SaveCodecError('AMF3 object reference table limit exceeded', 'PARSE_FAILED');
    }
    this.amf3Objects.push(obj);
  }

  decodeRoot(startOffset: number): Record<string, unknown> {
    this.offset = startOffset;
    const root: Record<string, unknown> = {};
    const isAmf3 = this.wireMeta.amfVersion === 3;

    while (this.offset < this.buf.length) {
      this.checkCancel();
      const slotName = isAmf3 ? this.readAmf3String() : this.readAmf0String();
      if (isDangerousKey(slotName)) {
        throw new SaveCodecError(`Disallowed LSO root slot key: ${slotName}`, 'PARSE_FAILED');
      }
      const slotPath = makeChildPath('', slotName);
      const val = isAmf3 ? this.readAmf3Value(slotPath, 0) : this.readAmf0Value(slotPath, 0);

      if (this.offset >= this.buf.length || this.buf[this.offset] !== 0x00) {
        throw new SaveCodecError(
          `Missing or non-zero LSO root slot terminator byte at offset ${this.offset}`,
          'PARSE_FAILED'
        );
      }
      this.offset += 1;

      Object.defineProperty(root, slotName, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    return root;
  }

  private readAmf0String(): string {
    const len = this.readU16BE();
    return this.readUtf8(len, 'AMF0 string');
  }

  private readAmf0Properties(
    target: Record<string, unknown>,
    path: string,
    depth: number
  ): void {
    while (true) {
      this.checkCancel();
      const key = this.readAmf0String();
      if (key === '') {
        const marker = this.readU8();
        if (marker !== 0x09) {
          throw new SaveCodecError(
            `Expected AMF0 ObjectEnd (0x09) after empty key, got 0x${marker.toString(16)}`,
            'PARSE_FAILED'
          );
        }
        break;
      }
      if (isDangerousKey(key)) {
        throw new SaveCodecError(`Disallowed AMF0 object key: ${key}`, 'PARSE_FAILED');
      }
      const val = this.readAmf0Value(makeChildPath(path, key), depth + 1);
      Object.defineProperty(target, key, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  private readAmf0Value(path: string, depth: number): unknown {
    this.checkCancel();
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`AMF0 recursion depth exceeds limit (${MAX_DEPTH})`, 'PARSE_FAILED');
    }

    const marker = this.readU8();
    switch (marker) {
      case 0x00: // Number
        return this.readDoubleBE();
      case 0x01: // Boolean
        return this.readU8() !== 0;
      case 0x02: // String
        return this.readAmf0String();
      case 0x03: {
        // Object
        const obj: Record<string, unknown> = {};
        this.pushAmf0Object(obj);
        this.wireMeta.amf0ObjectKinds.set(obj, { kind: 'object' });
        this.readAmf0Properties(obj, path, depth);
        return obj;
      }
      case 0x05: // Null
        return null;
      case 0x06: // Undefined
        return undefined;
      case 0x07: {
        // ObjectRef
        const refIdx = this.readU16BE();
        if (refIdx >= this.amf0Objects.length) {
          throw new SaveCodecError(
            `AMF0 ObjectRef index ${refIdx} out of bounds (${this.amf0Objects.length})`,
            'PARSE_FAILED'
          );
        }
        return this.amf0Objects[refIdx];
      }
      case 0x08: {
        // ECMAArray
        const associativeCount = this.readU32BE();
        this.ensureCount(associativeCount, 'AMF0 ECMAArray');
        const obj: Record<string, unknown> = {};
        this.pushAmf0Object(obj);
        this.wireMeta.amf0ObjectKinds.set(obj, { kind: 'ecmaArray', associativeCount });
        this.readAmf0Properties(obj, path, depth);
        return obj;
      }
      case 0x0a: {
        // StrictArray
        const count = this.readU32BE();
        this.ensureCount(count, 'AMF0 StrictArray');
        const arr: unknown[] = [];
        this.pushAmf0Object(arr);
        this.wireMeta.amf0ObjectKinds.set(arr, { kind: 'strictArray' });
        for (let i = 0; i < count; i++) {
          arr.push(this.readAmf0Value(makeChildPath(path, String(i)), depth + 1));
        }
        return arr;
      }
      case 0x0b: {
        // Date
        const ms = this.readDoubleBE();
        const timezone = this.readI16BE();
        const date = new Date(ms);
        this.wireMeta.amf0DateTimezones.set(date, timezone);
        this.wireMeta.datePaths.set(path, { marker: 'amf0', timezone });
        return date;
      }
      case 0x0c: {
        // LongString
        const len = this.readU32BE();
        return this.readUtf8(len, 'AMF0 LongString');
      }
      case 0x0f: {
        // XMLDocument
        const len = this.readU32BE();
        this.ensureBytes(len, 'AMF0 XMLDocument');
        const bytes = Buffer.from(this.buf.subarray(this.offset, this.offset + len));
        this.offset += len;
        const opaque: Record<string, unknown> = {};
        this.wireMeta.opaqueValues.set(opaque, { kind: 'amf0Xml', bytes });
        return opaque;
      }
      case 0x10: {
        // TypedObject
        const className = this.readAmf0String();
        const obj: Record<string, unknown> = {};
        this.pushAmf0Object(obj);
        this.wireMeta.amf0ObjectKinds.set(obj, { kind: 'typedObject', className });
        this.readAmf0Properties(obj, path, depth);
        return obj;
      }
      case 0x11: {
        // AVMPlusObject (AMF3 Switch)
        this.wireMeta.amf3SwitchPaths.add(path);
        return this.readAmf3Value(path, depth + 1);
      }
      default:
        throw new SaveCodecError(
          `Unsupported or invalid AMF0 type marker: 0x${marker.toString(16)}`,
          'PARSE_FAILED'
        );
    }
  }

  private readAmf3String(): string {
    const u29 = this.readU29();
    if ((u29 & 1) === 0) {
      const idx = u29 >>> 1;
      if (idx >= this.amf3Strings.length) {
        throw new SaveCodecError(
          `AMF3 string reference index ${idx} out of bounds (${this.amf3Strings.length})`,
          'PARSE_FAILED'
        );
      }
      return this.amf3Strings[idx];
    }
    const byteLen = u29 >>> 1;
    if (byteLen === 0) {
      // Adobe AMF3 §1.3.1: empty string is never added to the string reference table
      return '';
    }
    const str = this.readUtf8(byteLen, 'AMF3 string');
    this.pushAmf3String(str);
    return str;
  }

  private readAmf3Value(path: string, depth: number): unknown {
    this.checkCancel();
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`AMF3 recursion depth exceeds limit (${MAX_DEPTH})`, 'PARSE_FAILED');
    }

    const marker = this.readU8();
    switch (marker) {
      case 0x00: // Undefined
        return undefined;
      case 0x01: // Null
        return null;
      case 0x02: // False
        return false;
      case 0x03: // True
        return true;
      case 0x04: {
        // Int29
        const u29 = this.readU29();
        const val = (u29 & 0x10000000) !== 0 ? u29 | ~0x1fffffff : u29;
        this.wireMeta.numberKinds.set(path, 'int29');
        return val;
      }
      case 0x05: {
        // Double
        const val = this.readDoubleBE();
        this.wireMeta.numberKinds.set(path, 'double');
        return val;
      }
      case 0x06: // String
        return this.readAmf3String();
      case 0x07: // XMLDoc (legacy)
      case 0x0b: {
        // XML (E4X)
        const u29 = this.readU29();
        if ((u29 & 1) === 0) {
          const idx = u29 >>> 1;
          if (idx >= this.amf3Objects.length) {
            throw new SaveCodecError(
              `AMF3 XML object reference index ${idx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          return this.amf3Objects[idx];
        }
        const byteLen = u29 >>> 1;
        this.ensureBytes(byteLen, 'AMF3 XML');
        const bytes = Buffer.from(this.buf.subarray(this.offset, this.offset + byteLen));
        this.offset += byteLen;
        const opaque: Record<string, unknown> = {};
        this.pushAmf3Object(opaque);
        this.wireMeta.opaqueValues.set(opaque, { kind: 'xml', marker, bytes });
        return opaque;
      }
      case 0x08: {
        // Date
        const u29 = this.readU29();
        if ((u29 & 1) === 0) {
          const idx = u29 >>> 1;
          if (idx >= this.amf3Objects.length) {
            throw new SaveCodecError(
              `AMF3 Date object reference index ${idx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          const refDate = this.amf3Objects[idx];
          this.wireMeta.datePaths.set(path, { marker: 'amf3' });
          return refDate;
        }
        const ms = this.readDoubleBE();
        const date = new Date(ms);
        this.pushAmf3Object(date);
        this.wireMeta.datePaths.set(path, { marker: 'amf3' });
        return date;
      }
      case 0x09: {
        // Array
        const u29 = this.readU29();
        if ((u29 & 1) === 0) {
          const idx = u29 >>> 1;
          if (idx >= this.amf3Objects.length) {
            throw new SaveCodecError(
              `AMF3 Array object reference index ${idx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          return this.amf3Objects[idx];
        }
        const denseCount = u29 >>> 1;
        this.ensureCount(denseCount, 'AMF3 Array denseCount');
        const arr: unknown[] = [];
        this.pushAmf3Object(arr);

        const associativeKeys: string[] = [];
        while (true) {
          this.checkCancel();
          const key = this.readAmf3String();
          if (key === '') break;
          if (isDangerousKey(key) || key === 'length') {
            throw new SaveCodecError(`Disallowed AMF3 Array associative key: ${key}`, 'PARSE_FAILED');
          }
          if (/^(0|[1-9]\d*)$/.test(key)) {
            const idx = Number(key);
            if (idx > MAX_SPARSE_ARRAY_INDEX) {
              throw new SaveCodecError(
                `AMF3 Array associative index exceeds safe limit: ${key}`,
                'PARSE_FAILED'
              );
            }
          }
          const val = this.readAmf3Value(makeChildPath(path, key), depth + 1);
          associativeKeys.push(key);
          Object.defineProperty(arr, key, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }

        this.wireMeta.arrayKinds.set(arr, { denseCount, associativeKeys });

        for (let i = 0; i < denseCount; i++) {
          const val = this.readAmf3Value(makeChildPath(path, String(i)), depth + 1);
          arr[i] = val;
        }

        return arr;
      }
      case 0x0a: {
        // Object
        const u29 = this.readU29();
        if ((u29 & 1) === 0) {
          const idx = u29 >>> 1;
          if (idx >= this.amf3Objects.length) {
            throw new SaveCodecError(
              `AMF3 Object reference index ${idx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          return this.amf3Objects[idx];
        }

        let trait: FlashSolTraitInfo;
        if ((u29 & 2) === 0) {
          const traitIdx = u29 >>> 2;
          if (traitIdx >= this.amf3Traits.length) {
            throw new SaveCodecError(
              `AMF3 trait reference index ${traitIdx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          trait = this.amf3Traits[traitIdx];
        } else {
          const isExternalizable = (u29 & 4) !== 0;
          const isDynamic = (u29 & 8) !== 0;
          const sealedCount = u29 >>> 4;
          this.ensureCount(sealedCount, 'AMF3 Object trait sealedCount');
          const className = this.readAmf3String();
          const sealedNames: string[] = [];
          for (let i = 0; i < sealedCount; i++) {
            const propName = this.readAmf3String();
            if (isDangerousKey(propName)) {
              throw new SaveCodecError(
                `Disallowed AMF3 sealed property key: ${propName}`,
                'PARSE_FAILED'
              );
            }
            sealedNames.push(propName);
          }
          trait = { className, isDynamic, isExternalizable, sealedNames };
          this.pushAmf3Trait(trait);
        }

        if (trait.isExternalizable) {
          const opaque: Record<string, unknown> = {};
          this.pushAmf3Object(opaque);
          if (
            trait.className === 'flex.messaging.io.ArrayCollection' ||
            trait.className === 'flex.messaging.io.ArrayList' ||
            trait.className === 'flex.messaging.io.ObjectProxy'
          ) {
            const wrappedValue = this.readAmf3Value(makeChildPath(path, '$external'), depth + 1);
            this.wireMeta.opaqueValues.set(opaque, {
              kind: 'externalizable',
              className: trait.className,
              wrappedValue,
            });
          } else {
            // Unknown IExternalizable has no length prefix in AMF3; capture opaque bytes up to LSO slot trailer if present
            const endOffset =
              this.buf.length > this.offset && this.buf[this.buf.length - 1] === 0x00
                ? this.buf.length - 1
                : this.buf.length;
            const rawBytes = Buffer.from(this.buf.subarray(this.offset, endOffset));
            this.offset = endOffset;
            this.wireMeta.opaqueValues.set(opaque, {
              kind: 'externalizable',
              className: trait.className,
              rawBytes,
            });
          }
          return opaque;
        }

        const obj: Record<string, unknown> = {};
        this.pushAmf3Object(obj);
        this.wireMeta.traits.set(obj, trait);

        for (const propName of trait.sealedNames) {
          const val = this.readAmf3Value(makeChildPath(path, propName), depth + 1);
          Object.defineProperty(obj, propName, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }

        if (trait.isDynamic) {
          while (true) {
            this.checkCancel();
            const key = this.readAmf3String();
            if (key === '') break;
            if (isDangerousKey(key)) {
              throw new SaveCodecError(
                `Disallowed AMF3 dynamic object key: ${key}`,
                'PARSE_FAILED'
              );
            }
            const val = this.readAmf3Value(makeChildPath(path, key), depth + 1);
            Object.defineProperty(obj, key, {
              value: val,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
        }

        return obj;
      }
      case 0x0c: {
        // ByteArray
        const u29 = this.readU29();
        if ((u29 & 1) === 0) {
          const idx = u29 >>> 1;
          if (idx >= this.amf3Objects.length) {
            throw new SaveCodecError(
              `AMF3 ByteArray object reference index ${idx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          return this.amf3Objects[idx];
        }
        const byteLen = u29 >>> 1;
        this.ensureBytes(byteLen, 'AMF3 ByteArray');
        const bytes = Buffer.from(this.buf.subarray(this.offset, this.offset + byteLen));
        this.offset += byteLen;
        const opaque: Record<string, unknown> = {};
        this.pushAmf3Object(opaque);
        this.wireMeta.opaqueValues.set(opaque, { kind: 'byteArray', marker: 0x0c, bytes });
        return opaque;
      }
      case 0x0d: // Vector.<int>
      case 0x0e: // Vector.<uint>
      case 0x0f: // Vector.<Number>
      case 0x10: {
        // Vector.<Object>
        const u29 = this.readU29();
        if ((u29 & 1) === 0) {
          const idx = u29 >>> 1;
          if (idx >= this.amf3Objects.length) {
            throw new SaveCodecError(
              `AMF3 Vector object reference index ${idx} out of bounds`,
              'PARSE_FAILED'
            );
          }
          return this.amf3Objects[idx];
        }
        const count = u29 >>> 1;
        this.ensureCount(count, 'AMF3 Vector');
        const fixed = this.readU8() !== 0;
        const typeName = marker === 0x10 ? this.readAmf3String() : undefined;
        const items: unknown[] = [];
        const opaque: Record<string, unknown> = {};
        this.pushAmf3Object(opaque);
        this.wireMeta.opaqueValues.set(opaque, {
          kind: 'vector',
          marker,
          fixed,
          typeName,
          items,
        });

        if (marker === 0x0d) {
          this.ensureBytes(count * 4, 'AMF3 Vector.<int>');
          for (let i = 0; i < count; i++) items.push(this.readI32BE());
        } else if (marker === 0x0e) {
          this.ensureBytes(count * 4, 'AMF3 Vector.<uint>');
          for (let i = 0; i < count; i++) items.push(this.readU32BE());
        } else if (marker === 0x0f) {
          this.ensureBytes(count * 8, 'AMF3 Vector.<Number>');
          for (let i = 0; i < count; i++) items.push(this.readDoubleBE());
        } else {
          for (let i = 0; i < count; i++) {
            items.push(this.readAmf3Value(makeChildPath(path, String(i)), depth + 1));
          }
        }

        return opaque;
      }
      default:
        throw new SaveCodecError(
          `Unsupported or invalid AMF3 type marker: 0x${marker.toString(16)}`,
          'PARSE_FAILED'
        );
    }
  }
}

class LsoWriter {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  private readonly maxBytes: number | undefined;
  private readonly context?: SaveCodecContext;
  private readonly wireMeta?: FlashSolWireMeta;
  private readonly amf0Objects = new Map<object, number>();
  private readonly amf3Strings = new Map<string, number>();
  private readonly amf3Traits = new Map<string, number>();
  private readonly amf3Objects = new Map<object, number>();
  private readonly activeStack = new WeakSet<object>();

  constructor(
    maxBytes: number | undefined,
    wireMeta?: FlashSolWireMeta,
    context?: SaveCodecContext
  ) {
    this.maxBytes = maxBytes;
    this.wireMeta = wireMeta;
    this.context = context;
  }

  private checkCancel(): void {
    if (this.context?.options?.shouldCancel?.()) {
      throw new SaveCodecError('Flash .sol encoding cancelled by user', 'PARSE_FAILED');
    }
  }

  private pushChunk(chunk: Buffer): void {
    if (this.maxBytes !== undefined && this.totalBytes + chunk.length > this.maxBytes) {
      throw new SaveCodecError(
        formatSaveTooLargeCodecMessage(
          this.totalBytes + chunk.length,
          this.maxBytes,
          'Encoded Flash .sol save'
        ),
        'DECOMPRESSION_FAILED'
      );
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  private writeU8(val: number): void {
    const b = Buffer.allocUnsafe(1);
    b[0] = val & 0xff;
    this.pushChunk(b);
  }

  private writeU16BE(val: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(val, 0);
    this.pushChunk(b);
  }

  private writeI16BE(val: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16BE(val, 0);
    this.pushChunk(b);
  }

  private writeU32BE(val: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(val >>> 0, 0);
    this.pushChunk(b);
  }

  private writeI32BE(val: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(val | 0, 0);
    this.pushChunk(b);
  }

  private writeDoubleBE(val: number): void {
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleBE(val, 0);
    this.pushChunk(b);
  }

  private writeU29(val: number): void {
    const v = val >>> 0;
    if (v < 0x80) {
      this.writeU8(v);
    } else if (v < 0x4000) {
      this.pushChunk(Buffer.from([(v >> 7) | 0x80, v & 0x7f]));
    } else if (v < 0x200000) {
      this.pushChunk(Buffer.from([(v >> 14) | 0x80, ((v >> 7) | 0x80) & 0xff, v & 0x7f]));
    } else {
      this.pushChunk(
        Buffer.from([
          (v >> 22) | 0x80,
          ((v >> 15) | 0x80) & 0xff,
          ((v >> 8) | 0x80) & 0xff,
          v & 0xff,
        ])
      );
    }
  }

  private writeAmf0ShortString(str: string, label: string): void {
    const strBuf = Buffer.from(str, 'utf8');
    if (strBuf.length > AMF0_MAX_STRING_BYTES) {
      throw new SaveCodecError(
        `${label} exceeds AMF0 65535-byte UTF-8 limit (${strBuf.length} bytes)`,
        'PARSE_FAILED'
      );
    }
    this.writeU16BE(strBuf.length);
    if (strBuf.length > 0) this.pushChunk(strBuf);
  }

  private writeAmf3String(str: string): void {
    if (str === '') {
      // Adobe AMF3 §1.3.1: empty string is never added to the string reference table
      this.writeU29(0x01);
      return;
    }
    const existing = this.amf3Strings.get(str);
    if (existing !== undefined) {
      this.writeU29(existing << 1);
      return;
    }
    if (this.amf3Strings.size >= MAX_REF_TABLE_SIZE) {
      throw new SaveCodecError('AMF3 string reference table limit exceeded', 'PARSE_FAILED');
    }
    this.amf3Strings.set(str, this.amf3Strings.size);
    const strBuf = Buffer.from(str, 'utf8');
    this.writeU29((strBuf.length << 1) | 1);
    this.pushChunk(strBuf);
  }

  private validateOwnKeys(obj: object): string[] {
    const keys = Object.keys(obj);
    for (const key of keys) {
      if (isDangerousKey(key)) {
        throw new SaveCodecError(`Disallowed dangerous object key: ${key}`, 'PARSE_FAILED');
      }
    }
    return keys;
  }

  encodeRoot(root: Record<string, unknown>, amfVersion: 0 | 3, soName: string): Buffer {
    const soNameBuf = Buffer.from(soName, 'utf8');
    if (soNameBuf.length > AMF0_MAX_STRING_BYTES) {
      throw new SaveCodecError(
        `LSO soName exceeds 65535-byte UTF-8 limit (${soNameBuf.length} bytes)`,
        'PARSE_FAILED'
      );
    }

    const keys = this.validateOwnKeys(root);
    const isAmf3 = amfVersion === 3;

    this.activeStack.add(root);
    try {
      for (const key of keys) {
        if (RESERVED_ROOT_KEYS.has(key)) continue;
        this.checkCancel();
        if (isAmf3) {
          this.writeAmf3String(key);
          this.writeAmf3Value(root[key], makeChildPath('', key), 0);
        } else {
          this.writeAmf0ShortString(key, 'AMF0 root property name');
          this.writeAmf0Value(root[key], makeChildPath('', key), 0);
        }
        this.writeU8(0x00);
      }
    } finally {
      this.activeStack.delete(root);
    }

    const headerPadding = this.wireMeta?.headerPadding ?? LSO_DEFAULT_PADDING;
    const headerLen = 2 + 4 + 4 + headerPadding.length + 2 + soNameBuf.length + 4;
    const totalLength = headerLen + this.totalBytes;

    if (this.maxBytes !== undefined && totalLength > this.maxBytes) {
      throw new SaveCodecError(
        formatSaveTooLargeCodecMessage(totalLength, this.maxBytes, 'Encoded Flash .sol save'),
        'DECOMPRESSION_FAILED'
      );
    }

    const header = Buffer.allocUnsafe(headerLen);
    let pos = 0;
    header.writeUInt16BE(LSO_MAGIC, pos);
    pos += 2;
    header.writeUInt32BE(totalLength - 6, pos);
    pos += 4;
    header.write('TCSO', pos, 4, 'ascii');
    pos += 4;
    headerPadding.copy(header, pos);
    pos += headerPadding.length;
    header.writeUInt16BE(soNameBuf.length, pos);
    pos += 2;
    soNameBuf.copy(header, pos);
    pos += soNameBuf.length;
    header.writeUInt32BE(amfVersion, pos);

    return Buffer.concat([header, ...this.chunks], totalLength);
  }

  private writeAmf0Value(val: unknown, path: string, depth: number): void {
    this.checkCancel();
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`AMF0 recursion depth exceeds limit (${MAX_DEPTH})`, 'PARSE_FAILED');
    }

    if (this.wireMeta?.amf3SwitchPaths.has(path)) {
      this.writeU8(0x11);
      this.writeAmf3Value(val, path, depth + 1);
      return;
    }

    if (val === undefined) {
      this.writeU8(0x06);
      return;
    }
    if (val === null) {
      this.writeU8(0x05);
      return;
    }
    if (typeof val === 'boolean') {
      this.writeU8(0x01);
      this.writeU8(val ? 0x01 : 0x00);
      return;
    }
    if (typeof val === 'number') {
      this.writeU8(0x00);
      this.writeDoubleBE(val);
      return;
    }
    if (typeof val === 'string') {
      const strBuf = Buffer.from(val, 'utf8');
      if (strBuf.length > AMF0_MAX_STRING_BYTES) {
        this.writeU8(0x0c);
        this.writeU32BE(strBuf.length);
        this.pushChunk(strBuf);
      } else {
        this.writeU8(0x02);
        this.writeU16BE(strBuf.length);
        if (strBuf.length > 0) this.pushChunk(strBuf);
      }
      return;
    }
    if (val instanceof Date) {
      this.writeU8(0x0b);
      this.writeDoubleBE(val.getTime());
      const tz =
        this.wireMeta?.amf0DateTimezones.get(val) ??
        this.wireMeta?.datePaths.get(path)?.timezone ??
        0;
      this.writeI16BE(tz);
      return;
    }
    if (typeof val === 'object') {
      const opaque = this.wireMeta?.opaqueValues.get(val);
      if (opaque?.kind === 'amf0Xml') {
        this.writeU8(0x0f);
        this.writeU32BE(opaque.bytes.length);
        this.pushChunk(opaque.bytes);
        return;
      }

      if (this.activeStack.has(val)) {
        throw new SaveCodecError(
          'Cyclic object reference detected during Flash .sol encoding',
          'PARSE_FAILED'
        );
      }

      const existingRef = this.amf0Objects.get(val);
      if (existingRef !== undefined) {
        this.writeU8(0x07);
        this.writeU16BE(existingRef);
        return;
      }

      if (this.amf0Objects.size >= MAX_REF_TABLE_SIZE) {
        throw new SaveCodecError('AMF0 object reference table limit exceeded', 'PARSE_FAILED');
      }
      this.amf0Objects.set(val, this.amf0Objects.size);
      this.activeStack.add(val);

      try {
        if (Array.isArray(val)) {
          this.validateOwnKeys(val);
          const safeMaxLen = Math.min(
            MAX_SPARSE_ARRAY_INDEX,
            this.maxBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES
          );
          if (val.length > safeMaxLen) {
            throw new SaveCodecError(
              `Array length (${val.length}) exceeds safe limit during Flash .sol encoding`,
              'PARSE_FAILED'
            );
          }
          this.writeU8(0x0a);
          this.writeU32BE(val.length);
          for (let i = 0; i < val.length; i++) {
            this.checkCancel();
            this.writeAmf0Value(val[i], makeChildPath(path, String(i)), depth + 1);
          }
          return;
        }

        if (!isPlainRecord(val)) {
          throw new SaveCodecError('Unsupported non-plain object in AMF0 encode', 'PARSE_FAILED');
        }

        const keys = this.validateOwnKeys(val);
        const objMeta = this.wireMeta?.amf0ObjectKinds.get(val);
        if (objMeta?.kind === 'ecmaArray') {
          this.writeU8(0x08);
          this.writeU32BE(objMeta.associativeCount ?? keys.length);
        } else if (objMeta?.kind === 'typedObject') {
          this.writeU8(0x10);
          this.writeAmf0ShortString(objMeta.className ?? '', 'AMF0 TypedObject className');
        } else {
          this.writeU8(0x03);
        }

        for (const key of keys) {
          this.writeAmf0ShortString(key, 'AMF0 object property name');
          this.writeAmf0Value(val[key], makeChildPath(path, key), depth + 1);
        }
        this.pushChunk(Buffer.from([0x00, 0x00, 0x09]));
        return;
      } finally {
        this.activeStack.delete(val);
      }
    }

    throw new SaveCodecError(`Unsupported value type in AMF0 encode: ${typeof val}`, 'PARSE_FAILED');
  }

  private writeAmf3Value(val: unknown, path: string, depth: number): void {
    this.checkCancel();
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`AMF3 recursion depth exceeds limit (${MAX_DEPTH})`, 'PARSE_FAILED');
    }

    if (val === undefined) {
      this.writeU8(0x00);
      return;
    }
    if (val === null) {
      this.writeU8(0x01);
      return;
    }
    if (val === false) {
      this.writeU8(0x02);
      return;
    }
    if (val === true) {
      this.writeU8(0x03);
      return;
    }
    if (typeof val === 'number') {
      const recordedKind = this.wireMeta?.numberKinds.get(path);
      if (
        recordedKind !== 'double' &&
        Number.isInteger(val) &&
        !Object.is(val, -0) &&
        val >= INT29_MIN &&
        val <= INT29_MAX
      ) {
        this.writeU8(0x04);
        this.writeU29(val & 0x1fffffff);
      } else {
        this.writeU8(0x05);
        this.writeDoubleBE(val);
      }
      return;
    }
    if (typeof val === 'string') {
      this.writeU8(0x06);
      this.writeAmf3String(val);
      return;
    }
    if (val instanceof Date) {
      const existingRef = this.amf3Objects.get(val);
      if (existingRef !== undefined) {
        this.writeU8(0x08);
        this.writeU29(existingRef << 1);
        return;
      }
      if (this.amf3Objects.size >= MAX_REF_TABLE_SIZE) {
        throw new SaveCodecError('AMF3 object reference table limit exceeded', 'PARSE_FAILED');
      }
      this.amf3Objects.set(val, this.amf3Objects.size);
      this.writeU8(0x08);
      this.writeU29(0x01);
      this.writeDoubleBE(val.getTime());
      return;
    }
    if (typeof val === 'object') {
      if (this.activeStack.has(val)) {
        throw new SaveCodecError(
          'Cyclic object reference detected during Flash .sol encoding',
          'PARSE_FAILED'
        );
      }

      const opaque = this.wireMeta?.opaqueValues.get(val);
      const existingRef = this.amf3Objects.get(val);
      if (existingRef !== undefined) {
        if (Array.isArray(val)) {
          this.writeU8(0x09);
        } else if (opaque) {
          if (opaque.kind === 'byteArray') this.writeU8(0x0c);
          else if (opaque.kind === 'xml') this.writeU8(opaque.marker);
          else if (opaque.kind === 'vector') this.writeU8(opaque.marker);
          else this.writeU8(0x0a);
        } else {
          this.writeU8(0x0a);
        }
        this.writeU29(existingRef << 1);
        return;
      }

      if (this.amf3Objects.size >= MAX_REF_TABLE_SIZE) {
        throw new SaveCodecError('AMF3 object reference table limit exceeded', 'PARSE_FAILED');
      }
      this.amf3Objects.set(val, this.amf3Objects.size);
      this.activeStack.add(val);

      try {
        if (opaque) {
          this.writeAmf3Opaque(opaque, path, depth);
          return;
        }

        if (Array.isArray(val)) {
          this.writeAmf3Array(val, path, depth);
          return;
        }

        if (!isPlainRecord(val)) {
          throw new SaveCodecError('Unsupported non-plain object in AMF3 encode', 'PARSE_FAILED');
        }

        this.writeAmf3PlainObject(val, path, depth);
        return;
      } finally {
        this.activeStack.delete(val);
      }
    }

    throw new SaveCodecError(`Unsupported value type in AMF3 encode: ${typeof val}`, 'PARSE_FAILED');
  }

  private writeAmf3Opaque(opaque: FlashSolOpaqueValue, path: string, depth: number): void {
    switch (opaque.kind) {
      case 'byteArray':
        this.writeU8(0x0c);
        this.writeU29((opaque.bytes.length << 1) | 1);
        if (opaque.bytes.length > 0) this.pushChunk(opaque.bytes);
        return;
      case 'xml':
        this.writeU8(opaque.marker);
        this.writeU29((opaque.bytes.length << 1) | 1);
        if (opaque.bytes.length > 0) this.pushChunk(opaque.bytes);
        return;
      case 'vector':
        this.writeU8(opaque.marker);
        this.writeU29((opaque.items.length << 1) | 1);
        this.writeU8(opaque.fixed ? 0x01 : 0x00);
        if (opaque.marker === 0x10) {
          this.writeAmf3String(opaque.typeName ?? '*');
        }
        if (opaque.marker === 0x0d) {
          for (const item of opaque.items) this.writeI32BE(Number(item));
        } else if (opaque.marker === 0x0e) {
          for (const item of opaque.items) this.writeU32BE(Number(item));
        } else if (opaque.marker === 0x0f) {
          for (const item of opaque.items) this.writeDoubleBE(Number(item));
        } else {
          for (let i = 0; i < opaque.items.length; i++) {
            this.writeAmf3Value(opaque.items[i], makeChildPath(path, String(i)), depth + 1);
          }
        }
        return;
      case 'externalizable': {
        const traitKey = JSON.stringify([opaque.className, false, true, []]);
        const traitIdx = this.amf3Traits.get(traitKey);
        this.writeU8(0x0a);
        if (traitIdx !== undefined) {
          this.writeU29((traitIdx << 2) | 1);
        } else {
          if (this.amf3Traits.size >= MAX_REF_TABLE_SIZE) {
            throw new SaveCodecError('AMF3 trait reference table limit exceeded', 'PARSE_FAILED');
          }
          this.amf3Traits.set(traitKey, this.amf3Traits.size);
          this.writeU29(0x07); // externalizable (bit 2 = 1) + inline trait (bits 0,1 = 1)
          this.writeAmf3String(opaque.className);
        }
        if (opaque.rawBytes !== undefined) {
          if (opaque.rawBytes.length > 0) this.pushChunk(opaque.rawBytes);
        } else {
          this.writeAmf3Value(opaque.wrappedValue, makeChildPath(path, '$external'), depth + 1);
        }
        return;
      }
      case 'amf0Xml':
        throw new SaveCodecError('AMF0 XMLDocument cannot be encoded in AMF3 mode', 'PARSE_FAILED');
    }
  }

  private writeAmf3Array(arr: unknown[], path: string, depth: number): void {
    const ownKeys = this.validateOwnKeys(arr);
    const arrMeta = this.wireMeta?.arrayKinds.get(arr);

    if (arrMeta) {
      const denseCount = arrMeta.denseCount;
      this.writeU8(0x09);
      this.writeU29((denseCount << 1) | 1);

      const emittedAssoc = new Set<string>();
      for (const k of arrMeta.associativeKeys) {
        if (Object.hasOwn(arr, k) && k !== 'length') {
          this.checkCancel();
          emittedAssoc.add(k);
          this.writeAmf3String(k);
          this.writeAmf3Value((arr as unknown as Record<string, unknown>)[k], makeChildPath(path, k), depth + 1);
        }
      }

      for (const k of ownKeys) {
        if (k === 'length' || emittedAssoc.has(k)) continue;
        if (isCanonicalArrayIndex(k)) {
          const idx = Number(k);
          if (idx >= 0 && idx < denseCount) continue;
        }
        this.checkCancel();
        this.writeAmf3String(k);
        this.writeAmf3Value((arr as unknown as Record<string, unknown>)[k], makeChildPath(path, k), depth + 1);
      }

      this.writeAmf3String('');

      for (let i = 0; i < denseCount; i++) {
        this.checkCancel();
        this.writeAmf3Value(arr[i], makeChildPath(path, String(i)), depth + 1);
      }
      return;
    }

    const safeMaxLen = Math.min(
      MAX_SPARSE_ARRAY_INDEX,
      this.maxBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES
    );
    if (arr.length > safeMaxLen) {
      throw new SaveCodecError(
        `Array length (${arr.length}) exceeds safe limit during Flash .sol encoding`,
        'PARSE_FAILED'
      );
    }

    this.writeU8(0x09);
    this.writeU29((arr.length << 1) | 1);

    for (const k of ownKeys) {
      if (k === 'length') continue;
      if (isCanonicalArrayIndex(k)) {
        const idx = Number(k);
        if (idx >= 0 && idx < arr.length) continue;
      }
      this.checkCancel();
      this.writeAmf3String(k);
      this.writeAmf3Value((arr as unknown as Record<string, unknown>)[k], makeChildPath(path, k), depth + 1);
    }

    this.writeAmf3String('');

    for (let i = 0; i < arr.length; i++) {
      this.checkCancel();
      this.writeAmf3Value(arr[i], makeChildPath(path, String(i)), depth + 1);
    }
  }

  private writeAmf3PlainObject(
    obj: Record<string, unknown>,
    path: string,
    depth: number
  ): void {
    const keys = this.validateOwnKeys(obj);
    const trait: FlashSolTraitInfo = this.wireMeta?.traits.get(obj) ?? {
      className: '',
      isDynamic: true,
      isExternalizable: false,
      sealedNames: [],
    };

    const traitKey = JSON.stringify([
      trait.className,
      trait.isDynamic,
      trait.isExternalizable,
      trait.sealedNames,
    ]);
    const traitIdx = this.amf3Traits.get(traitKey);
    this.writeU8(0x0a);

    if (traitIdx !== undefined) {
      this.writeU29((traitIdx << 2) | 1);
    } else {
      if (this.amf3Traits.size >= MAX_REF_TABLE_SIZE) {
        throw new SaveCodecError('AMF3 trait reference table limit exceeded', 'PARSE_FAILED');
      }
      this.amf3Traits.set(traitKey, this.amf3Traits.size);
      const flags =
        (trait.sealedNames.length << 4) |
        (trait.isDynamic ? 0x08 : 0) |
        (trait.isExternalizable ? 0x04 : 0) |
        0x03;
      this.writeU29(flags);
      this.writeAmf3String(trait.className);
      for (const propName of trait.sealedNames) {
        this.writeAmf3String(propName);
      }
    }

    for (const propName of trait.sealedNames) {
      this.writeAmf3Value(obj[propName], makeChildPath(path, propName), depth + 1);
    }

    if (trait.isDynamic) {
      const sealedSet = new Set(trait.sealedNames);
      for (const key of keys) {
        if (sealedSet.has(key)) continue;
        this.writeAmf3String(key);
        this.writeAmf3Value(obj[key], makeChildPath(path, key), depth + 1);
      }
      this.writeAmf3String('');
    }
  }
}

export class FlashSolSaveCodec {
  static sniff(rawBuffer?: Buffer): boolean {
    if (!rawBuffer || !Buffer.isBuffer(rawBuffer) || rawBuffer.length < 10) {
      return false;
    }
    return (
      rawBuffer[0] === 0x00 &&
      rawBuffer[1] === 0xbf &&
      rawBuffer[6] === 0x54 && // 'T'
      rawBuffer[7] === 0x43 && // 'C'
      rawBuffer[8] === 0x53 && // 'S'
      rawBuffer[9] === 0x4f // 'O'
    );
  }

  static decode(rawData: Buffer, context?: SaveCodecContext): Record<string, unknown> {
    const safeFileName = getBaseName(context?.fileName);
    try {
      if (!rawData || !Buffer.isBuffer(rawData)) {
        throw new SaveCodecError('Invalid Flash .sol buffer', 'PARSE_FAILED');
      }

      const maxBytes = resolveMaxDecompressedBytes(context?.options);
      if (maxBytes !== undefined && rawData.length > maxBytes) {
        throw new SaveCodecError(
          formatSaveTooLargeCodecMessage(rawData.length, maxBytes, 'Flash .sol save payload'),
          'DECOMPRESSION_FAILED'
        );
      }

      if (rawData.length < LSO_HEADER_MIN_BYTES) {
        throw new SaveCodecError(
          `Truncated LSO header (${rawData.length} bytes, minimum ${LSO_HEADER_MIN_BYTES})`,
          'PARSE_FAILED'
        );
      }

      if (rawData.readUInt16BE(0) !== LSO_MAGIC) {
        throw new SaveCodecError('Invalid LSO magic header (expected 0x00BF)', 'PARSE_FAILED');
      }

      const payloadLength = rawData.readUInt32BE(2);
      if (6 + payloadLength !== rawData.length) {
        throw new SaveCodecError(
          `LSO payload length mismatch: expected ${6 + payloadLength} bytes, got ${rawData.length}`,
          'PARSE_FAILED'
        );
      }

      if (rawData.toString('ascii', 6, 10) !== 'TCSO') {
        throw new SaveCodecError('Invalid LSO signature (expected TCSO)', 'PARSE_FAILED');
      }

      const headerPadding = Buffer.from(rawData.subarray(10, 16));
      const soNameLength = rawData.readUInt16BE(16);
      if (18 + soNameLength + 4 > rawData.length) {
        throw new SaveCodecError(
          'Truncated or out-of-bounds LSO soName/amfVersion header',
          'PARSE_FAILED'
        );
      }

      const soName = rawData.subarray(18, 18 + soNameLength).toString('utf8');
      const amfVersion = rawData.readUInt32BE(18 + soNameLength);
      if (amfVersion !== 0 && amfVersion !== 3) {
        throw new SaveCodecError(
          `Unsupported AMF version in LSO header: ${amfVersion}`,
          'PARSE_FAILED'
        );
      }

      const wireMeta = createEmptyWireMeta(amfVersion, soName);
      wireMeta.headerPadding = headerPadding;

      const reader = new LsoReader(rawData, wireMeta, context);
      const root = reader.decodeRoot(22 + soNameLength);

      Object.defineProperty(root, FLASH_SOL_WIRE_META, {
        value: wireMeta,
        writable: true,
        enumerable: true,
        configurable: true,
      });

      return root;
    } catch (err: unknown) {
      safeLog(context?.options?.logger, 'error', 'Failed to decode Flash .sol save', {
        fileName: safeFileName,
        error: err instanceof Error ? err.message : String(err),
      });
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        `Failed to decode Flash .sol save: ${err instanceof Error ? err.message : String(err)}`,
        'PARSE_FAILED',
        { cause: err }
      );
    }
  }

  static encode(data: unknown, context?: SaveCodecContext): Buffer {
    const safeFileName = getBaseName(context?.fileName);
    try {
      if (!isPlainRecord(data)) {
        throw new SaveCodecError('Flash .sol encode expects a plain non-array object', 'PARSE_FAILED');
      }

      const maxBytes = resolveMaxDecompressedBytes(context?.options);
      const wireMeta = (data as Record<symbol, unknown>)[FLASH_SOL_WIRE_META] as
        | FlashSolWireMeta
        | undefined;
      const amfVersion: 0 | 3 =
        wireMeta?.amfVersion === 0 || wireMeta?.amfVersion === 3 ? wireMeta.amfVersion : 3;
      const soName =
        typeof wireMeta?.soName === 'string'
          ? wireMeta.soName
          : deriveSoNameFromContext(context?.fileName);

      const writer = new LsoWriter(maxBytes, wireMeta, context);
      return writer.encodeRoot(data, amfVersion, soName);
    } catch (err: unknown) {
      safeLog(context?.options?.logger, 'error', 'Failed to encode Flash .sol save', {
        fileName: safeFileName,
        error: err instanceof Error ? err.message : String(err),
      });
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        `Failed to encode Flash .sol save: ${err instanceof Error ? err.message : String(err)}`,
        'PARSE_FAILED',
        { cause: err }
      );
    }
  }
}
