import { PassThrough, Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { AddonError, isAddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { dirnameCrossPlatform } from './path-utils.js';

export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 ** 3;
export const DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES = 16 * 1024 ** 3;
export const DEFAULT_MAX_ENTRY_BUFFER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DISK_SPACE_HEADROOM_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
export const DEFAULT_MAX_COMPRESSION_RATIO = 100;
export const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_EOCD_TAIL_BYTES = 65_577; // 65,535 max comment + 22 EOCD + 20 ZIP64 EOCD Locator
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_FILE_TYPE_MASK = 0o170000;
const DOS_DEVICE_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

export interface ZipExtractorOptions {
  readonly maxUncompressedBytes?: number;
  readonly maxEntries?: number;
  readonly maxCompressionRatio?: number;
  readonly diskSpaceHeadroomBytes?: number;
  readonly signal?: AbortSignal;
}

interface CentralDirectoryEntry {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
}

interface ParsedCentralDirectory {
  readonly archiveSize: number;
  readonly entries: readonly CentralDirectoryEntry[];
  readonly totalDeclaredUncompressedBytes: number;
}

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number (got ${String(value)})`);
  }
}

function assertNonNegativeFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number (got ${String(value)})`);
  }
}

function bigIntToSafeNumber(
  value: bigint,
  fieldName: string,
  operation: string,
  entryName?: string
): number {
  if (value < 0n || value > MAX_SAFE_BIGINT) {
    throw new AddonError(
      'ARCHIVE_SECURITY_VIOLATION',
      `ZIP64 field "${fieldName}" exceeds Number.MAX_SAFE_INTEGER`,
      entryName !== undefined ? { operation, entryName } : { operation }
    );
  }
  return Number(value);
}

function parseZip64ExtraField(
  extraBuf: Buffer,
  needs: {
    readonly uncompressedSize: boolean;
    readonly compressedSize: boolean;
    readonly localHeaderOffset: boolean;
  },
  entryName: string
): {
  readonly uncompressedSize?: number;
  readonly compressedSize?: number;
  readonly localHeaderOffset?: number;
} {
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    const dataEnd = dataStart + dataSize;

    if (dataEnd > extraBuf.length) {
      throw new AddonError(
        'ARCHIVE_SECURITY_VIOLATION',
        `Malformed ZIP extra field extending past buffer for "${entryName}"`,
        { operation: 'zip.parseZip64ExtraField', entryName }
      );
    }

    if (headerId === ZIP64_EXTRA_FIELD_ID) {
      let fieldPos = dataStart;
      let uncompressedSize: number | undefined;
      let compressedSize: number | undefined;
      let localHeaderOffset: number | undefined;

      if (needs.uncompressedSize) {
        if (fieldPos + 8 > dataEnd) {
          throw new AddonError(
            'ARCHIVE_SECURITY_VIOLATION',
            `Truncated ZIP64 extra field (uncompressedSize) for "${entryName}"`,
            { operation: 'zip.parseZip64ExtraField', entryName }
          );
        }
        uncompressedSize = bigIntToSafeNumber(
          extraBuf.readBigUInt64LE(fieldPos),
          'uncompressedSize',
          'zip.parseZip64ExtraField',
          entryName
        );
        fieldPos += 8;
      }

      if (needs.compressedSize) {
        if (fieldPos + 8 > dataEnd) {
          throw new AddonError(
            'ARCHIVE_SECURITY_VIOLATION',
            `Truncated ZIP64 extra field (compressedSize) for "${entryName}"`,
            { operation: 'zip.parseZip64ExtraField', entryName }
          );
        }
        compressedSize = bigIntToSafeNumber(
          extraBuf.readBigUInt64LE(fieldPos),
          'compressedSize',
          'zip.parseZip64ExtraField',
          entryName
        );
        fieldPos += 8;
      }

      if (needs.localHeaderOffset) {
        if (fieldPos + 8 > dataEnd) {
          throw new AddonError(
            'ARCHIVE_SECURITY_VIOLATION',
            `Truncated ZIP64 extra field (localHeaderOffset) for "${entryName}"`,
            { operation: 'zip.parseZip64ExtraField', entryName }
          );
        }
        localHeaderOffset = bigIntToSafeNumber(
          extraBuf.readBigUInt64LE(fieldPos),
          'localHeaderOffset',
          'zip.parseZip64ExtraField',
          entryName
        );
        fieldPos += 8;
      }

      return { uncompressedSize, compressedSize, localHeaderOffset };
    }

    pos = dataEnd;
  }

  throw new AddonError(
    'ARCHIVE_SECURITY_VIOLATION',
    `Missing ZIP64 Extended Information Extra Field (0x0001) for "${entryName}"`,
    { operation: 'zip.parseZip64ExtraField', entryName }
  );
}

