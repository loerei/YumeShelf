import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { createSafeDict, isDangerousKey } from './sanitize.js';
import type { SaveCodecContext, SaveCodecOptions } from '../types.js';

export const UTAGE_WIRE_META = Symbol.for('yumeshelf.utageWireMeta');
export const DEFAULT_UTAGE_CRYPT_KEY = 'InputOriginalKey';

const MAGIC_SAVE = 'Save';
const MAGIC_SYST = 'Syst';
const MIN_SAVE_VERSION = 10;
const SYST_VERSION = 4;
const PARAM_MANAGER_SAVE_KEY = 'ParamManagerIoInerface';
const MAX_PARAM_ENTRIES = 200_000;

export type UtageMagic = 'Save' | 'Syst';

export interface UtageBinaryEntry {
  key: string;
  data: Buffer;
}

export interface UtageParamEntry {
  key: string;
  value: string;
}

export interface UtageParamStruct {
  structKey: string;
  version: number;
  params: UtageParamEntry[];
}

export interface UtageParamSheet {
  sheetName: string;
  version: number;
  structs: UtageParamStruct[];
}

export interface UtageParamManager {
  version: number;
  sheets: UtageParamSheet[];
}

export interface UtageWireMeta {
  magic: UtageMagic;
  version: number;
  cryptKey: string;
  dateTicks?: bigint;
  pngBytes?: Buffer;
  title?: string;
  entries: UtageBinaryEntry[];
  paramManager: UtageParamManager | null;
}

export function decryptUtageXor(key: Buffer, buf: Buffer): Buffer {
  const out = Buffer.from(buf);
  if (key.length === 0) return out;
  const klen = key.length;
  for (let i = 0; i < out.length; i += 1) {
    const b = key[i % klen]!;
    const cur = out[i]!;
    if (cur !== 0 && cur !== b) {
      out[i] = cur ^ b;
    }
  }
  return out;
}

export function encryptUtageXor(key: Buffer, buf: Buffer): Buffer {
  const out = Buffer.from(buf);
  if (key.length === 0) return out;
  const klen = key.length;
  for (let i = 0; i < out.length; i += 1) {
    const cur = out[i]!;
    if (cur !== 0) {
      const b = key[i % klen]!;
      const xored = cur ^ b;
      out[i] = xored === 0 ? b : xored;
    }
  }
  return out;
}

function decompressUtageLzssPrefix(
  iData: Buffer,
  maxOutputBytes: number,
  maxAllowedDecompressedSize: number | undefined
): { expectedSize: number; prefix: Buffer } | null {
  if (iData.length < 6) return null;
  const expectedSize = iData.readInt32LE(0);
  if (expectedSize < 12) return null;
  if (maxAllowedDecompressedSize !== undefined && expectedSize > maxAllowedDecompressedSize) {
    return null;
  }

  const target = Math.min(expectedSize, maxOutputBytes);
  const out = Buffer.allocUnsafe(target);
  let outPos = 0;

  for (let inPos = 4; inPos < iData.length && outPos < target; inPos += 1) {
    const token = iData[inPos]!;
    if ((token & 0x80) !== 0) {
      if (inPos + 1 >= iData.length) return null;
      const len = (token & 0x0f) + 3;
      const dist = (((token & 0x70) << 4) | iData[inPos + 1]!) + 1;
      if (outPos - dist < 0 || outPos + len > expectedSize) return null;
      const copyLen = Math.min(len, target - outPos);
      for (let i = 0; i < copyLen; i += 1) {
        out[outPos + i] = out[outPos - dist + i]!;
      }
      outPos += copyLen;
      inPos += 1;
    } else {
      const len = token + 1;
      if (outPos + len > expectedSize) return null;
      const copyLen = Math.min(len, target - outPos);
      if (inPos + 1 + copyLen > iData.length) return null;
      iData.copy(out, outPos, inPos + 1, inPos + 1 + copyLen);
      outPos += copyLen;
      inPos += len;
    }
  }

  if (outPos < target) return null;
  return { expectedSize, prefix: out };
}

