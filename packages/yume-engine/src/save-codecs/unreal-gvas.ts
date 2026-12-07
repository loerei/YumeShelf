import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { isDangerousKey, isPlainObject } from './sanitize.js';
import { safeLog } from './safe-log.js';
import type { SaveCodecContext, SaveCodecOptions } from '../types.js';

export const GVAS_WIRE_META = Symbol.for('yumeshelf.gvasWireMeta');

const GVAS_MAGIC = Buffer.from('GVAS', 'ascii');
const MAX_DEPTH = 128;
const MAX_NODES = 100_000;
const INT32_MIN = -2147483648;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const UINT64_MAX = 18446744073709551615n;

const TAG_FLAG_HAS_ARRAY_INDEX = 0x01;
const TAG_FLAG_HAS_PROPERTY_GUID = 0x02;
const TAG_FLAG_HAS_PROPERTY_EXTENSIONS = 0x04;
const TAG_FLAG_BOOL_TRUE = 0x10;

const SIGNED_INT64_REGEX = /^-?\d+$/;
const UNSIGNED_INT64_REGEX = /^\d+$/;

export interface GvasEngineVersion {
  major: number;
  minor: number;
  patch: number;
  changelist: number;
  branch: string;
  branchIsUtf16?: boolean;
}

export interface GvasCustomVersion {
  guid: Buffer;
  version: number;
}

export interface GvasPropertyTypeName {
  name: string;
  innerTypes: GvasPropertyTypeName[];
}

export interface GvasTextMeta {
  flags: number;
  historyType: number;
  hasCultureInvariantString?: number;
  namespace?: string;
  key?: string;
  sourceStringIsUtf16?: boolean;
}

export interface GvasSoftObjectMeta {
  hasPackageName: boolean;
}

export interface GvasArrayStructHeaderMeta {
  name: string;
  type: string;
  arrayIndex: number;
  structName: string;
  structGuid: Buffer;
  hasPropertyGuid: number;
  propertyGuid?: Buffer;
}

export interface GvasPropertyTagMeta {
  name: string;
  storageKey: string;
  type: string;
  arrayIndex: number;
  /** UE5.4+ complete type name tree */
  typeName?: GvasPropertyTypeName;
  /** UE5.4+ EPropertyTagFlags */
  flags?: number;
  /** UE5.4+ extension byte when TAG_FLAG_HAS_PROPERTY_EXTENSIONS is set */
  extensions?: number;
  /** Legacy v2 tag header metadata */
  structName?: string;
  structGuid?: Buffer;
  enumName?: string;
  innerType?: string;
  keyType?: string;
  valueType?: string;
  hasPropertyGuid?: number;
  propertyGuid?: Buffer;
  /** Value encoding hints for byte-for-byte lossless round-trip */
  isUtf16?: boolean;
  isEnumByte?: boolean;
  mathFloatSize?: 4 | 8;
  textMeta?: GvasTextMeta;
  softObjectMeta?: GvasSoftObjectMeta;
  structTags?: GvasPropertyTagMeta[];
  arrayStructHeader?: GvasArrayStructHeaderMeta;
  arrayElementTags?: GvasPropertyTagMeta[][];
  arrayElementUtf16?: boolean[];
  setNumElementsToRemove?: number;
  setElementUtf16?: boolean[];
  mapNumKeysToRemove?: number;
  mapKeyUtf16?: boolean[];
  mapValueUtf16?: boolean[];
  mapValueStructTags?: GvasPropertyTagMeta[][];
  isOpaque?: boolean;
}

export interface GvasWireMeta {
  saveGameFileVersion: number;
  packageVersionUE4: number;
  packageVersionUE5?: number;
  savedEngineVersion: GvasEngineVersion;
  customVersionFormat: number;
  customVersions: GvasCustomVersion[];
  saveGameClassName: string;
  saveGameClassNameIsUtf16?: boolean;
  isCompleteTypeName: boolean;
  rootSerializationControl?: number;
  tags: GvasPropertyTagMeta[];
  trailingBytes: Buffer;
}

export type UnrealGvasWireMeta = GvasWireMeta;

function extractCodecOptions(
  optionsOrContext?: SaveCodecOptions | SaveCodecContext
): SaveCodecOptions | undefined {
  if (!optionsOrContext) return undefined;
  if ('options' in optionsOrContext && optionsOrContext.options !== undefined) {
    return optionsOrContext.options;
  }
  return optionsOrContext as SaveCodecOptions;
}

interface OpaqueBlob {
  __rawBase64: string;
}

function isOpaqueBlob(val: unknown): val is OpaqueBlob {
  return (
    isPlainObject(val) &&
    typeof val.__rawBase64 === 'string' &&
    Object.keys(val).length === 1
  );
}

function formatGuid(buf: Buffer): string {
  return buf.toString('hex');
}

function parseGuid(str: string): Buffer {
  const cleaned = str.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(cleaned)) {
    throw new SaveCodecError(`Invalid GVAS Guid string: "${str}"`, 'PARSE_FAILED');
  }
  return Buffer.from(cleaned, 'hex');
}

function parseSignedInt64(val: unknown, label: string): bigint {
  if (typeof val !== 'string' || !SIGNED_INT64_REGEX.test(val)) {
    throw new SaveCodecError(
      `Invalid ${label} value: expected base-10 signed integer string`,
      'PARSE_FAILED'
    );
  }
  const n = BigInt(val);
  if (n < INT64_MIN || n > INT64_MAX) {
    throw new SaveCodecError(
      `${label} value out of signed 64-bit range: ${val}`,
      'PARSE_FAILED'
    );
  }
  return n;
}

function parseUnsignedInt64(val: unknown, label: string): bigint {
  if (typeof val !== 'string' || !UNSIGNED_INT64_REGEX.test(val)) {
    throw new SaveCodecError(
      `Invalid ${label} value: expected base-10 unsigned integer string`,
      'PARSE_FAILED'
    );
  }
  const n = BigInt(val);
  if (n < 0n || n > UINT64_MAX) {
    throw new SaveCodecError(
      `${label} value out of unsigned 64-bit range: ${val}`,
      'PARSE_FAILED'
    );
  }
  return n;
}

function minScalarByteFootprint(type: string): number {
  switch (type) {
    case 'BoolProperty':
    case 'Int8Property':
    case 'ByteProperty':
      return 1;
    case 'Int16Property':
    case 'UInt16Property':
      return 2;
    case 'IntProperty':
    case 'UInt32Property':
    case 'FloatProperty':
    case 'StrProperty':
    case 'NameProperty':
    case 'EnumProperty':
    case 'ObjectProperty':
      return 4;
    case 'Int64Property':
    case 'UInt64Property':
    case 'DoubleProperty':
    case 'DateTime':
      return 8;
    case 'Guid':
      return 16;
    default:
      return 1;
  }
}

class GvasBinaryReader {
  private readonly buf: Buffer;
  public offset = 0;
  private nodeCount = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  get length(): number {
    return this.buf.length;
  }

  remaining(endOffset: number = this.buf.length): number {
    return endOffset - this.offset;
  }

