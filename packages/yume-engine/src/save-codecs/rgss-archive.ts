import path from 'node:path';
import type { EngineLogger, IFileHandle, IFileSystem } from '../types.js';
import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { safeLog } from './safe-log.js';

const RGSSAD_MAGIC = 'RGSSAD\x00';
const INITIAL_V1_KEY = 0xdeadcafe;
const V1_READ_AHEAD_BYTES = 512;
const V3_READ_AHEAD_BYTES = 65_536;
const DEFAULT_MAX_TABLE_ENTRIES = 50_000;
const DEFAULT_MAX_NAME_BYTES = 4096;

let utf8FatalDecoder: TextDecoder | null = null;
let shiftJisDecoder: TextDecoder | null = null;

function getUtf8FatalDecoder(): TextDecoder {
  if (!utf8FatalDecoder) {
    utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
  }
  return utf8FatalDecoder;
}

function getShiftJisDecoder(): TextDecoder {
  if (!shiftJisDecoder) {
    shiftJisDecoder = new TextDecoder('shift_jis', { fatal: false });
  }
  return shiftJisDecoder;
}

function basenameOf(p: string): string {
  return path.posix.basename(p.replace(/\\/g, '/'));
}

function advanceKey(key: number): number {
  return (Math.imul(key, 7) + 3) >>> 0;
}