export function decompressUtageLzss(iData: Buffer, options?: SaveCodecOptions): Buffer {
  if (iData.length < 4) {
    throw new SaveCodecError('Truncated Utage compressed header', 'PARSE_FAILED');
  }
  const expectedSize = iData.readInt32LE(0);
  if (expectedSize < 0) {
    throw new SaveCodecError(`Invalid Utage uncompressed size: ${expectedSize}`, 'PARSE_FAILED');
  }

  const maxBytes = resolveMaxDecompressedBytes(options);
  if (maxBytes !== undefined && expectedSize > maxBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(expectedSize, maxBytes, 'Utage save payload'),
      'DECOMPRESSION_FAILED'
    );
  }

  const oData = Buffer.alloc(expectedSize);
  let outPos = 0;

  for (let inPos = 4; inPos < iData.length; inPos += 1) {
    const token = iData[inPos]!;
    if ((token & 0x80) !== 0) {
      if (inPos + 1 >= iData.length) {
        throw new SaveCodecError('Truncated Utage LZSS match token', 'PARSE_FAILED');
      }
      const len = (token & 0x0f) + 3;
      const dist = (((token & 0x70) << 4) | iData[inPos + 1]!) + 1;
      if (outPos - dist < 0 || outPos + len > expectedSize) {
        throw new SaveCodecError(
          `Invalid Utage LZSS backreference (outPos=${outPos}, dist=${dist}, len=${len})`,
          'PARSE_FAILED'
        );
      }
      for (let i = 0; i < len; i += 1) {
        oData[outPos + i] = oData[outPos - dist + i]!;
      }
      outPos += len;
      inPos += 1;
    } else {
      const len = token + 1;
      if (inPos + 1 + len > iData.length || outPos + len > expectedSize) {
        throw new SaveCodecError(
          `Truncated Utage LZSS literal run (inPos=${inPos}, outPos=${outPos}, len=${len})`,
          'PARSE_FAILED'
        );
      }
      iData.copy(oData, outPos, inPos + 1, inPos + 1 + len);
      outPos += len;
      inPos += len;
    }
  }

  if (outPos !== expectedSize) {
    throw new SaveCodecError(
      `Utage decompressed size mismatch: got ${outPos}, expected ${expectedSize}`,
      'PARSE_FAILED'
    );
  }

  return oData;
}

export function compressUtageLzss(iData: Buffer): Buffer {
  const num = iData.length;
  const oData = Buffer.allocUnsafe(num + Math.floor(num / 128) + 16);
  oData.writeInt32LE(num, 0);
  let outPos = 4;

  const mNext = new Int32Array(2304);
  const mPrev = new Int32Array(2304);
  const mPos = new Int32Array(2304);
  const mStack = new Int32Array(2048);
  let mStackPos = 2048;

  for (let j = 2048; j < 2304; j += 1) {
    mNext[j] = j;
    mPrev[j] = j;
  }
  for (let k = 0; k < 2048; k += 1) {
    mStack[k] = k;
  }

  const add = (c: number, pos: number): void => {
    mStackPos -= 1;
    const idx = mStack[mStackPos]!;
    const head = 2048 + c;
    const nextHead = mNext[head]!;
    mNext[idx] = nextHead;
    mPrev[idx] = head;
    mPos[idx] = pos;
    mPrev[nextHead] = idx;
    mNext[head] = idx;
  };

  const remove = (c: number): void => {
    const head = 2048 + c;
    const prev = mPrev[head]!;
    const prevOfPrev = mPrev[prev]!;
    const nextOfPrev = mNext[prev]!;
    mStack[mStackPos] = mNext[prevOfPrev]!;
    mStackPos += 1;
    mNext[prevOfPrev] = nextOfPrev;
    mPrev[nextOfPrev] = prevOfPrev;
  };

  let inPos = 0;
  let litStart = 0;

  while (inPos < num) {
    let bestLen = 0;
    let bestPos = 0;
    const maxLen = Math.min(18, num - inPos);
    let nodeIdx = mNext[2048 + iData[inPos]!]!;

    while (nodeIdx < 2048) {
      const p = mPos[nodeIdx]!;
      let len = 1;
      while (len < maxLen && iData[p + len] === iData[inPos + len]) {
        len += 1;
      }
      if (bestLen < len) {
        bestPos = p;
        bestLen = len;
        if (bestLen === maxLen) break;
      }
      nodeIdx = mNext[nodeIdx]!;
    }

    if (bestLen >= 3) {
      for (let j = 0; j < bestLen; j += 1) {
        const oldPos = inPos + j - 2048;
        if (oldPos >= 0) remove(iData[oldPos]!);
        add(iData[inPos + j]!, inPos + j);
      }
      if (litStart < inPos) {
        const litLen = inPos - litStart;
        oData[outPos++] = litLen - 1;
        iData.copy(oData, outPos, litStart, inPos);
        outPos += litLen;
      }
      const lenCode = bestLen - 3;
      const distCode = inPos - bestPos - 1;
      oData[outPos++] = 0x80 | lenCode | ((distCode & 0x700) >> 4);
      oData[outPos++] = distCode & 0xff;
      inPos += bestLen;
      litStart = inPos;
    } else {
      const oldPos = inPos - 2048;
      if (oldPos >= 0) remove(iData[oldPos]!);
      add(iData[inPos]!, inPos);
      inPos += 1;
      if (inPos - litStart === 128) {
        oData[outPos++] = 127;
        iData.copy(oData, outPos, litStart, inPos);
        outPos += 128;
        litStart = inPos;
      }
    }
  }

  if (litStart < inPos) {
    const litLen = inPos - litStart;
    oData[outPos++] = litLen - 1;
    iData.copy(oData, outPos, litStart, inPos);
    outPos += litLen;
  }

  return Buffer.from(oData.subarray(0, outPos));
}

