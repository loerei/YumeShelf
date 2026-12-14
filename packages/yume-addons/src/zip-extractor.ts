import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { AddonError, isAddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { dirnameCrossPlatform } from './path-utils.js';

export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 ** 3;
export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
export const DEFAULT_MAX_COMPRESSION_RATIO = 100;
export const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const MAX_EOCD_TAIL_BYTES = 65_557;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_FILE_TYPE_MASK = 0o170000;
const DOS_DEVICE_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

export interface ZipExtractorOptions {
  readonly maxUncompressedBytes?: number;
  readonly maxEntries?: number;
  readonly maxCompressionRatio?: number;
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

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number (got ${String(value)})`);
  }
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
  private readonly defaultSignal?: AbortSignal;

  constructor(fs?: IAddonFileSystem, options?: ZipExtractorOptions) {
    const maxUncompressedBytes = options?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
    const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
    const maxCompressionRatio = options?.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;

    assertPositiveFinite(maxUncompressedBytes, 'maxUncompressedBytes');
    assertPositiveFinite(maxEntries, 'maxEntries');
    assertPositiveFinite(maxCompressionRatio, 'maxCompressionRatio');

    this.fs = fs ?? new NodeAddonFileSystem();
    this.maxUncompressedBytes = maxUncompressedBytes;
    this.maxEntries = maxEntries;
    this.maxCompressionRatio = maxCompressionRatio;
    this.defaultSignal = options?.signal;
  }

  async extract(
    archivePath: string,
    destDir: string,
    overrides?: { readonly signal?: AbortSignal }
  ): Promise<readonly string[]> {
    const signal = overrides?.signal ?? this.defaultSignal;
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

    const entryCount = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);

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

    for (let i = 0; i < entryCount; i++) {
      if (offset + 46 > cdBuf.length || cdBuf.readUInt32LE(offset) !== CD_SIGNATURE) {
        throw new AddonError('ARCHIVE_SECURITY_VIOLATION', 'Truncated or malformed ZIP Central Directory entry', {
          operation: 'zip.parseCentralDirectory',
        });
      }

      const compressionMethod = cdBuf.readUInt16LE(offset + 10);
      const compressedSize = cdBuf.readUInt32LE(offset + 20);
      const uncompressedSize = cdBuf.readUInt32LE(offset + 24);
      const fileNameLen = cdBuf.readUInt16LE(offset + 28);
      const extraLen = cdBuf.readUInt16LE(offset + 30);
      const commentLen = cdBuf.readUInt16LE(offset + 32);
      const externalAttrs = cdBuf.readUInt32LE(offset + 38);
      const localHeaderOffset = cdBuf.readUInt32LE(offset + 42);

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

    await this.fs.mkdir(destDir, { recursive: true });
    const normalizedDest = destDir.replace(/\\/g, '/').replace(/\/+$/, '');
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
        await this.fs.mkdir(targetPath, { recursive: true });
        continue;
      }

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

      const parentDir = dirnameCrossPlatform(targetPath);
      await this.fs.mkdir(parentDir, { recursive: true });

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