  ensureAvailable(bytes: number, endOffset: number = this.buf.length, context = 'GVAS read'): void {
    if (bytes < 0 || this.offset + bytes > endOffset) {
      throw new SaveCodecError(
        `Unexpected EOF during ${context}: needed ${bytes} bytes at offset ${this.offset} (limit ${endOffset})`,
        'PARSE_FAILED'
      );
    }
  }

  bumpNodes(count = 1): void {
    if (count < 0) {
      throw new SaveCodecError(`Negative GVAS node count: ${count}`, 'PARSE_FAILED');
    }
    this.nodeCount += count;
    if (this.nodeCount > MAX_NODES) {
      throw new SaveCodecError(
        `GVAS structure exceeds maximum node ceiling (${MAX_NODES})`,
        'PARSE_FAILED'
      );
    }
  }

  checkDepth(depth: number, context = 'GVAS nesting'): void {
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(
        `${context} exceeds maximum depth ceiling (${MAX_DEPTH})`,
        'PARSE_FAILED'
      );
    }
  }

  validateCount(
    count: number,
    minItemBytes: number,
    endOffset: number = this.buf.length,
    label = 'collection'
  ): void {
    if (count < 0) {
      throw new SaveCodecError(`Negative GVAS ${label} count: ${count}`, 'PARSE_FAILED');
    }
    if (count > MAX_NODES) {
      throw new SaveCodecError(
        `GVAS ${label} count ${count} exceeds maximum node ceiling (${MAX_NODES})`,
        'PARSE_FAILED'
      );
    }
    const avail = this.remaining(endOffset);
    if (minItemBytes > 0 && count * minItemBytes > avail) {
      throw new SaveCodecError(
        `GVAS ${label} count ${count} exceeds remaining buffer bytes (${avail})`,
        'PARSE_FAILED'
      );
    }
    this.bumpNodes(count);
  }

  readUInt8(endOffset: number = this.buf.length): number {
    this.ensureAvailable(1, endOffset, 'uint8');
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readInt8(endOffset: number = this.buf.length): number {
    this.ensureAvailable(1, endOffset, 'int8');
    const v = this.buf.readInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt16LE(endOffset: number = this.buf.length): number {
    this.ensureAvailable(2, endOffset, 'uint16');
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt16LE(endOffset: number = this.buf.length): number {
    this.ensureAvailable(2, endOffset, 'int16');
    const v = this.buf.readInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readUInt32LE(endOffset: number = this.buf.length): number {
    this.ensureAvailable(4, endOffset, 'uint32');
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  readInt32LE(endOffset: number = this.buf.length): number {
    this.ensureAvailable(4, endOffset, 'int32');
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  readBigInt64LE(endOffset: number = this.buf.length): bigint {
    this.ensureAvailable(8, endOffset, 'int64');
    const v = this.buf.readBigInt64LE(this.offset);
    this.offset += 8;
    return v;
  }

  readBigUInt64LE(endOffset: number = this.buf.length): bigint {
    this.ensureAvailable(8, endOffset, 'uint64');
    const v = this.buf.readBigUInt64LE(this.offset);
    this.offset += 8;
    return v;
  }

  readFloatLE(endOffset: number = this.buf.length): number {
    this.ensureAvailable(4, endOffset, 'float32');
    const v = this.buf.readFloatLE(this.offset);
    this.offset += 4;
    return v;
  }

  readDoubleLE(endOffset: number = this.buf.length): number {
    this.ensureAvailable(8, endOffset, 'float64');
    const v = this.buf.readDoubleLE(this.offset);
    this.offset += 8;
    return v;
  }

  readBytes(length: number, endOffset: number = this.buf.length): Buffer {
    this.ensureAvailable(length, endOffset, 'bytes');
    const slice = Buffer.from(this.buf.subarray(this.offset, this.offset + length));
    this.offset += length;
    return slice;
  }

  peekUInt8(endOffset: number = this.buf.length): number | undefined {
    if (this.offset >= endOffset) return undefined;
    return this.buf.readUInt8(this.offset);
  }

  readFString(endOffset: number = this.buf.length): { value: string; isUtf16: boolean } {
    const len = this.readInt32LE(endOffset);
    if (len === 0) {
      return { value: '', isUtf16: false };
    }
    if (len === INT32_MIN) {
      throw new SaveCodecError('Invalid FString length: INT32_MIN (-2147483648)', 'PARSE_FAILED');
    }
    const isUtf16 = len < 0;
    const byteLen = isUtf16 ? Math.abs(len) * 2 : len;
    if (byteLen > this.remaining(endOffset)) {
      throw new SaveCodecError(
        `FString byte length ${byteLen} exceeds remaining buffer (${this.remaining(endOffset)})`,
        'PARSE_FAILED'
      );
    }
    const raw = this.buf.subarray(this.offset, this.offset + byteLen);
    this.offset += byteLen;
    if (isUtf16) {
      const trimmed =
        raw.length >= 2 && raw[raw.length - 2] === 0 && raw[raw.length - 1] === 0
          ? raw.subarray(0, raw.length - 2)
          : raw;
      return { value: trimmed.toString('utf16le'), isUtf16: true };
    }
    const trimmed =
      raw.length >= 1 && raw[raw.length - 1] === 0 ? raw.subarray(0, raw.length - 1) : raw;
    return { value: trimmed.toString('utf8'), isUtf16: false };
  }

  readPropertyTypeName(depth: number, endOffset: number = this.buf.length): GvasPropertyTypeName {
    this.checkDepth(depth, 'FPropertyTypeName');
    this.bumpNodes(1);
    const { value: name } = this.readFString(endOffset);
    const numInner = this.readInt32LE(endOffset);
    this.validateCount(numInner, 8, endOffset, 'FPropertyTypeName innerTypes');
    const innerTypes: GvasPropertyTypeName[] = new Array(numInner);
    for (let i = 0; i < numInner; i++) {
      innerTypes[i] = this.readPropertyTypeName(depth + 1, endOffset);
    }
    return { name, innerTypes };
  }
}

class GvasBinaryWriter {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  private readonly maxBytes?: number;

  constructor(maxBytes?: number) {
    this.maxBytes = maxBytes;
  }

  private push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    if (this.maxBytes !== undefined && this.totalBytes > this.maxBytes) {
      throw new SaveCodecError(
        formatSaveTooLargeCodecMessage(this.totalBytes, this.maxBytes, 'GVAS save'),
        'PARSE_FAILED'
      );
    }
    this.chunks.push(chunk);
  }

  writeBytes(buf: Buffer): void {
    if (buf.length > 0) {
      this.push(buf);
    }
  }

  writeUInt8(val: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(val & 0xff, 0);
    this.push(b);
  }

  writeInt8(val: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(val, 0);
    this.push(b);
  }

  writeUInt16LE(val: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16LE(val >>> 0, 0);
    this.push(b);
  }

  writeInt16LE(val: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16LE(val | 0, 0);
    this.push(b);
  }

  writeUInt32LE(val: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(val >>> 0, 0);
    this.push(b);
  }

  writeInt32LE(val: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(val | 0, 0);
    this.push(b);
  }

  writeBigInt64LE(val: bigint): void {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64LE(val, 0);
    this.push(b);
  }

  writeBigUInt64LE(val: bigint): void {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(val, 0);
    this.push(b);
  }

  writeFloatLE(val: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatLE(val, 0);
    this.push(b);
  }

  writeDoubleLE(val: number): void {
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleLE(val, 0);
    this.push(b);
  }

  writeFString(str: string, preferUtf16 = false): void {
    if (str.length === 0) {
      this.writeInt32LE(0);
      return;
    }
    const needsUtf16 = preferUtf16 || /[^\x00-\x7f]/.test(str);
    if (needsUtf16) {
      const encoded = Buffer.from(str + '\0', 'utf16le');
      this.writeInt32LE(-(encoded.length / 2));
      this.push(encoded);
    } else {
      const encoded = Buffer.from(str + '\0', 'utf8');
      this.writeInt32LE(encoded.length);
      this.push(encoded);
    }
  }

  writePropertyTypeName(typeName: GvasPropertyTypeName, depth: number): void {
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(
        `FPropertyTypeName exceeds maximum depth ceiling (${MAX_DEPTH})`,
        'PARSE_FAILED'
      );
    }
    this.writeFString(typeName.name);
    this.writeInt32LE(typeName.innerTypes.length);
    for (const inner of typeName.innerTypes) {
      this.writePropertyTypeName(inner, depth + 1);
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks, this.totalBytes);
  }
}

function getStructNameFromTag(tag: GvasPropertyTagMeta): string | undefined {
  if (tag.typeName) {
    return tag.typeName.innerTypes[0]?.name;
  }
  return tag.structName;
}

function getInnerTypeFromTag(tag: GvasPropertyTagMeta): string | undefined {
  if (tag.typeName) {
    return tag.typeName.innerTypes[0]?.name;
  }
  return tag.innerType;
}

function getMapTypesFromTag(tag: GvasPropertyTagMeta): { keyType?: string; valueType?: string } {
  if (tag.typeName) {
    return {
      keyType: tag.typeName.innerTypes[0]?.name,
      valueType: tag.typeName.innerTypes[1]?.name,
    };
  }
  return {
    keyType: tag.keyType,
    valueType: tag.valueType,
  };
}

function assertObjectDepthWithinLimit(val: unknown, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new SaveCodecError(
      `GVAS encode structure exceeds maximum depth ceiling (${MAX_DEPTH})`,
      'PARSE_FAILED'
    );
  }
  if (val === null || val === undefined || typeof val !== 'object') {
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      assertObjectDepthWithinLimit(val[i], depth + 1);
    }
    return;
  }
  if (isPlainObject(val)) {
    for (const key of Object.keys(val)) {
      assertObjectDepthWithinLimit(val[key], depth + 1);
    }
  }
}

function decodeScalarValue(
  reader: GvasBinaryReader,
  type: string,
  endOffset: number,
  isEnumByte = false
): { value: unknown; isUtf16?: boolean } {
  switch (type) {
    case 'BoolProperty':
      return { value: reader.readUInt8(endOffset) !== 0 };
    case 'Int8Property':
      return { value: reader.readInt8(endOffset) };
    case 'ByteProperty':
      if (isEnumByte) {
        const s = reader.readFString(endOffset);
        return { value: s.value, isUtf16: s.isUtf16 };
      }
      return { value: reader.readUInt8(endOffset) };
    case 'Int16Property':
      return { value: reader.readInt16LE(endOffset) };
    case 'UInt16Property':
      return { value: reader.readUInt16LE(endOffset) };
    case 'IntProperty':
      return { value: reader.readInt32LE(endOffset) };
    case 'UInt32Property':
      return { value: reader.readUInt32LE(endOffset) };
    case 'Int64Property':
      return { value: reader.readBigInt64LE(endOffset).toString() };
    case 'UInt64Property':
      return { value: reader.readBigUInt64LE(endOffset).toString() };
    case 'FloatProperty':
      return { value: reader.readFloatLE(endOffset) };
    case 'DoubleProperty':
      return { value: reader.readDoubleLE(endOffset) };
    case 'StrProperty':
    case 'NameProperty':
    case 'EnumProperty':
    case 'ObjectProperty': {
      const s = reader.readFString(endOffset);
      return { value: s.value, isUtf16: s.isUtf16 };
    }
    default:
      throw new SaveCodecError(`Unsupported GVAS scalar type: ${type}`, 'PARSE_FAILED');
  }
}

function isSupportedSimpleScalar(type: string): boolean {
  switch (type) {
    case 'BoolProperty':
    case 'Int8Property':
    case 'ByteProperty':
    case 'Int16Property':
    case 'UInt16Property':
    case 'IntProperty':
    case 'UInt32Property':
    case 'Int64Property':
    case 'UInt64Property':
    case 'FloatProperty':
    case 'DoubleProperty':
    case 'StrProperty':
    case 'NameProperty':
    case 'EnumProperty':
    case 'ObjectProperty':
      return true;
    default:
      return false;
  }
}

function encodeScalarValue(
  writer: GvasBinaryWriter,
  type: string,
  val: unknown,
  preferUtf16 = false,
  isEnumByte = false
): void {
  switch (type) {
    case 'BoolProperty':
      writer.writeUInt8(val ? 1 : 0);
      return;
    case 'Int8Property':
      writer.writeInt8(Number(val));
      return;
    case 'ByteProperty':
      if (isEnumByte) {
        if (typeof val !== 'string') {
          throw new SaveCodecError('Enum-backed ByteProperty expects a string value', 'PARSE_FAILED');
        }
        writer.writeFString(val, preferUtf16);
        return;
      }
      writer.writeUInt8(Number(val));
      return;
    case 'Int16Property':
      writer.writeInt16LE(Number(val));
      return;
    case 'UInt16Property':
      writer.writeUInt16LE(Number(val));
      return;
    case 'IntProperty':
      writer.writeInt32LE(Number(val));
      return;
    case 'UInt32Property':
      writer.writeUInt32LE(Number(val));
      return;
    case 'Int64Property':
      writer.writeBigInt64LE(parseSignedInt64(val, 'Int64Property'));
      return;
    case 'UInt64Property':
      writer.writeBigUInt64LE(parseUnsignedInt64(val, 'UInt64Property'));
      return;
    case 'FloatProperty':
      writer.writeFloatLE(Number(val));
      return;
    case 'DoubleProperty':
      writer.writeDoubleLE(Number(val));
      return;
    case 'StrProperty':
    case 'NameProperty':
    case 'EnumProperty':
    case 'ObjectProperty':
      if (typeof val !== 'string') {
        throw new SaveCodecError(`${type} expects a string value`, 'PARSE_FAILED');
      }
      writer.writeFString(val, preferUtf16);
      return;
    default:
      throw new SaveCodecError(`Unsupported GVAS scalar type on encode: ${type}`, 'PARSE_FAILED');
  }
}

function decodePropertyList(
  reader: GvasBinaryReader,
  isCompleteTypeName: boolean,
  packageVersionUE5: number,
  depth: number,
  endOffset: number
): { obj: Record<string, unknown>; tags: GvasPropertyTagMeta[] } {
  reader.checkDepth(depth, 'GVAS property list');
  const obj: Record<string, unknown> = {};
  const tags: GvasPropertyTagMeta[] = [];
  let sawNoneTerminator = false;

  while (reader.offset < endOffset) {
    reader.bumpNodes(1);
    const { value: propName } = reader.readFString(endOffset);
    if (propName === 'None') {
      sawNoneTerminator = true;
      break;
    }

    if (isDangerousKey(propName)) {
      throw new SaveCodecError(`Dangerous GVAS property key rejected: "${propName}"`, 'PARSE_FAILED');
    }

    let type: string;
    let size: number;
    let arrayIndex = 0;
    let typeName: GvasPropertyTypeName | undefined;
    let flags: number | undefined;
    let extensions: number | undefined;
    let structName: string | undefined;
    let structGuid: Buffer | undefined;
    let enumName: string | undefined;
    let innerType: string | undefined;
    let keyType: string | undefined;
    let valueType: string | undefined;
    let hasPropertyGuid: number | undefined;
    let propertyGuid: Buffer | undefined;
    let legacyBoolVal: boolean | undefined;

    if (isCompleteTypeName) {
      typeName = reader.readPropertyTypeName(depth + 1, endOffset);
      type = typeName.name;
      size = reader.readInt32LE(endOffset);
      if (size < 0) {
        throw new SaveCodecError(`Negative FPropertyTag size ${size} for "${propName}"`, 'PARSE_FAILED');
      }
      flags = reader.readUInt8(endOffset);
      if ((flags & TAG_FLAG_HAS_ARRAY_INDEX) !== 0) {
        arrayIndex = reader.readInt32LE(endOffset);
      }
      if ((flags & TAG_FLAG_HAS_PROPERTY_GUID) !== 0) {
        propertyGuid = reader.readBytes(16, endOffset);
      }
      if ((flags & TAG_FLAG_HAS_PROPERTY_EXTENSIONS) !== 0) {
        extensions = reader.readUInt8(endOffset);
      }
    } else {
      type = reader.readFString(endOffset).value;
      size = reader.readInt32LE(endOffset);
      if (size < 0) {
        throw new SaveCodecError(`Negative FPropertyTag size ${size} for "${propName}"`, 'PARSE_FAILED');
      }
      arrayIndex = reader.readInt32LE(endOffset);
      if (type === 'StructProperty') {
        structName = reader.readFString(endOffset).value;
        structGuid = reader.readBytes(16, endOffset);
      } else if (type === 'BoolProperty') {
        legacyBoolVal = reader.readUInt8(endOffset) !== 0;
      } else if (type === 'ByteProperty' || type === 'EnumProperty') {
        enumName = reader.readFString(endOffset).value;
      } else if (type === 'ArrayProperty' || type === 'SetProperty') {
        innerType = reader.readFString(endOffset).value;
      } else if (type === 'MapProperty') {
        keyType = reader.readFString(endOffset).value;
        valueType = reader.readFString(endOffset).value;
      }
      hasPropertyGuid = reader.readUInt8(endOffset);
      if (hasPropertyGuid !== 0) {
        propertyGuid = reader.readBytes(16, endOffset);
      }
    }

    if (reader.offset + size > endOffset) {
      throw new SaveCodecError(
        `FPropertyTag "${propName}" size ${size} exceeds boundary (${endOffset - reader.offset} remaining)`,
        'PARSE_FAILED'
      );
    }

    let storageKey = propName;
    if (arrayIndex > 0 || Object.prototype.hasOwnProperty.call(obj, storageKey)) {
      storageKey = `${propName}[${arrayIndex}]`;
      let suffix = 1;
      while (Object.prototype.hasOwnProperty.call(obj, storageKey)) {
        storageKey = `${propName}[${arrayIndex}]#${suffix++}`;
      }
    }

    const tagMeta: GvasPropertyTagMeta = {
      name: propName,
      storageKey,
      type,
      arrayIndex,
      typeName,
      flags,
      extensions,
      structName,
      structGuid,
      enumName,
      innerType,
      keyType,
      valueType,
      hasPropertyGuid,
      propertyGuid,
    };

    const payloadStart = reader.offset;
    const payloadEnd = payloadStart + size;

    let decodedValue: unknown;
    if (type === 'BoolProperty') {
      decodedValue = isCompleteTypeName
        ? ((flags ?? 0) & TAG_FLAG_BOOL_TRUE) !== 0
        : Boolean(legacyBoolVal);
      if (size > 0) {
        reader.offset = payloadEnd;
      }
    } else {
      decodedValue = decodePropertyValue(
        reader,
        tagMeta,
        isCompleteTypeName,
        packageVersionUE5,
        depth + 1,
        payloadStart,
        payloadEnd
      );
    }

    obj[storageKey] = decodedValue;
    tags.push(tagMeta);
  }

  if (!sawNoneTerminator) {
    throw new SaveCodecError(
      'Truncated GVAS property list: reached boundary before "None" terminator',
      'PARSE_FAILED'
    );
  }

  return { obj, tags };
}

function decodePropertyValue(
  reader: GvasBinaryReader,
  tag: GvasPropertyTagMeta,
  isCompleteTypeName: boolean,
  packageVersionUE5: number,
  depth: number,
  payloadStart: number,
  payloadEnd: number
): unknown {
  const size = payloadEnd - payloadStart;
  const type = tag.type;

  if (type === 'ByteProperty') {
    const isEnum = isCompleteTypeName
      ? Boolean(tag.typeName && tag.typeName.innerTypes.length > 0 && size !== 1)
      : Boolean(tag.enumName && tag.enumName !== 'None');
    tag.isEnumByte = isEnum;
    const res = decodeScalarValue(reader, 'ByteProperty', payloadEnd, isEnum);
    tag.isUtf16 = res.isUtf16;
    return res.value;
  }

  if (isSupportedSimpleScalar(type)) {
    const res = decodeScalarValue(reader, type, payloadEnd, false);
    tag.isUtf16 = res.isUtf16;
    return res.value;
  }

  if (type === 'SoftObjectProperty') {
    const hasPackageName = packageVersionUE5 >= 1007;
    tag.softObjectMeta = { hasPackageName };
    if (hasPackageName) {
      const packageName = reader.readFString(payloadEnd).value;
      const assetName = reader.readFString(payloadEnd).value;
      const subPathString = reader.readFString(payloadEnd).value;
      return { packageName, assetName, subPathString };
    }
    const assetPathName = reader.readFString(payloadEnd).value;
    const subPathString = reader.readFString(payloadEnd).value;
    return { assetPathName, subPathString };
  }

  if (type === 'TextProperty') {
    const flags = reader.readUInt32LE(payloadEnd);
    const historyType = reader.readInt8(payloadEnd);
    if (historyType === -1) {
      const hasCultureInvariantString =
        reader.remaining(payloadEnd) >= 4 ? reader.readUInt32LE(payloadEnd) : 0;
      if (hasCultureInvariantString !== 0 && reader.remaining(payloadEnd) >= 4) {
        const s = reader.readFString(payloadEnd);
        tag.textMeta = {
          flags,
          historyType,
          hasCultureInvariantString,
          sourceStringIsUtf16: s.isUtf16,
        };
        return s.value;
      }
      tag.textMeta = { flags, historyType, hasCultureInvariantString };
      return '';
    }
    if (historyType === 0) {
      const ns = reader.readFString(payloadEnd).value;
      const key = reader.readFString(payloadEnd).value;
      const src = reader.readFString(payloadEnd);
      tag.textMeta = {
        flags,
        historyType,
        namespace: ns,
        key,
        sourceStringIsUtf16: src.isUtf16,
      };
      return src.value;
    }
    // Preserve unsupported TextProperty history types losslessly
    reader.offset = payloadStart;
    tag.isOpaque = true;
    return { __rawBase64: reader.readBytes(size, payloadEnd).toString('base64') };
  }

  if (type === 'StructProperty') {
    reader.checkDepth(depth, 'StructProperty');
    const structName = getStructNameFromTag(tag);
    if (structName === 'Vector' && (size === 12 || size === 24)) {
      const floatSize: 4 | 8 = size === 24 ? 8 : 4;
      tag.mathFloatSize = floatSize;
      const readNum = () =>
        floatSize === 8 ? reader.readDoubleLE(payloadEnd) : reader.readFloatLE(payloadEnd);
      return { x: readNum(), y: readNum(), z: readNum() };
    }
    if (structName === 'Rotator' && (size === 12 || size === 24)) {
      const floatSize: 4 | 8 = size === 24 ? 8 : 4;
      tag.mathFloatSize = floatSize;
      const readNum = () =>
        floatSize === 8 ? reader.readDoubleLE(payloadEnd) : reader.readFloatLE(payloadEnd);
      return { pitch: readNum(), yaw: readNum(), roll: readNum() };
    }
    if (structName === 'Guid' && size === 16) {
      return formatGuid(reader.readBytes(16, payloadEnd));
    }
    if (structName === 'DateTime' && size === 8) {
      return reader.readBigInt64LE(payloadEnd).toString();
    }
    // Tagged UStruct property list
    const { obj, tags } = decodePropertyList(
      reader,
      isCompleteTypeName,
      packageVersionUE5,
      depth,
      payloadEnd
    );
    tag.structTags = tags;
    return obj;
  }

  if (type === 'ArrayProperty') {
    reader.checkDepth(depth, 'ArrayProperty');
    const count = reader.readInt32LE(payloadEnd);
    const innerType = getInnerTypeFromTag(tag) ?? '';
    const minBytes = innerType === 'StructProperty' ? 0 : minScalarByteFootprint(innerType);
    reader.validateCount(count, minBytes, payloadEnd, 'ArrayProperty');

    if (isSupportedSimpleScalar(innerType)) {
      const arr: unknown[] = new Array(count);
      const utf16Flags: boolean[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const res = decodeScalarValue(reader, innerType, payloadEnd, false);
        arr[i] = res.value;
        utf16Flags[i] = Boolean(res.isUtf16);
      }
      tag.arrayElementUtf16 = utf16Flags;
      return arr;
    }

    if (innerType === 'StructProperty' && !isCompleteTypeName) {
      const innerName = reader.readFString(payloadEnd).value;
      const innerPropType = reader.readFString(payloadEnd).value;
      const innerSize = reader.readInt32LE(payloadEnd);
      if (innerSize < 0) {
        throw new SaveCodecError(`Negative ArrayProperty inner struct size: ${innerSize}`, 'PARSE_FAILED');
      }
      const innerArrayIndex = reader.readInt32LE(payloadEnd);
      const innerStructName = reader.readFString(payloadEnd).value;
      const innerStructGuid = reader.readBytes(16, payloadEnd);
      const innerHasGuid = reader.readUInt8(payloadEnd);
      const innerGuid = innerHasGuid !== 0 ? reader.readBytes(16, payloadEnd) : undefined;
      tag.arrayStructHeader = {
        name: innerName,
        type: innerPropType,
        arrayIndex: innerArrayIndex,
        structName: innerStructName,
        structGuid: innerStructGuid,
        hasPropertyGuid: innerHasGuid,
        propertyGuid: innerGuid,
      };
      const arr: unknown[] = new Array(count);
      const elemTags: GvasPropertyTagMeta[][] = new Array(count);
      for (let i = 0; i < count; i++) {
        const { obj, tags } = decodePropertyList(
          reader,
          isCompleteTypeName,
          packageVersionUE5,
          depth + 1,
          payloadEnd
        );
        arr[i] = obj;
        elemTags[i] = tags;
      }
      tag.arrayElementTags = elemTags;
      return arr;
    }

    // Fallback: preserve unrecognized ArrayProperty payloads losslessly
    reader.offset = payloadStart;
    tag.isOpaque = true;
    return { __rawBase64: reader.readBytes(size, payloadEnd).toString('base64') };
  }

  if (type === 'SetProperty') {
    reader.checkDepth(depth, 'SetProperty');
    const numElementsToRemove = reader.readInt32LE(payloadEnd);
    tag.setNumElementsToRemove = numElementsToRemove;
    const count = reader.readInt32LE(payloadEnd);
    const innerType = getInnerTypeFromTag(tag) ?? '';
    reader.validateCount(count, minScalarByteFootprint(innerType), payloadEnd, 'SetProperty');

    if (isSupportedSimpleScalar(innerType)) {
      const arr: unknown[] = new Array(count);
      const utf16Flags: boolean[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const res = decodeScalarValue(reader, innerType, payloadEnd, false);
        arr[i] = res.value;
        utf16Flags[i] = Boolean(res.isUtf16);
      }
      tag.setElementUtf16 = utf16Flags;
      return arr;
    }

    reader.offset = payloadStart;
    tag.isOpaque = true;
    return { __rawBase64: reader.readBytes(size, payloadEnd).toString('base64') };
  }

  if (type === 'MapProperty') {
    reader.checkDepth(depth, 'MapProperty');
    const numKeysToRemove = reader.readInt32LE(payloadEnd);
    tag.mapNumKeysToRemove = numKeysToRemove;
    const count = reader.readInt32LE(payloadEnd);
    const { keyType = '', valueType = '' } = getMapTypesFromTag(tag);
    const minEntryBytes =
      minScalarByteFootprint(keyType) +
      (valueType === 'StructProperty' ? 4 : minScalarByteFootprint(valueType));
    reader.validateCount(count, minEntryBytes, payloadEnd, 'MapProperty');

    if (
      isSupportedSimpleScalar(keyType) &&
      (isSupportedSimpleScalar(valueType) || valueType === 'StructProperty')
    ) {
      const entries: Array<{ key: unknown; value: unknown }> = new Array(count);
      const keyUtf16: boolean[] = new Array(count);
      const valUtf16: boolean[] = new Array(count);
      const valStructTags: GvasPropertyTagMeta[][] = [];

      for (let i = 0; i < count; i++) {
        const k = decodeScalarValue(reader, keyType, payloadEnd, false);
        keyUtf16[i] = Boolean(k.isUtf16);
        if (valueType === 'StructProperty') {
          const { obj, tags } = decodePropertyList(
            reader,
            isCompleteTypeName,
            packageVersionUE5,
            depth + 1,
            payloadEnd
          );
          valStructTags.push(tags);
          entries[i] = { key: k.value, value: obj };
        } else {
          const v = decodeScalarValue(reader, valueType, payloadEnd, false);
          valUtf16[i] = Boolean(v.isUtf16);
          entries[i] = { key: k.value, value: v.value };
        }
      }
      tag.mapKeyUtf16 = keyUtf16;
      tag.mapValueUtf16 = valUtf16;
      if (valueType === 'StructProperty') {
        tag.mapValueStructTags = valStructTags;
      }
      return entries;
    }

    reader.offset = payloadStart;
    tag.isOpaque = true;
    return { __rawBase64: reader.readBytes(size, payloadEnd).toString('base64') };
  }

  // Unrecognized property type -> lossless opaque wrapper
  tag.isOpaque = true;
  return { __rawBase64: reader.readBytes(size, payloadEnd).toString('base64') };
}

function encodePropertyList(
  writer: GvasBinaryWriter,
  obj: Record<string, unknown>,
  tags: GvasPropertyTagMeta[],
  isCompleteTypeName: boolean,
  depth: number,
  maxBytes?: number
): void {
  if (depth > MAX_DEPTH) {
    throw new SaveCodecError(
      `GVAS property list exceeds maximum depth ceiling (${MAX_DEPTH})`,
      'PARSE_FAILED'
    );
  }

  for (const tag of tags) {
    const val = obj[tag.storageKey];
    assertObjectDepthWithinLimit(val, depth + 1);

    const payloadWriter = new GvasBinaryWriter(maxBytes);
    let boolVal = false;
    if (tag.type === 'BoolProperty') {
      boolVal = Boolean(val);
    } else {
      encodePropertyValue(payloadWriter, tag, val, isCompleteTypeName, depth + 1, maxBytes);
    }
    const payloadBuf = payloadWriter.toBuffer();

    writer.writeFString(tag.name);
    if (isCompleteTypeName) {
      if (!tag.typeName) {
        throw new SaveCodecError(
          `Missing FPropertyTypeName metadata for UE5.4+ property "${tag.name}"`,
          'PARSE_FAILED'
        );
      }
      writer.writePropertyTypeName(tag.typeName, depth + 1);
      writer.writeInt32LE(payloadBuf.length);
      let flags = tag.flags ?? 0;
      if (tag.type === 'BoolProperty') {
        flags = boolVal ? flags | TAG_FLAG_BOOL_TRUE : flags & ~TAG_FLAG_BOOL_TRUE;
      }
      writer.writeUInt8(flags);
      if ((flags & TAG_FLAG_HAS_ARRAY_INDEX) !== 0) {
        writer.writeInt32LE(tag.arrayIndex);
      }
      if ((flags & TAG_FLAG_HAS_PROPERTY_GUID) !== 0) {
        writer.writeBytes(tag.propertyGuid ?? Buffer.alloc(16));
      }
      if ((flags & TAG_FLAG_HAS_PROPERTY_EXTENSIONS) !== 0) {
        writer.writeUInt8(tag.extensions ?? 0);
      }
      if (payloadBuf.length > 0) {
        writer.writeBytes(payloadBuf);
      }
    } else {
      writer.writeFString(tag.type);
      writer.writeInt32LE(payloadBuf.length);
      writer.writeInt32LE(tag.arrayIndex);
      if (tag.type === 'StructProperty') {
        writer.writeFString(tag.structName ?? '');
        writer.writeBytes(tag.structGuid ?? Buffer.alloc(16));
      } else if (tag.type === 'BoolProperty') {
        writer.writeUInt8(boolVal ? 1 : 0);
      } else if (tag.type === 'ByteProperty' || tag.type === 'EnumProperty') {
        writer.writeFString(tag.enumName ?? 'None');
      } else if (tag.type === 'ArrayProperty' || tag.type === 'SetProperty') {
        writer.writeFString(tag.innerType ?? '');
      } else if (tag.type === 'MapProperty') {
        writer.writeFString(tag.keyType ?? '');
        writer.writeFString(tag.valueType ?? '');
      }
      const hasGuid = tag.hasPropertyGuid ?? 0;
      writer.writeUInt8(hasGuid);
      if (hasGuid !== 0) {
        writer.writeBytes(tag.propertyGuid ?? Buffer.alloc(16));
      }
      if (payloadBuf.length > 0) {
        writer.writeBytes(payloadBuf);
      }
    }
  }

  writer.writeFString('None');
}

function encodePropertyValue(
  writer: GvasBinaryWriter,
  tag: GvasPropertyTagMeta,
  val: unknown,
  isCompleteTypeName: boolean,
  depth: number,
  maxBytes?: number
): void {
  if (tag.isOpaque || isOpaqueBlob(val)) {
    if (!isOpaqueBlob(val)) {
      throw new SaveCodecError(
        `Opaque GVAS property "${tag.name}" requires { __rawBase64: string }`,
        'PARSE_FAILED'
      );
    }
    writer.writeBytes(Buffer.from(val.__rawBase64, 'base64'));
    return;
  }

  const type = tag.type;

  if (type === 'ByteProperty') {
    encodeScalarValue(writer, 'ByteProperty', val, Boolean(tag.isUtf16), Boolean(tag.isEnumByte));
    return;
  }

  if (isSupportedSimpleScalar(type)) {
    encodeScalarValue(writer, type, val, Boolean(tag.isUtf16), false);
    return;
  }

  if (type === 'SoftObjectProperty') {
    if (!isPlainObject(val)) {
      throw new SaveCodecError(`SoftObjectProperty "${tag.name}" expects an object`, 'PARSE_FAILED');
    }
    if (tag.softObjectMeta?.hasPackageName) {
      writer.writeFString(String(val.packageName ?? ''));
      writer.writeFString(String(val.assetName ?? ''));
      writer.writeFString(String(val.subPathString ?? ''));
    } else {
      writer.writeFString(String(val.assetPathName ?? ''));
      writer.writeFString(String(val.subPathString ?? ''));
    }
    return;
  }

  if (type === 'TextProperty') {
    const meta = tag.textMeta;
    if (!meta) {
      throw new SaveCodecError(`Missing TextProperty metadata for "${tag.name}"`, 'PARSE_FAILED');
    }
    writer.writeUInt32LE(meta.flags);
    writer.writeInt8(meta.historyType);
    if (meta.historyType === -1) {
      const hasStr = meta.hasCultureInvariantString ?? 0;
      writer.writeUInt32LE(hasStr);
      if (hasStr !== 0) {
        writer.writeFString(String(val ?? ''), Boolean(meta.sourceStringIsUtf16));
      }
      return;
    }
    if (meta.historyType === 0) {
      writer.writeFString(meta.namespace ?? '');
      writer.writeFString(meta.key ?? '');
      writer.writeFString(String(val ?? ''), Boolean(meta.sourceStringIsUtf16));
      return;
    }
    throw new SaveCodecError(`Unsupported TextProperty historyType ${meta.historyType}`, 'PARSE_FAILED');
  }

  if (type === 'StructProperty') {
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`StructProperty exceeds maximum depth (${MAX_DEPTH})`, 'PARSE_FAILED');
    }
    const structName = getStructNameFromTag(tag);
    if (structName === 'Vector' && tag.mathFloatSize) {
      if (!isPlainObject(val)) {
        throw new SaveCodecError(`Vector StructProperty "${tag.name}" expects an object`, 'PARSE_FAILED');
      }
      const writeNum = (n: number) =>
        tag.mathFloatSize === 8 ? writer.writeDoubleLE(n) : writer.writeFloatLE(n);
      writeNum(Number(val.x ?? 0));
      writeNum(Number(val.y ?? 0));
      writeNum(Number(val.z ?? 0));
      return;
    }
    if (structName === 'Rotator' && tag.mathFloatSize) {
      if (!isPlainObject(val)) {
        throw new SaveCodecError(`Rotator StructProperty "${tag.name}" expects an object`, 'PARSE_FAILED');
      }
      const writeNum = (n: number) =>
        tag.mathFloatSize === 8 ? writer.writeDoubleLE(n) : writer.writeFloatLE(n);
      writeNum(Number(val.pitch ?? 0));
      writeNum(Number(val.yaw ?? 0));
      writeNum(Number(val.roll ?? 0));
      return;
    }
    if (structName === 'Guid') {
      if (typeof val !== 'string') {
        throw new SaveCodecError(`Guid StructProperty "${tag.name}" expects a hex string`, 'PARSE_FAILED');
      }
      writer.writeBytes(parseGuid(val));
      return;
    }
    if (structName === 'DateTime') {
      writer.writeBigInt64LE(parseSignedInt64(val, 'DateTime'));
      return;
    }
    if (!isPlainObject(val)) {
      throw new SaveCodecError(`Tagged StructProperty "${tag.name}" expects an object`, 'PARSE_FAILED');
    }
    encodePropertyList(writer, val, tag.structTags ?? [], isCompleteTypeName, depth, maxBytes);
    return;
  }

  if (type === 'ArrayProperty') {
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`ArrayProperty exceeds maximum depth (${MAX_DEPTH})`, 'PARSE_FAILED');
    }
    if (!Array.isArray(val)) {
      throw new SaveCodecError(`ArrayProperty "${tag.name}" expects an array`, 'PARSE_FAILED');
    }
    const innerType = getInnerTypeFromTag(tag) ?? '';
    writer.writeInt32LE(val.length);

    if (isSupportedSimpleScalar(innerType)) {
      for (let i = 0; i < val.length; i++) {
        encodeScalarValue(writer, innerType, val[i], Boolean(tag.arrayElementUtf16?.[i]), false);
      }
      return;
    }

    if (innerType === 'StructProperty' && tag.arrayStructHeader) {
      const hdr = tag.arrayStructHeader;
      const bodyWriter = new GvasBinaryWriter(maxBytes);
      for (let i = 0; i < val.length; i++) {
        const elem = val[i];
        if (!isPlainObject(elem)) {
          throw new SaveCodecError(`ArrayProperty struct element ${i} expects an object`, 'PARSE_FAILED');
        }
        const elemTags = tag.arrayElementTags?.[i] ?? tag.arrayElementTags?.[0] ?? [];
        encodePropertyList(bodyWriter, elem, elemTags, isCompleteTypeName, depth + 1, maxBytes);
      }
      const bodyBuf = bodyWriter.toBuffer();
      writer.writeFString(hdr.name);
      writer.writeFString(hdr.type);
      writer.writeInt32LE(bodyBuf.length);
      writer.writeInt32LE(hdr.arrayIndex);
      writer.writeFString(hdr.structName);
      writer.writeBytes(hdr.structGuid);
      writer.writeUInt8(hdr.hasPropertyGuid);
      if (hdr.hasPropertyGuid !== 0) {
        writer.writeBytes(hdr.propertyGuid ?? Buffer.alloc(16));
      }
      writer.writeBytes(bodyBuf);
      return;
    }

    throw new SaveCodecError(`Unsupported ArrayProperty innerType "${innerType}" on encode`, 'PARSE_FAILED');
  }

  if (type === 'SetProperty') {
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`SetProperty exceeds maximum depth (${MAX_DEPTH})`, 'PARSE_FAILED');
    }
    if (!Array.isArray(val)) {
      throw new SaveCodecError(`SetProperty "${tag.name}" expects an array`, 'PARSE_FAILED');
    }
    const innerType = getInnerTypeFromTag(tag) ?? '';
    writer.writeInt32LE(tag.setNumElementsToRemove ?? 0);
    writer.writeInt32LE(val.length);
    for (let i = 0; i < val.length; i++) {
      encodeScalarValue(writer, innerType, val[i], Boolean(tag.setElementUtf16?.[i]), false);
    }
    return;
  }

  if (type === 'MapProperty') {
    if (depth > MAX_DEPTH) {
      throw new SaveCodecError(`MapProperty exceeds maximum depth (${MAX_DEPTH})`, 'PARSE_FAILED');
    }
    if (!Array.isArray(val)) {
      throw new SaveCodecError(`MapProperty "${tag.name}" expects an array of { key, value } entries`, 'PARSE_FAILED');
    }
    const { keyType = '', valueType = '' } = getMapTypesFromTag(tag);
    writer.writeInt32LE(tag.mapNumKeysToRemove ?? 0);
    writer.writeInt32LE(val.length);
    for (let i = 0; i < val.length; i++) {
      const entry = val[i];
      if (!isPlainObject(entry)) {
        throw new SaveCodecError(`MapProperty entry ${i} expects a { key, value } object`, 'PARSE_FAILED');
      }
      encodeScalarValue(writer, keyType, entry.key, Boolean(tag.mapKeyUtf16?.[i]), false);
      if (valueType === 'StructProperty') {
        if (!isPlainObject(entry.value)) {
          throw new SaveCodecError(`MapProperty struct value at ${i} expects an object`, 'PARSE_FAILED');
        }
        const elemTags = tag.mapValueStructTags?.[i] ?? tag.mapValueStructTags?.[0] ?? [];
        encodePropertyList(writer, entry.value, elemTags, isCompleteTypeName, depth + 1, maxBytes);
      } else {
        encodeScalarValue(writer, valueType, entry.value, Boolean(tag.mapValueUtf16?.[i]), false);
      }
    }
    return;
  }

  throw new SaveCodecError(`Unsupported GVAS property type on encode: ${type}`, 'PARSE_FAILED');
}