class DotNetBinaryReader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  readAscii(length: number): string {
    this.ensureAvailable(length, 'magic');
    const s = this.buf.toString('ascii', this.pos, this.pos + length);
    this.pos += length;
    return s;
  }

  readInt32(): number {
    this.ensureAvailable(4, 'int32');
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  readInt64(): bigint {
    this.ensureAvailable(8, 'int64');
    const v = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  read7BitEncodedInt(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      this.ensureAvailable(1, '7-bit encoded int');
      const b = this.buf[this.pos++]!;
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        if (result < 0) {
          throw new SaveCodecError('Negative 7-bit encoded string length in Utage save', 'PARSE_FAILED');
        }
        return result;
      }
      shift += 7;
    }
    throw new SaveCodecError('Malformed 7-bit encoded int in Utage save', 'PARSE_FAILED');
  }

  readString(): string {
    const byteLen = this.read7BitEncodedInt();
    this.ensureAvailable(byteLen, 'string');
    const s = this.buf.toString('utf8', this.pos, this.pos + byteLen);
    this.pos += byteLen;
    return s;
  }

  readBuffer(): Buffer {
    const len = this.readInt32();
    if (len < 0) {
      throw new SaveCodecError(`Negative buffer length (${len}) in Utage save`, 'PARSE_FAILED');
    }
    this.ensureAvailable(len, 'buffer');
    const slice = Buffer.from(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return slice;
  }

  private ensureAvailable(bytes: number, label: string): void {
    if (bytes < 0 || this.pos + bytes > this.buf.length) {
      throw new SaveCodecError(
        `Unexpected EOF while reading Utage ${label} (need ${bytes}B, remaining ${this.remaining}B)`,
        'PARSE_FAILED'
      );
    }
  }
}

class DotNetBinaryWriter {
  private readonly chunks: Buffer[] = [];

  writeAscii(s: string): void {
    this.chunks.push(Buffer.from(s, 'ascii'));
  }

  writeInt32(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(v, 0);
    this.chunks.push(b);
  }

  writeInt64(v: bigint): void {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64LE(v, 0);
    this.chunks.push(b);
  }

  write7BitEncodedInt(v: number): void {
    if (!Number.isInteger(v) || v < 0) {
      throw new SaveCodecError(`Invalid 7-bit encoded int: ${v}`, 'PARSE_FAILED');
    }
    const bytes: number[] = [];
    let u = v >>> 0;
    while (u >= 0x80) {
      bytes.push((u & 0x7f) | 0x80);
      u >>>= 7;
    }
    bytes.push(u);
    this.chunks.push(Buffer.from(bytes));
  }

  writeString(s: string): void {
    const b = Buffer.from(s, 'utf8');
    this.write7BitEncodedInt(b.length);
    if (b.length > 0) this.chunks.push(b);
  }