function normalizeVirtualPath(raw: string): string {
  let normalized = raw.replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function decodeVirtualPath(
  nameBytes: Uint8Array,
  archivePath: string,
  logger: EngineLogger | undefined,
  warnedNonUtf8: { value: boolean }
): string {
  let decoded: string;
  try {
    decoded = getUtf8FatalDecoder().decode(nameBytes);
  } catch {
    if (!warnedNonUtf8.value) {
      warnedNonUtf8.value = true;
      safeLog(
        logger,
        'warn',
        '[rgss-archive] Non-UTF-8 archive entry name; falling back to Shift_JIS',
        { archiveName: basenameOf(archivePath) }
      );
    }
    decoded = getShiftJisDecoder().decode(nameBytes);
  }

  if (decoded.includes('\0')) {
    throw new SaveCodecError('Invalid RGSS archive entry path (null byte)', 'PARSE_FAILED');
  }

  const normalized = normalizeVirtualPath(decoded);
  const segments = normalized.split('/');
  if (segments.includes('..')) {
    throw new SaveCodecError('Invalid RGSS archive entry path (path traversal)', 'PARSE_FAILED');
  }

  return normalized;
}

export interface RgssArchiveOptions {
  logger?: EngineLogger;
  maxTableEntries?: number;
  maxNameBytes?: number;
  maxEntryBytes?: number;
  maxBufferSizeBytes?: number;
  allowLargeSaves?: boolean;
  shouldCancel?: () => boolean;
}

export interface RgssArchiveEntryMeta {
  path: string;
  dataOffset: number;
  entrySize: number;
  startKey: number;
}

export interface RgssArchiveEntryData {
  path: string;
  data: Buffer;
}

export interface RgssArchiveEntryError {
  path: string;
  error: SaveCodecError;
}

export type RgssArchiveBatchResult = RgssArchiveEntryData | RgssArchiveEntryError | null;

class BufferedArchiveReader {
  private readonly handle: IFileHandle;
  private readonly fileSize: number;
  private readonly windowSize: number;
  private filePos: number;
  private buf: Buffer;
  private bufStart: number;
  private view: DataView;

  constructor(handle: IFileHandle, fileSize: number, windowSize: number, initialOffset: number) {
    this.handle = handle;
    this.fileSize = fileSize;
    this.windowSize = windowSize;
    this.filePos = initialOffset;
    this.buf = Buffer.alloc(0);
    this.bufStart = initialOffset;
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  get offset(): number {
    return this.filePos;
  }

  get remaining(): number {
    return this.bufStart + this.buf.length - this.filePos;
  }

  private get relPos(): number {
    return this.filePos - this.bufStart;
  }

  async ensure(neededBytes: number): Promise<void> {
    if (neededBytes <= 0) return;
    if (this.filePos + neededBytes > this.fileSize) {
      throw new SaveCodecError('Unexpected EOF while reading RGSS archive', 'PARSE_FAILED');
    }
    if (this.remaining >= neededBytes) {
      return;
    }

    const toRead = Math.min(Math.max(this.windowSize, neededBytes), this.fileSize - this.filePos);
    const chunk = await this.handle.read(this.filePos, toRead);
    if (chunk.length === 0 || chunk.length < neededBytes) {
      throw new SaveCodecError('Truncated RGSS archive header or entry table', 'PARSE_FAILED');
    }

    this.bufStart = this.filePos;
    this.buf = chunk;
    this.view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }

  readUint32LE(): number {
    return this.view.getUint32(this.relPos, true);
  }

  readUint32LEAt(relOffset: number): number {
    return this.view.getUint32(this.relPos + relOffset, true);
  }

  sliceBytes(length: number): Uint8Array {
    const start = this.relPos;
    return this.buf.subarray(start, start + length);
  }

  advance(bytes: number): void {
    this.filePos += bytes;
  }

  seek(newOffset: number): void {
    this.filePos = newOffset;
  }
}

function resolveMaxEntryBytesLimit(options?: RgssArchiveOptions): number | undefined {
  if (options?.maxEntryBytes !== undefined) {
    if (Number.isFinite(options.maxEntryBytes) && options.maxEntryBytes >= 0) {
      return Math.trunc(options.maxEntryBytes);
    }
    return undefined;
  }
  return resolveMaxDecompressedBytes(options);
}

async function scanArchiveTable(
  handle: IFileHandle,
  fileSize: number,
  archivePath: string,
  options?: RgssArchiveOptions
): Promise<RgssArchiveEntryMeta[]> {
  if (fileSize < 8) {
    throw new SaveCodecError('Invalid RGSS archive header (file too small)', 'PARSE_FAILED');
  }

  const header = await handle.read(0, 8);
  if (header.length !== 8) {
    throw new SaveCodecError('Truncated RGSS archive header', 'PARSE_FAILED');
  }

  const magic = header.subarray(0, 7).toString('latin1');
  if (magic !== RGSSAD_MAGIC) {
    throw new SaveCodecError('Invalid RGSS archive magic signature', 'PARSE_FAILED');
  }

  const version = header[7]!;
  if (version !== 1 && version !== 3) {
    throw new SaveCodecError(`Unsupported RGSS archive version: ${version}`, 'UNSUPPORTED_FORMAT');
  }

  const maxTableEntries = options?.maxTableEntries ?? DEFAULT_MAX_TABLE_ENTRIES;
  const maxNameBytes = options?.maxNameBytes ?? DEFAULT_MAX_NAME_BYTES;
  const warnedNonUtf8 = { value: false };
  const entries: RgssArchiveEntryMeta[] = [];

  if (version === 1) {
    const reader = new BufferedArchiveReader(handle, fileSize, V1_READ_AHEAD_BYTES, 8);
    let key = INITIAL_V1_KEY >>> 0;

    while (reader.offset < fileSize) {
      if (options?.shouldCancel?.()) {
        throw new SaveCodecError('RGSS archive scan cancelled', 'PARSE_FAILED');
      }
      if (entries.length >= maxTableEntries) {
        throw new SaveCodecError('RGSS archive entry table exceeds maximum entry limit', 'PARSE_FAILED');
      }

      await reader.ensure(4);
      const nameLen = (reader.readUint32LE() ^ key) >>> 0;
      key = advanceKey(key);
      reader.advance(4);

      if (nameLen > maxNameBytes) {
        throw new SaveCodecError('RGSS archive entry name exceeds maximum length', 'PARSE_FAILED');
      }
      if (nameLen > fileSize - reader.offset) {
        throw new SaveCodecError('Truncated RGSS archive entry name', 'PARSE_FAILED');
      }

      // Read name + 4-byte entrySize together when falling back beyond 512-byte window
      if (reader.remaining < nameLen) {
        const needed = nameLen + 4 <= fileSize - reader.offset ? nameLen + 4 : nameLen;
        await reader.ensure(needed);
      }

      const rawName = reader.sliceBytes(nameLen);
      const nameBytes = new Uint8Array(nameLen);
      for (let i = 0; i < nameLen; i += 1) {
        nameBytes[i] = rawName[i]! ^ (key & 0xff);
        key = advanceKey(key);
      }
      reader.advance(nameLen);

      await reader.ensure(4);
      const entrySize = (reader.readUint32LE() ^ key) >>> 0;
      key = advanceKey(key);
      reader.advance(4);

      if (entrySize > fileSize - reader.offset) {
        throw new SaveCodecError('Truncated RGSS archive entry payload', 'PARSE_FAILED');
      }

      const virtualPath = decodeVirtualPath(nameBytes, archivePath, options?.logger, warnedNonUtf8);
      entries.push({
        path: virtualPath,
        dataOffset: reader.offset,
        entrySize,
        startKey: key,
      });

      reader.seek(reader.offset + entrySize);
    }

    return entries;
  }

  // Version 3 (RGSS3A)
  const reader = new BufferedArchiveReader(handle, fileSize, V3_READ_AHEAD_BYTES, 8);
  await reader.ensure(4);
  const seed = reader.readUint32LE();
  reader.advance(4);
  const tableKey = (Math.imul(seed, 9) + 3) >>> 0;

  let tableEndPos: number | null = null;

  while (reader.offset < fileSize) {
    if (options?.shouldCancel?.()) {
      throw new SaveCodecError('RGSS archive scan cancelled', 'PARSE_FAILED');
    }
    if (entries.length >= maxTableEntries) {
      throw new SaveCodecError('RGSS archive entry table exceeds maximum entry limit', 'PARSE_FAILED');
    }

    // Check 4-byte offset before reading remaining 12 header bytes
    await reader.ensure(4);
    const offset = (reader.readUint32LE() ^ tableKey) >>> 0;
    if (offset === 0) {
      reader.advance(4);
      tableEndPos = reader.offset;
      break;
    }

    await reader.ensure(16);
    const size = (reader.readUint32LEAt(4) ^ tableKey) >>> 0;
    const startKey = (reader.readUint32LEAt(8) ^ tableKey) >>> 0;
    const nameLen = (reader.readUint32LEAt(12) ^ tableKey) >>> 0;
    reader.advance(16);

    if (nameLen > maxNameBytes) {
      throw new SaveCodecError('RGSS archive entry name exceeds maximum length', 'PARSE_FAILED');
    }
    if (nameLen > fileSize - reader.offset) {
      throw new SaveCodecError('Truncated RGSS3A entry name', 'PARSE_FAILED');
    }

    await reader.ensure(nameLen);
    const rawName = reader.sliceBytes(nameLen);
    const nameBytes = new Uint8Array(nameLen);
    for (let i = 0; i < nameLen; i += 1) {
      nameBytes[i] = rawName[i]! ^ ((tableKey >>> ((i % 4) * 8)) & 0xff);
    }
    reader.advance(nameLen);

    const virtualPath = decodeVirtualPath(nameBytes, archivePath, options?.logger, warnedNonUtf8);
    entries.push({
      path: virtualPath,
      dataOffset: offset,
      entrySize: size,
      startKey,
    });
  }

  if (tableEndPos === null) {
    throw new SaveCodecError('Truncated RGSS3A entry table (missing zero terminator)', 'PARSE_FAILED');
  }

  for (const entry of entries) {
    if (entry.dataOffset < tableEndPos) {
      throw new SaveCodecError('Invalid RGSS3A entry offset before table end', 'PARSE_FAILED');
    }
    if (entry.dataOffset + entry.entrySize > fileSize) {
      throw new SaveCodecError('RGSS3A entry extends beyond archive EOF', 'PARSE_FAILED');
    }
  }

  return entries;
}

async function readAndDecryptEntry(
  handle: IFileHandle,
  entry: RgssArchiveEntryMeta,
  maxEntryBytes: number | undefined,
  shouldCancel?: () => boolean
): Promise<Buffer> {
  if (shouldCancel?.()) {
    throw new SaveCodecError('RGSS archive entry read cancelled', 'PARSE_FAILED');
  }
  if (maxEntryBytes !== undefined && entry.entrySize > maxEntryBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(entry.entrySize, maxEntryBytes, 'RGSS archive entry'),
      'PARSE_FAILED'
    );
  }
  if (entry.entrySize === 0) {
    return Buffer.alloc(0);
  }

  const chunk = await handle.read(entry.dataOffset, entry.entrySize);
  if (chunk.length !== entry.entrySize) {
    throw new SaveCodecError('Truncated RGSS archive entry payload', 'PARSE_FAILED');
  }

  const out = Buffer.alloc(entry.entrySize);
  chunk.copy(out, 0, 0, entry.entrySize);

  let key = entry.startKey >>> 0;
  for (let i = 0; i < out.length; i += 1) {
    const shift = (i & 3) * 8;
    out[i] = out[i]! ^ ((key >>> shift) & 0xff);
    if ((i & 3) === 3) {
      key = advanceKey(key);
    }
  }

  return out;
}

function buildEntryIndex(entries: RgssArchiveEntryMeta[]): Map<string, RgssArchiveEntryMeta> {
  const index = new Map<string, RgssArchiveEntryMeta>();
  for (const entry of entries) {
    const key = entry.path.toLowerCase();
    if (!index.has(key)) {
      index.set(key, entry);
    }
  }
  return index;
}

export class RgssArchiveReader {
  private readonly options?: RgssArchiveOptions;

  constructor(options?: RgssArchiveOptions) {
    this.options = options;
  }

  async readEntry(
    archivePath: string,
    targetVirtualPaths: string[],
    fs: IFileSystem,
    options?: RgssArchiveOptions
  ): Promise<RgssArchiveEntryData | null> {
    return readArchiveEntry(archivePath, targetVirtualPaths, fs, options ?? this.options);
  }

  async readEntries(
    archivePath: string,
    targetVirtualPathGroups: string[][],
    fs: IFileSystem,
    options?: RgssArchiveOptions
  ): Promise<RgssArchiveBatchResult[]> {
    return readArchiveEntries(archivePath, targetVirtualPathGroups, fs, options ?? this.options);
  }

  static async resolveCandidateArchives(
    exeDir: string,
    fs: IFileSystem,
    exePath?: string
  ): Promise<string[]> {
    let dirEntries: string[];
    try {
      dirEntries = await fs.readdir(exeDir);
    } catch {
      return [];
    }

    const archiveFiles = dirEntries.filter((name) => /\.(rgss3a|rgss2a|rgssad)$/i.test(name));
    if (archiveFiles.length === 0) {
      return [];
    }

    const byLower = new Map<string, string>();
    for (const name of archiveFiles) {
      const lower = name.toLowerCase();
      if (!byLower.has(lower)) {
        byLower.set(lower, name);
      }
    }

    const orderedNames: string[] = [];
    const seen = new Set<string>();
    const addByLower = (lowerName: string) => {
      const actual = byLower.get(lowerName);
      if (actual && !seen.has(actual)) {
        seen.add(actual);
        orderedNames.push(actual);
      }
    };

    addByLower('game.rgss3a');
    addByLower('game.rgss2a');
    addByLower('game.rgssad');

    if (exePath) {
      const exeBase = basenameOf(exePath);
      const stem = exeBase.replace(/\.(exe|x86_64|x86|appimage|sh|bin|app)$/i, '').toLowerCase();
      if (stem) {
        addByLower(`${stem}.rgss3a`);
        addByLower(`${stem}.rgss2a`);
        addByLower(`${stem}.rgssad`);
      }
    }

    const remaining = archiveFiles
      .filter((name) => !seen.has(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of remaining) {
      seen.add(name);
      orderedNames.push(name);
    }

    const cleanDir = exeDir.replace(/[\\/]+$/, '');
    const sep = cleanDir.includes('\\') && !cleanDir.includes('/') ? '\\' : '/';
    return orderedNames.map((name) => `${cleanDir}${sep}${name}`);
  }
}

export async function readArchiveEntry(
  archivePath: string,
  targetVirtualPaths: string[],
  fs: IFileSystem,
  options?: RgssArchiveOptions
): Promise<RgssArchiveEntryData | null> {
  const [result] = await readArchiveEntries(archivePath, [targetVirtualPaths], fs, options);
  if (!result) {
    return null;
  }
  if ('error' in result) {
    throw result.error;
  }
  return result;
}

export async function readArchiveEntries(
  archivePath: string,
  targetVirtualPathGroups: string[][],
  fs: IFileSystem,
  options?: RgssArchiveOptions
): Promise<RgssArchiveBatchResult[]> {
  const stat = await fs.stat(archivePath);
  if (!stat.isFile()) {
    throw new SaveCodecError('RGSS archive path is not a file', 'PARSE_FAILED');
  }

  let handle: IFileHandle | null = null;
  try {
    handle = await fs.open(archivePath);
    const entries = await scanArchiveTable(handle, stat.size, archivePath, options);
    const index = buildEntryIndex(entries);
    const maxEntryBytes = resolveMaxEntryBytesLimit(options);
    const results: RgssArchiveBatchResult[] = [];

    for (const group of targetVirtualPathGroups) {
      let matched: RgssArchiveEntryMeta | undefined;
      for (const candidate of group) {
        const key = normalizeVirtualPath(candidate).toLowerCase();
        const found = index.get(key);
        if (found) {
          matched = found;
          break;
        }
      }

      if (!matched) {
        results.push(null);
        continue;
      }

      try {
        const data = await readAndDecryptEntry(handle, matched, maxEntryBytes, options?.shouldCancel);
        results.push({ path: matched.path, data });
      } catch (err: unknown) {
        if (err instanceof SaveCodecError) {
          results.push({ path: matched.path, error: err });
        } else {
          results.push({
            path: matched.path,
            error: new SaveCodecError(
              err instanceof Error ? err.message : 'Failed to read RGSS archive entry',
              'PARSE_FAILED',
              { cause: err }
            ),
          });
        }
      }
    }

    return results;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}