export class UnrealGvasSaveCodec {
  static sniff(rawBuffer: Buffer): boolean {
    return (
      Buffer.isBuffer(rawBuffer) &&
      rawBuffer.length >= 4 &&
      rawBuffer[0] === GVAS_MAGIC[0] &&
      rawBuffer[1] === GVAS_MAGIC[1] &&
      rawBuffer[2] === GVAS_MAGIC[2] &&
      rawBuffer[3] === GVAS_MAGIC[3]
    );
  }

  static decode(
    rawBuffer: Buffer,
    optionsOrContext?: SaveCodecOptions | SaveCodecContext
  ): Record<string, unknown> {
    const options = extractCodecOptions(optionsOrContext);
    try {
      if (!Buffer.isBuffer(rawBuffer)) {
        throw new SaveCodecError('GVAS decode expects a Buffer', 'PARSE_FAILED');
      }

      const maxBytes = resolveMaxDecompressedBytes(options);
      if (maxBytes !== undefined && rawBuffer.length > maxBytes) {
        throw new SaveCodecError(
          formatSaveTooLargeCodecMessage(rawBuffer.length, maxBytes, 'GVAS save'),
          'PARSE_FAILED'
        );
      }

      if (!UnrealGvasSaveCodec.sniff(rawBuffer)) {
        throw new SaveCodecError('Invalid GVAS header: missing "GVAS" magic bytes', 'PARSE_FAILED');
      }

      const reader = new GvasBinaryReader(rawBuffer);
      reader.offset = 4;

      const saveGameFileVersion = reader.readInt32LE();
      const packageVersionUE4 = reader.readInt32LE();
      const packageVersionUE5 = saveGameFileVersion >= 3 ? reader.readInt32LE() : undefined;

      const major = reader.readUInt16LE();
      const minor = reader.readUInt16LE();
      const patch = reader.readUInt16LE();
      const changelist = reader.readUInt32LE();
      const branchRes = reader.readFString();
      const savedEngineVersion: GvasEngineVersion = {
        major,
        minor,
        patch,
        changelist,
        branch: branchRes.value,
        branchIsUtf16: branchRes.isUtf16,
      };

      const customVersionFormat = reader.readInt32LE();
      const customVersionCount = reader.readInt32LE();
      reader.validateCount(customVersionCount, 20, reader.length, 'CustomVersions');
      const customVersions: GvasCustomVersion[] = new Array(customVersionCount);
      for (let i = 0; i < customVersionCount; i++) {
        const guid = reader.readBytes(16);
        const version = reader.readInt32LE();
        customVersions[i] = { guid, version };
      }

      const classNameRes = reader.readFString();
      const saveGameClassName = classNameRes.value;
      const isCompleteTypeName =
        saveGameFileVersion >= 3 && (packageVersionUE5 ?? 0) >= 1012;

      let rootSerializationControl: number | undefined;
      if (isCompleteTypeName && reader.remaining() >= 5) {
        const firstByte = reader.peekUInt8();
        if (firstByte === 0) {
          const savedOffset = reader.offset;
          const candidateLen = reader.readInt32LE();
          reader.offset = savedOffset;
          if (candidateLen === 0 || candidateLen < -256 || candidateLen > 256) {
            rootSerializationControl = reader.readUInt8();
          }
        }
      }

      const { obj, tags } = decodePropertyList(
        reader,
        isCompleteTypeName,
        packageVersionUE5 ?? 0,
        0,
        reader.length
      );

      const trailingBytes =
        reader.offset < reader.length
          ? Buffer.from(rawBuffer.subarray(reader.offset))
          : Buffer.alloc(0);

      const wireMeta: GvasWireMeta = {
        saveGameFileVersion,
        packageVersionUE4,
        packageVersionUE5,
        savedEngineVersion,
        customVersionFormat,
        customVersions,
        saveGameClassName,
        saveGameClassNameIsUtf16: classNameRes.isUtf16,
        isCompleteTypeName,
        rootSerializationControl,
        tags,
        trailingBytes,
      };

      Object.defineProperty(obj, GVAS_WIRE_META, {
        value: wireMeta,
        writable: true,
        enumerable: false,
        configurable: true,
      });

      return obj;
    } catch (err: unknown) {
      safeLog(options?.logger, 'error', 'Failed to decode Unreal GVAS save', {
        fileName: options?.fileName,
        error: err instanceof Error ? err.message : String(err),
      });
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        `Failed to decode Unreal GVAS save: ${err instanceof Error ? err.message : String(err)}`,
        'PARSE_FAILED',
        { cause: err }
      );
    }
  }

  static encode(
    jsonData: unknown,
    optionsOrContext?: SaveCodecOptions | SaveCodecContext
  ): Buffer {
    const options = extractCodecOptions(optionsOrContext);
    try {
      if (!isPlainObject(jsonData)) {
        throw new SaveCodecError('GVAS encode expects a plain object', 'PARSE_FAILED');
      }

      const wireMeta = (jsonData as Record<symbol, unknown>)[GVAS_WIRE_META] as
        | GvasWireMeta
        | undefined;
      if (!wireMeta || typeof wireMeta !== 'object' || !Array.isArray(wireMeta.tags)) {
        throw new SaveCodecError(
          'GVAS encode requires valid GVAS_WIRE_META metadata on the input object',
          'PARSE_FAILED'
        );
      }

      const maxBytes = resolveMaxDecompressedBytes(options);
      const writer = new GvasBinaryWriter(maxBytes);

      writer.writeBytes(GVAS_MAGIC);
      writer.writeInt32LE(wireMeta.saveGameFileVersion);
      writer.writeInt32LE(wireMeta.packageVersionUE4);
      if (wireMeta.saveGameFileVersion >= 3) {
        writer.writeInt32LE(wireMeta.packageVersionUE5 ?? 0);
      }

      const ev = wireMeta.savedEngineVersion;
      writer.writeUInt16LE(ev.major);
      writer.writeUInt16LE(ev.minor);
      writer.writeUInt16LE(ev.patch);
      writer.writeUInt32LE(ev.changelist);
      writer.writeFString(ev.branch, Boolean(ev.branchIsUtf16));

      writer.writeInt32LE(wireMeta.customVersionFormat);
      writer.writeInt32LE(wireMeta.customVersions.length);
      for (const cv of wireMeta.customVersions) {
        writer.writeBytes(cv.guid);
        writer.writeInt32LE(cv.version);
      }

      writer.writeFString(wireMeta.saveGameClassName, Boolean(wireMeta.saveGameClassNameIsUtf16));
      if (wireMeta.isCompleteTypeName && wireMeta.rootSerializationControl !== undefined) {
        writer.writeUInt8(wireMeta.rootSerializationControl);
      }

      encodePropertyList(writer, jsonData, wireMeta.tags, wireMeta.isCompleteTypeName, 0, maxBytes);

      if (wireMeta.trailingBytes && wireMeta.trailingBytes.length > 0) {
        writer.writeBytes(wireMeta.trailingBytes);
      }

      return writer.toBuffer();
    } catch (err: unknown) {
      safeLog(options?.logger, 'error', 'Failed to encode Unreal GVAS save', {
        fileName: options?.fileName,
        error: err instanceof Error ? err.message : String(err),
      });
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        `Failed to encode Unreal GVAS save: ${err instanceof Error ? err.message : String(err)}`,
        'PARSE_FAILED',
        { cause: err }
      );
    }
  }
}