  writeBuffer(buf: Buffer): void {
    this.writeInt32(buf.length);
    if (buf.length > 0) this.chunks.push(buf);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function parseParamManager(buf: Buffer): UtageParamManager {
  const r = new DotNetBinaryReader(buf);
  const version = r.readInt32();
  if (version !== 0) {
    throw new SaveCodecError(`Unsupported Utage ParamManager version: ${version}`, 'UNSUPPORTED_FORMAT');
  }

  const sheetCount = r.readInt32();
  if (sheetCount < 0 || sheetCount > MAX_PARAM_ENTRIES) {
    throw new SaveCodecError(`Invalid Utage ParamManager sheet count: ${sheetCount}`, 'PARSE_FAILED');
  }

  let totalParams = 0;
  const sheets: UtageParamSheet[] = [];

  for (let i = 0; i < sheetCount; i += 1) {
    const sheetName = r.readString();
    const tblBuf = r.readBuffer();
    const tr = new DotNetBinaryReader(tblBuf);
    const tblVersion = tr.readInt32();
    if (tblVersion !== 0) {
      throw new SaveCodecError(`Unsupported Utage AdvParamStructTbl version: ${tblVersion}`, 'UNSUPPORTED_FORMAT');
    }
    const structCount = tr.readInt32();
    if (structCount < 0 || structCount > MAX_PARAM_ENTRIES) {
      throw new SaveCodecError(`Invalid Utage AdvParamStructTbl count: ${structCount}`, 'PARSE_FAILED');
    }

    const structs: UtageParamStruct[] = [];
    for (let j = 0; j < structCount; j += 1) {
      const structKey = tr.readString();
      const sBuf = tr.readBuffer();
      const sr = new DotNetBinaryReader(sBuf);
      const sVersion = sr.readInt32();
      if (sVersion !== 0) {
        throw new SaveCodecError(`Unsupported Utage AdvParamStruct version: ${sVersion}`, 'UNSUPPORTED_FORMAT');
      }
      const paramCount = sr.readInt32();
      if (paramCount < 0 || paramCount > MAX_PARAM_ENTRIES) {
        throw new SaveCodecError(`Invalid Utage AdvParamStruct param count: ${paramCount}`, 'PARSE_FAILED');
      }
      totalParams += paramCount;
      if (totalParams > MAX_PARAM_ENTRIES) {
        throw new SaveCodecError('Utage ParamManager parameter count exceeded safety limit', 'PARSE_FAILED');
      }

      const params: UtageParamEntry[] = [];
      for (let k = 0; k < paramCount; k += 1) {
        const key = sr.readString();
        const value = sr.readString();
        params.push({ key, value });
      }
      if (sr.remaining !== 0) {
        throw new SaveCodecError(`Trailing bytes in Utage AdvParamStruct: ${sr.remaining}B`, 'PARSE_FAILED');
      }
      structs.push({ structKey, version: sVersion, params });
    }

    if (tr.remaining !== 0) {
      throw new SaveCodecError(`Trailing bytes in Utage AdvParamStructTbl: ${tr.remaining}B`, 'PARSE_FAILED');
    }
    sheets.push({ sheetName, version: tblVersion, structs });
  }

  if (r.remaining !== 0) {
    throw new SaveCodecError(`Trailing bytes in Utage ParamManager: ${r.remaining}B`, 'PARSE_FAILED');
  }

  return { version, sheets };
}

function serializeParamManager(pm: UtageParamManager): Buffer {
  const w = new DotNetBinaryWriter();
  w.writeInt32(pm.version);
  w.writeInt32(pm.sheets.length);
  for (const sheet of pm.sheets) {
    w.writeString(sheet.sheetName);
    const tw = new DotNetBinaryWriter();
    tw.writeInt32(sheet.version);
    tw.writeInt32(sheet.structs.length);
    for (const st of sheet.structs) {
      tw.writeString(st.structKey);
      const sw = new DotNetBinaryWriter();
      sw.writeInt32(st.version);
      sw.writeInt32(st.params.length);
      for (const p of st.params) {
        sw.writeString(p.key);
        sw.writeString(p.value);
      }
      tw.writeBuffer(sw.toBuffer());
    }
    w.writeBuffer(tw.toBuffer());
  }
  return w.toBuffer();
}

export function inferUtageParamScalar(rawValue: string): {
  value: number | string | boolean;
  type: 'number' | 'string' | 'boolean';
} {
  if (rawValue === 'True') return { value: true, type: 'boolean' };
  if (rawValue === 'False') return { value: false, type: 'boolean' };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rawValue)) {
    const n = Number(rawValue);
    if (Number.isFinite(n)) {
      return { value: Object.is(n, -0) ? 0 : n, type: 'number' };
    }
  }
  return { value: rawValue, type: 'string' };
}