function validateEntryName(rawNameBuf: Buffer): string {
  if (rawNameBuf.includes(0x00)) {
    throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP entry filename contains a null byte', {
      operation: 'zip.validateEntryName',
    });
  }

  const normalized = rawNameBuf.toString('utf8').replace(/\\/g, '/');
  if (normalized.length === 0) {
    throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP entry has empty filename', {
      operation: 'zip.validateEntryName',
    });
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new AddonError(
      'ARCHIVE_SECURITY_VIOLATION',
      `ZIP entry "${normalized}" is an absolute or drive-prefixed path`,
      { operation: 'zip.validateEntryName', entryName: normalized }
    );
  }
  if (normalized.includes(':')) {
    throw new AddonError(
      'ARCHIVE_SECURITY_VIOLATION',
      `ZIP entry "${normalized}" contains disallowed NTFS ADS colon`,
      { operation: 'zip.validateEntryName', entryName: normalized }
    );
  }

  const trimmed = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new AddonError(
        'ARCHIVE_SECURITY_VIOLATION',
        `ZIP entry "${normalized}" contains path traversal segment "${seg}"`,
        { operation: 'zip.validateEntryName', entryName: normalized }
      );
    }
    if (seg.length > 0 && DOS_DEVICE_PATTERN.test(seg)) {
      throw new AddonError(
        'ARCHIVE_SECURITY_VIOLATION',
        `ZIP entry "${normalized}" uses reserved Windows DOS device name "${seg}"`,
        { operation: 'zip.validateEntryName', entryName: normalized }
      );
    }
  }

  return normalized;
}

export class ZipExtractor {
  private readonly fs: IAddonFileSystem;
  private readonly maxUncompressedBytes: number;
  private readonly maxEntries: number;
  private readonly maxCompressionRatio: number;
  private readonly diskSpaceHeadroomBytes: number;
  private readonly defaultSignal?: AbortSignal;

  constructor(fs?: IAddonFileSystem, options?: ZipExtractorOptions) {
    const maxUncompressedBytes = options?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
    const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
    const maxCompressionRatio = options?.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;
    const diskSpaceHeadroomBytes = options?.diskSpaceHeadroomBytes ?? DEFAULT_DISK_SPACE_HEADROOM_BYTES;

    assertPositiveFinite(maxUncompressedBytes, 'maxUncompressedBytes');
    assertPositiveFinite(maxEntries, 'maxEntries');
    assertPositiveFinite(maxCompressionRatio, 'maxCompressionRatio');
    assertNonNegativeFinite(diskSpaceHeadroomBytes, 'diskSpaceHeadroomBytes');

    this.fs = fs ?? new NodeAddonFileSystem();
    this.maxUncompressedBytes = maxUncompressedBytes;
    this.maxEntries = maxEntries;
    this.maxCompressionRatio = maxCompressionRatio;
    this.diskSpaceHeadroomBytes = diskSpaceHeadroomBytes;
    this.defaultSignal = options?.signal;
  }