function resolveCandidateCryptKeys(options?: SaveCodecOptions): string[] {
  const keys: string[] = [];
  if (typeof options?.utageCryptKey === 'string') {
    keys.push(options.utageCryptKey);
  }
  if (!keys.includes(DEFAULT_UTAGE_CRYPT_KEY)) {
    keys.push(DEFAULT_UTAGE_CRYPT_KEY);
  }
  if (!keys.includes('')) {
    keys.push('');
  }
  return keys;
}

function isValidUtageHeader(prefix: Buffer): boolean {
  if (prefix.length < 8) return false;
  const magic = prefix.toString('ascii', 0, 4);
  const version = prefix.readInt32LE(4);
  if (magic === MAGIC_SAVE) return version >= MIN_SAVE_VERSION;
  if (magic === MAGIC_SYST) return version === SYST_VERSION;
  return false;
}

function findMatchingCryptKey(buffer: Buffer, options?: SaveCodecOptions): string | null {
  const maxBytes = resolveMaxDecompressedBytes(options);
  const headerSlice = buffer.length > 64 ? buffer.subarray(0, 64) : buffer;

  for (const candidateKey of resolveCandidateCryptKeys(options)) {
    const keyBuf = Buffer.from(candidateKey, 'utf8');
    const decryptedHeader = decryptUtageXor(keyBuf, headerSlice);
    const probe = decompressUtageLzssPrefix(decryptedHeader, 8, maxBytes);
    if (probe && isValidUtageHeader(probe.prefix)) {
      return candidateKey;
    }
  }
  return null;
}

function buildDtoProjection(meta: UtageWireMeta): Record<string, unknown> {
  const dto = createSafeDict();
  dto.$type = 'UnityUtageSave';
  dto.magic = meta.magic;
  dto.version = meta.version;
  if (meta.magic === MAGIC_SAVE) {
    dto.title = meta.title ?? '';
  }

  const paramsDto = createSafeDict();
  if (meta.paramManager) {
    for (const sheet of meta.paramManager.sheets) {
      if (isDangerousKey(sheet.sheetName)) continue;
      if (sheet.structs.length === 1 && sheet.structs[0]!.structKey === '') {
        const flat = createSafeDict();
        for (const p of sheet.structs[0]!.params) {
          if (isDangerousKey(p.key)) continue;
          flat[p.key] = inferUtageParamScalar(p.value).value;
        }
        paramsDto[sheet.sheetName] = flat;
      } else {
        const sheetDto = createSafeDict();
        for (const st of sheet.structs) {
          if (isDangerousKey(st.structKey)) continue;
          const row = createSafeDict();
          for (const p of st.params) {
            if (isDangerousKey(p.key)) continue;
            row[p.key] = inferUtageParamScalar(p.value).value;
          }
          sheetDto[st.structKey] = row;
        }
        paramsDto[sheet.sheetName] = sheetDto;
      }
    }
  }
  dto.params = paramsDto;

  Object.defineProperty(dto, UTAGE_WIRE_META, {
    value: meta,
    enumerable: false,
    writable: true,
    configurable: true,
  });

  return dto;
}

export class UnityUtageSaveCodec {
  static sniff(buffer: Buffer, options?: SaveCodecOptions): boolean {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
    return findMatchingCryptKey(buffer, options) !== null;
  }

  static decode(buffer: Buffer, context?: SaveCodecContext): Record<string, unknown> {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
      throw new SaveCodecError('Invalid or truncated Utage save buffer', 'PARSE_FAILED');
    }

    const options = context?.options;
    const matchedKey = findMatchingCryptKey(buffer, options);
    if (matchedKey === null) {
      // Distinguish SAVE_TOO_LARGE from format mismatch before rejecting
      for (const candidateKey of resolveCandidateCryptKeys(options)) {
        const keyBuf = Buffer.from(candidateKey, 'utf8');
        const decryptedHeader = decryptUtageXor(keyBuf, buffer.subarray(0, Math.min(buffer.length, 64)));
        const maxBytes = resolveMaxDecompressedBytes(options);
        if (maxBytes !== undefined && decryptedHeader.length >= 4) {
          const expectedSize = decryptedHeader.readInt32LE(0);
          if (expectedSize > maxBytes) {
            const probeUnbounded = decompressUtageLzssPrefix(decryptedHeader, 8, undefined);
            if (probeUnbounded && isValidUtageHeader(probeUnbounded.prefix)) {
              throw new SaveCodecError(
                formatSaveTooLargeCodecMessage(expectedSize, maxBytes, 'Utage save payload'),
                'DECOMPRESSION_FAILED'
              );
            }
          }
        }
      }
      throw new SaveCodecError('Buffer is not a valid Unity Utage save file', 'UNSUPPORTED_FORMAT');
    }

    const keyBuf = Buffer.from(matchedKey, 'utf8');
    const decrypted = decryptUtageXor(keyBuf, buffer);
    const decompressed = decompressUtageLzss(decrypted, options);

    const r = new DotNetBinaryReader(decompressed);
    const magic = r.readAscii(4);
    const version = r.readInt32();

    if (magic !== MAGIC_SAVE && magic !== MAGIC_SYST) {
      throw new SaveCodecError(`Unexpected Utage magic header: ${magic}`, 'UNSUPPORTED_FORMAT');
    }
    if (magic === MAGIC_SAVE && version < MIN_SAVE_VERSION) {
      throw new SaveCodecError(`Unsupported Utage Save version: ${version}`, 'UNSUPPORTED_FORMAT');
    }
    if (magic === MAGIC_SYST && version !== SYST_VERSION) {
      throw new SaveCodecError(`Unsupported Utage Syst version: ${version}`, 'UNSUPPORTED_FORMAT');
    }

    let dateTicks: bigint | undefined;
    let pngBytes: Buffer | undefined;
    let title: string | undefined;

    if (magic === MAGIC_SAVE) {
      dateTicks = r.readInt64();
      pngBytes = r.readBuffer();
      title = r.readString();
    }

    const entryCount = r.readInt32();
    if (entryCount < 0 || entryCount > 4096) {
      throw new SaveCodecError(`Invalid Utage BinaryBuffer count: ${entryCount}`, 'PARSE_FAILED');
    }

    const entries: UtageBinaryEntry[] = [];
    let paramManager: UtageParamManager | null = null;

    for (let i = 0; i < entryCount; i += 1) {
      const key = r.readString();
      const data = r.readBuffer();
      entries.push({ key, data });
      if (key === PARAM_MANAGER_SAVE_KEY && paramManager === null) {
        paramManager = parseParamManager(data);
      }
    }

    if (r.remaining !== 0) {
      throw new SaveCodecError(`Trailing bytes in Utage save stream: ${r.remaining}B`, 'PARSE_FAILED');
    }

    const meta: UtageWireMeta = {
      magic,
      version,
      cryptKey: matchedKey,
      dateTicks,
      pngBytes,
      title,
      entries,
      paramManager,
    };

    return buildDtoProjection(meta);
  }

  static encode(jsonData: Record<string, unknown>, context?: SaveCodecContext): Buffer {
    const meta = (jsonData as Record<symbol, unknown> | null | undefined)?.[UTAGE_WIRE_META] as
      | UtageWireMeta
      | undefined;
    if (!meta) {
      throw new SaveCodecError(
        'Cannot encode Unity Utage save without UTAGE_WIRE_META backing state',
        'PARSE_FAILED'
      );
    }

    const w = new DotNetBinaryWriter();
    w.writeAscii(meta.magic);
    w.writeInt32(meta.version);

    if (meta.magic === MAGIC_SAVE) {
      w.writeInt64(meta.dateTicks ?? 0n);
      w.writeBuffer(meta.pngBytes ?? Buffer.alloc(0));
      w.writeString(meta.title ?? '');
    }

    w.writeInt32(meta.entries.length);
    let wroteParamManager = false;
    for (const entry of meta.entries) {
      w.writeString(entry.key);
      if (entry.key === PARAM_MANAGER_SAVE_KEY && meta.paramManager && !wroteParamManager) {
        w.writeBuffer(serializeParamManager(meta.paramManager));
        wroteParamManager = true;
      } else {
        w.writeBuffer(entry.data);
      }
    }

    const uncompressed = w.toBuffer();
    const compressed = compressUtageLzss(uncompressed);
    const cryptKey =
      typeof context?.options?.utageCryptKey === 'string'
        ? context.options.utageCryptKey
        : meta.cryptKey;
    return encryptUtageXor(Buffer.from(cryptKey, 'utf8'), compressed);
  }
}