  private async readCentralDirectory(
    archivePath: string,
    signal?: AbortSignal
  ): Promise<ParsedCentralDirectory> {
    signal?.throwIfAborted();

    const { size: archiveSize } = await this.fs.stat(archivePath);
    if (archiveSize < 22) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Archive is too small to be a valid ZIP', {
        operation: 'zip.readEocd',
      });
    }

    const tailLen = Math.min(archiveSize, MAX_EOCD_TAIL_BYTES);
    const tailStart = archiveSize - tailLen;
    const tail = await this.fs.readRange(archivePath, tailStart, tailLen);
    if (tail.length !== tailLen) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Short read while reading ZIP EOCD tail', {
        operation: 'zip.readEocd',
      });
    }

    let eocdPos = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tail.length) {
          eocdPos = i;
          break;
        }
      }
    }

    if (eocdPos === -1) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP End of Central Directory signature not found', {
        operation: 'zip.readEocd',
      });
    }

    let entryCount = tail.readUInt16LE(eocdPos + 10);
    let cdSize = tail.readUInt32LE(eocdPos + 12);
    let cdOffset = tail.readUInt32LE(eocdPos + 16);

    const hasZip64Sentinel =
      entryCount === ZIP64_SENTINEL_16 ||
      cdSize === ZIP64_SENTINEL_32 ||
      cdOffset === ZIP64_SENTINEL_32;

    if (hasZip64Sentinel) {
      if (eocdPos < 20) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP64 EOCD Locator out of bounds', {
          operation: 'zip.readZip64Locator',
        });
      }

      const locatorPos = eocdPos - 20;
      if (tail.readUInt32LE(locatorPos) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP64 EOCD Locator signature not found', {
          operation: 'zip.readZip64Locator',
        });
      }

      const zip64EocdOffset = bigIntToSafeNumber(
        tail.readBigUInt64LE(locatorPos + 8),
        'zip64EocdOffset',
        'zip.readZip64Locator'
      );
      const locatorAbsoluteOffset = tailStart + locatorPos;
      if (
        zip64EocdOffset < 0 ||
        zip64EocdOffset + 56 > locatorAbsoluteOffset ||
        zip64EocdOffset + 56 > archiveSize
      ) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP64 EOCD offset out of bounds', {
          operation: 'zip.readZip64Eocd',
        });
      }

      const zip64Eocd = await this.fs.readRange(archivePath, zip64EocdOffset, 56);
      if (zip64Eocd.length !== 56 || zip64Eocd.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Invalid ZIP64 End of Central Directory record', {
          operation: 'zip.readZip64Eocd',
        });
      }

      const zip64RecordSize = zip64Eocd.readBigUInt64LE(4);
      if (
        zip64RecordSize < 44n ||
        zip64RecordSize > MAX_SAFE_BIGINT ||
        BigInt(zip64EocdOffset) + 12n + zip64RecordSize > BigInt(locatorAbsoluteOffset)
      ) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Malformed ZIP64 EOCD record size', {
          operation: 'zip.readZip64Eocd',
        });
      }

      entryCount = bigIntToSafeNumber(
        zip64Eocd.readBigUInt64LE(32),
        'entryCount',
        'zip.readZip64Eocd'
      );
      cdSize = bigIntToSafeNumber(
        zip64Eocd.readBigUInt64LE(40),
        'cdSize',
        'zip.readZip64Eocd'
      );
      cdOffset = bigIntToSafeNumber(
        zip64Eocd.readBigUInt64LE(48),
        'cdOffset',
        'zip.readZip64Eocd'
      );
    }

    if (entryCount > this.maxEntries) {
      throw new AddonError(
        'ARCHIVE_LIMIT_EXCEEDED',
        `ZIP entry count (${entryCount}) exceeds maxEntries (${this.maxEntries})`,
        { operation: 'zip.readEocd' }
      );
    }

    if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES) {
      throw new AddonError(
        'ARCHIVE_LIMIT_EXCEEDED',
        `ZIP Central Directory size (${cdSize}) exceeds MAX_CENTRAL_DIRECTORY_BYTES (${MAX_CENTRAL_DIRECTORY_BYTES})`,
        { operation: 'zip.readCentralDirectory' }
      );
    }

    if (cdOffset < 0 || cdOffset + cdSize > archiveSize || cdOffset + cdSize > Number.MAX_SAFE_INTEGER) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP Central Directory offset/size out of bounds', {
        operation: 'zip.readCentralDirectory',
      });
    }

    const cdBuf = await this.fs.readRange(archivePath, cdOffset, cdSize);
    if (cdBuf.length !== cdSize) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Short read while reading ZIP Central Directory', {
        operation: 'zip.readCentralDirectory',
      });
    }

    const entries: CentralDirectoryEntry[] = [];
    let offset = 0;
    let totalDeclaredUncompressedBytes = 0;

    for (let i = 0; i < entryCount; i++) {
      if (offset + 46 > cdBuf.length || cdBuf.readUInt32LE(offset) !== CD_SIGNATURE) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Truncated or malformed ZIP Central Directory entry', {
          operation: 'zip.parseCentralDirectory',
        });
      }

      const compressionMethod = cdBuf.readUInt16LE(offset + 10);
      let compressedSize = cdBuf.readUInt32LE(offset + 20);
      let uncompressedSize = cdBuf.readUInt32LE(offset + 24);
      const fileNameLen = cdBuf.readUInt16LE(offset + 28);
      const extraLen = cdBuf.readUInt16LE(offset + 30);
      const commentLen = cdBuf.readUInt16LE(offset + 32);
      const externalAttrs = cdBuf.readUInt32LE(offset + 38);
      let localHeaderOffset = cdBuf.readUInt32LE(offset + 42);

      const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
      if (nextOffset > cdBuf.length) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP Central Directory entry extends past table end', {
          operation: 'zip.parseCentralDirectory',
        });
      }

      const rawNameBuf = cdBuf.subarray(offset + 46, offset + 46 + fileNameLen);
      const name = validateEntryName(rawNameBuf);

      const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
      if (unixMode === UNIX_SYMLINK_MODE) {
        throw new AddonError(
          'ARCHIVE_SECURITY_VIOLATION',
          `ZIP entry "${name}" is a symbolic link, which is forbidden`,
          { operation: 'zip.parseCentralDirectory', entryName: name }
        );
      }

      if (compressionMethod !== 0 && compressionMethod !== 8) {
        throw new AddonError(
          'ARCHIVE_SECURITY_VIOLATION',
          `Unsupported ZIP compression method ${compressionMethod} for "${name}"`,
          { operation: 'zip.parseCentralDirectory', entryName: name }
        );
      }

      const needUncompressed = uncompressedSize === ZIP64_SENTINEL_32;
      const needCompressed = compressedSize === ZIP64_SENTINEL_32;
      const needLocalOffset = localHeaderOffset === ZIP64_SENTINEL_32;

      if (needUncompressed || needCompressed || needLocalOffset) {
        const extraStart = offset + 46 + fileNameLen;
        const extraBuf = cdBuf.subarray(extraStart, extraStart + extraLen);
        const zip64 = parseZip64ExtraField(
          extraBuf,
          {
            uncompressedSize: needUncompressed,
            compressedSize: needCompressed,
            localHeaderOffset: needLocalOffset,
          },
          name
        );
        if (zip64.uncompressedSize !== undefined) {
          uncompressedSize = zip64.uncompressedSize;
        }
        if (zip64.compressedSize !== undefined) {
          compressedSize = zip64.compressedSize;
        }
        if (zip64.localHeaderOffset !== undefined) {
          localHeaderOffset = zip64.localHeaderOffset;
        }
      }

      const nextTotalDeclared = totalDeclaredUncompressedBytes + uncompressedSize;
      if (!Number.isSafeInteger(nextTotalDeclared) || nextTotalDeclared > this.maxUncompressedBytes) {
        throw new AddonError(
          'ARCHIVE_LIMIT_EXCEEDED',
          `Archive declared uncompressed size (${nextTotalDeclared}) exceeds maxUncompressedBytes (${this.maxUncompressedBytes})`,
          { operation: 'zip.parseCentralDirectory', entryName: name }
        );
      }
      totalDeclaredUncompressedBytes = nextTotalDeclared;

      entries.push({
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        isDirectory: name.endsWith('/'),
      });

      offset = nextOffset;
    }

    if (entries.length !== entryCount) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'ZIP Central Directory entry count mismatch', {
        operation: 'zip.parseCentralDirectory',
      });
    }

    return { archiveSize, entries, totalDeclaredUncompressedBytes };
  }

  private async readLocalEntryDataRange(
    archivePath: string,
    archiveSize: number,
    entry: CentralDirectoryEntry
  ): Promise<{ readonly dataStart: number; readonly dataEnd: number }> {
    if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > archiveSize) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', `Local File Header out of bounds for "${entry.name}"`, {
        operation: 'zip.readLocalHeader',
        entryName: entry.name,
      });
    }

    const lfh = await this.fs.readRange(archivePath, entry.localHeaderOffset, 30);
    if (lfh.length !== 30 || lfh.readUInt32LE(0) !== LFH_SIGNATURE) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', `Invalid Local File Header for "${entry.name}"`, {
        operation: 'zip.readLocalHeader',
        entryName: entry.name,
      });
    }

    const lfhCompressedSize = lfh.readUInt32LE(18);
    const lfhUncompressedSize = lfh.readUInt32LE(22);
    const lfhNameLen = lfh.readUInt16LE(26);
    const lfhExtraLen = lfh.readUInt16LE(28);
    const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + entry.compressedSize;

    if (dataStart < 0 || dataEnd > archiveSize || dataEnd > Number.MAX_SAFE_INTEGER) {
      throw new AddonError('ARCHIVE_SECURITY_VIOLATION', `Entry data range out of bounds for "${entry.name}"`, {
        operation: 'zip.readLocalHeader',
        entryName: entry.name,
      });
    }

    const needLfhUncompressed = lfhUncompressedSize === ZIP64_SENTINEL_32;
    const needLfhCompressed = lfhCompressedSize === ZIP64_SENTINEL_32;
    if (needLfhUncompressed || needLfhCompressed) {
      const lfhExtraOffset = entry.localHeaderOffset + 30 + lfhNameLen;
      const lfhExtraBuf = await this.fs.readRange(archivePath, lfhExtraOffset, lfhExtraLen);
      if (lfhExtraBuf.length !== lfhExtraLen) {
        throw new AddonError(
          'ARCHIVE_SECURITY_VIOLATION',
          `Short read while reading Local File Header extra field for "${entry.name}"`,
          { operation: 'zip.readLocalHeader', entryName: entry.name }
        );
      }
      parseZip64ExtraField(
        lfhExtraBuf,
        {
          uncompressedSize: needLfhUncompressed,
          compressedSize: needLfhCompressed,
          localHeaderOffset: false,
        },
        entry.name
      );
    }

    return { dataStart, dataEnd };
  }

  async readEntryBuffer(
    archivePath: string,
    entryName: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal }
  ): Promise<Buffer | null> {
    const signal = options?.signal ?? this.defaultSignal;
    signal?.throwIfAborted();

    const requestedMaxBytes = options?.maxBytes ?? DEFAULT_MAX_ENTRY_BUFFER_BYTES;
    assertPositiveFinite(requestedMaxBytes, 'maxBytes');
    const effectiveMaxBytes = Math.min(requestedMaxBytes, this.maxUncompressedBytes);

    const normalizedName = entryName.replace(/\\/g, '/').replace(/\/+$/, '');
    const { archiveSize, entries } = await this.readCentralDirectory(archivePath, signal);

    const dirPrefix = `${normalizedName}/`;
    if (entries.some((e) => e.name === dirPrefix || e.name.startsWith(dirPrefix))) {
      throw new AddonError(
        'ARCHIVE_LIMIT_EXCEEDED',
        `Archive entry "${normalizedName}" is a directory, not a regular file`,
        { operation: 'zip.readEntryBuffer', entryName: normalizedName }
      );
    }

    const matching = entries.filter((e) => !e.isDirectory && e.name === normalizedName);
    if (matching.length === 0) {
      return null;
    }
    if (matching.length > 1) {
      throw new AddonError(
        'ARCHIVE_SECURITY_VIOLATION',
        `Archive contains duplicate Central Directory entries for "${normalizedName}"`,
        { operation: 'zip.readEntryBuffer', entryName: normalizedName }
      );
    }

    const entry = matching[0];
    if (entry.uncompressedSize > effectiveMaxBytes) {
      throw new AddonError(
        'ARCHIVE_LIMIT_EXCEEDED',
        `Archive entry "${normalizedName}" size (${entry.uncompressedSize}) exceeds limit (${effectiveMaxBytes})`,
        { operation: 'zip.readEntryBuffer', entryName: normalizedName }
      );
    }

    const { dataStart, dataEnd } = await this.readLocalEntryDataRange(archivePath, archiveSize, entry);

    const source =
      entry.compressedSize === 0
        ? Readable.from([])
        : this.fs.createReadStream(archivePath, { start: dataStart, end: dataEnd - 1 });
    const decompressor = entry.compressionMethod === 8 ? zlib.createInflateRaw() : new PassThrough();

    let entryUncompressedBytes = 0;
    const maxCompressionRatio = this.maxCompressionRatio;

    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        entryUncompressedBytes += chunk.length;

        if (entryUncompressedBytes > effectiveMaxBytes) {
          callback(
            new AddonError(
              'ARCHIVE_LIMIT_EXCEEDED',
              `Archive entry "${entry.name}" exceeded maxBytes (${effectiveMaxBytes})`,
              { operation: 'zip.readEntryBuffer', entryName: entry.name }
            )
          );
          return;
        }

        if (entry.compressedSize === 0) {
          if (entryUncompressedBytes > 0) {
            callback(
              new AddonError(
                'ARCHIVE_LIMIT_EXCEEDED',
                `Zero-compressed-size entry "${entry.name}" emitted non-zero uncompressed bytes`,
                { operation: 'zip.readEntryBuffer', entryName: entry.name }
              )
            );
            return;
          }
        } else if (entryUncompressedBytes / entry.compressedSize > maxCompressionRatio) {
          callback(
            new AddonError(
              'ARCHIVE_LIMIT_EXCEEDED',
              `Compression ratio exceeded maxCompressionRatio (${maxCompressionRatio}) for "${entry.name}"`,
              { operation: 'zip.readEntryBuffer', entryName: entry.name }
            )
          );
          return;
        }

        callback(null, chunk);
      },
    });

    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk, encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
        callback();
      },
    });

    try {
      await pipeline(source, decompressor, limiter, sink, { signal });
    } catch (err) {
      if (isAddonError(err)) throw err;
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw new AddonError(
        'ARCHIVE_SECURITY_VIOLATION',
        `Failed to read ZIP entry "${entry.name}"`,
        { operation: 'zip.readEntryBuffer', entryName: entry.name },
        { cause: err }
      );
    }

    return Buffer.concat(chunks);
  }

  async extract(
    archivePath: string,
    destDir: string,
    overrides?: { readonly signal?: AbortSignal }
  ): Promise<readonly string[]> {
    const signal = overrides?.signal ?? this.defaultSignal;
    signal?.throwIfAborted();

    const { archiveSize, entries, totalDeclaredUncompressedBytes } = await this.readCentralDirectory(
      archivePath,
      signal
    );

    const availableBytes = (await this.fs.getAvailableBytes?.(destDir)) ?? null;
    const requiredBytes = totalDeclaredUncompressedBytes + this.diskSpaceHeadroomBytes;
    if (availableBytes !== null && Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
      throw new AddonError(
        'DISK_SPACE_INSUFFICIENT',
        `Insufficient disk space for archive extraction (required ${requiredBytes} bytes, available ${availableBytes} bytes)`,
        {
          operation: 'zip.extract',
          requiredBytes,
          availableBytes,
        }
      );
    }

    await this.fs.mkdir(destDir, { recursive: true });
    const normalizedDest = destDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const createdDirs = new Set<string>([normalizedDest]);
    const extractedFiles: string[] = [];
    let totalUncompressedBytes = 0;

    for (const entry of entries) {
      signal?.throwIfAborted();

      const relClean = entry.isDirectory ? entry.name.slice(0, -1) : entry.name;
      const targetPath = `${normalizedDest}/${relClean}`;
      if (!targetPath.startsWith(`${normalizedDest}/`)) {
        throw new AddonError(
          'ARCHIVE_SECURITY_VIOLATION',
          `ZIP entry "${entry.name}" escapes destination directory`,
          { operation: 'zip.containment', entryName: entry.name }
        );
      }

      if (entry.isDirectory) {
        if (!createdDirs.has(targetPath)) {
          await this.fs.mkdir(targetPath, { recursive: true });
          createdDirs.add(targetPath);
        }
        continue;
      }

      const { dataStart, dataEnd } = await this.readLocalEntryDataRange(archivePath, archiveSize, entry);

      const parentDir = dirnameCrossPlatform(targetPath);
      if (!createdDirs.has(parentDir)) {
        await this.fs.mkdir(parentDir, { recursive: true });
        createdDirs.add(parentDir);
      }

      const source =
        entry.compressedSize === 0
          ? Readable.from([])
          : this.fs.createReadStream(archivePath, { start: dataStart, end: dataEnd - 1 });
      const decompressor = entry.compressionMethod === 8 ? zlib.createInflateRaw() : new PassThrough();

      let entryUncompressedBytes = 0;
      const maxUncompressedBytes = this.maxUncompressedBytes;
      const maxCompressionRatio = this.maxCompressionRatio;

      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          entryUncompressedBytes += chunk.length;
          totalUncompressedBytes += chunk.length;

          if (totalUncompressedBytes > maxUncompressedBytes) {
            callback(
              new AddonError(
                'ARCHIVE_LIMIT_EXCEEDED',
                `Archive uncompressed size exceeded maxUncompressedBytes (${maxUncompressedBytes})`,
                { operation: 'zip.extractEntry', entryName: entry.name }
              )
            );
            return;
          }

          if (entry.compressedSize === 0) {
            if (entryUncompressedBytes > 0) {
              callback(
                new AddonError(
                  'ARCHIVE_LIMIT_EXCEEDED',
                  `Zero-compressed-size entry "${entry.name}" emitted non-zero uncompressed bytes`,
                  { operation: 'zip.extractEntry', entryName: entry.name }
                )
              );
              return;
            }
          } else if (entryUncompressedBytes / entry.compressedSize > maxCompressionRatio) {
            callback(
              new AddonError(
                'ARCHIVE_LIMIT_EXCEEDED',
                `Compression ratio exceeded maxCompressionRatio (${maxCompressionRatio}) for "${entry.name}"`,
                { operation: 'zip.extractEntry', entryName: entry.name }
              )
            );
            return;
          }

          callback(null, chunk);
        },
      });

      const destStream = this.fs.createWriteStream(targetPath);

      try {
        await pipeline(source, decompressor, limiter, destStream, { signal });
      } catch (err) {
        if (isAddonError(err)) throw err;
        if (err instanceof Error && err.name === 'AbortError') throw err;
        if (
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'ENOSPC'
        ) {
          throw new AddonError(
            'DISK_SPACE_INSUFFICIENT',
            `Disk space exhausted while extracting ZIP entry "${entry.name}"`,
            { operation: 'zip.extractEntry', entryName: entry.name },
            { cause: err }
          );
        }
        throw new AddonError(
          'ARCHIVE_SECURITY_VIOLATION',
          `Failed to extract ZIP entry "${entry.name}"`,
          { operation: 'zip.extractEntry', entryName: entry.name },
          { cause: err }
        );
      }

      extractedFiles.push(entry.name);
    }

    return extractedFiles;
  }
}
