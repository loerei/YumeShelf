import * as path from 'node:path';
import { resolveBundleRoot } from '../bundle/app-bundle-inspector.js';
import { NodeFileSystemProvider } from '../fs/node-fs-provider.js';
import { baseName, dirName, joinPaths } from '../save-resolvers/path-utils.js';
import type { EngineLogger, IFileHandle, IFileSystem } from '../types.js';
import { safeLog } from './safe-log.js';

export const DEFAULT_MAX_ASSET_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_ASSEMBLY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_METADATA_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_UNITY_LITERALS = 65_536;
export const DEFAULT_MAX_LITERAL_BYTES = 256;
export const MAX_SCAN_ITERATIONS = 1_000_000;

const IL2CPP_METADATA_MAGIC = 0xfab11baf;
const IL2CPP_MIN_VERSION = 24;
const IL2CPP_MAX_VERSION = 35;
const IL2CPP_HEADER_BYTES = 24;
const IL2CPP_LAYOUT_SAMPLE_LIMIT = 64;

export interface ExtractUnityStringsOptions {
  maxAssemblyBytes?: number;
  maxMetadataBytes?: number;
  maxLiterals?: number;
  maxLiteralBytes?: number;
  signal?: AbortSignal;
  logger?: EngineLogger;
}

export function normalizePositiveInt(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : fallback;
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (err instanceof Error && err.name === 'AbortError'));
}

export function isEnoentError(err: unknown): boolean {
  const errCode = (err as NodeJS.ErrnoException)?.code;
  return errCode === 'ENOENT' || (err instanceof Error && /^ENOENT[:\s]/.test(err.message));
}

export async function readBoundedUnityFile(
  fs: IFileSystem,
  targetPath: string,
  maxBytes: number,
  stage: 'es3-defaults' | 'mono-assembly' | 'il2cpp-metadata',
  options?: { signal?: AbortSignal; logger?: EngineLogger; logTag?: string }
): Promise<Buffer | null> {
  options?.signal?.throwIfAborted();
  let handle: IFileHandle | null = null;
  try {
    const stat = await fs.stat(targetPath);
    if (!stat.isFile() || stat.size <= 0) {
      return null;
    }
    options?.signal?.throwIfAborted();
    handle = await fs.open(targetPath);
    const readLength = Math.min(stat.size, maxBytes);
    const buf = await handle.read(0, readLength);
    options?.signal?.throwIfAborted();
    return buf;
  } catch (err: unknown) {
    if (isAbortError(err, options?.signal)) {
      throw err;
    }
    if (!isEnoentError(err)) {
      const errCode = (err as NodeJS.ErrnoException)?.code;
      const tag = options?.logTag ?? '[unity-string-extractor]';
      safeLog(options?.logger, 'warn', `${tag} Failed to read Unity asset/assembly`, {
        stage,
        fileName: path.posix.basename(targetPath.replace(/\\/g, '/')),
        code: errCode ?? 'UNKNOWN',
      });
    }
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isWin32StylePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function platformDirName(p: string): string {
  if (isWin32StylePath(p)) return path.win32.dirname(p);
  if (p.startsWith('/')) return path.posix.dirname(p);
  return dirName(p);
}

function platformBaseName(p: string): string {
  if (isWin32StylePath(p)) return path.win32.basename(p);
  if (p.startsWith('/')) return path.posix.basename(p);
  return baseName(p);
}

function platformJoin(base: string, ...segments: string[]): string {
  if (isWin32StylePath(base)) return path.win32.join(base, ...segments);
  if (base.startsWith('/')) return path.posix.join(base, ...segments);
  return joinPaths(base, ...segments);
}

export function resolveUnityDataDirs(exePath: string): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (d: string) => {
    if (d && !seen.has(d)) {
      seen.add(d);
      dirs.push(d);
    }
  };

  const bundleRoot =
    resolveBundleRoot(exePath) ||
    (platformBaseName(exePath).toLowerCase().endsWith('.app') ? exePath : null);
  if (bundleRoot) {
    addDir(platformJoin(bundleRoot, 'Contents', 'Resources', 'Data'));
  }

  const exeDir = platformDirName(exePath);
  const exeFile = platformBaseName(exePath);
  const stem = exeFile.replace(/\.(exe|x86_64|x86|appimage|sh|bin|app)$/i, '');
  if (stem) {
    addDir(platformJoin(exeDir, `${stem}_Data`));
  }
  addDir(platformJoin(exeDir, 'Data'));

  return dirs;
}

export function isValidUnityLiteralText(
  candidate: string,
  maxBytes = DEFAULT_MAX_LITERAL_BYTES
): boolean {
  if (!candidate) return false;
  if (Buffer.byteLength(candidate, 'utf8') > maxBytes) return false;
  if (candidate.includes('\uFFFD')) return false;
  if (/[\x00-\x1f\x7f]/.test(candidate)) return false;
  return true;
}

export function findClrUsHeap(buf: Buffer): { start: number; end: number } | null {
  if (buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) {
    return null;
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset < 0 || peOffset + 24 > buf.length) return null;
  if (buf.readUInt32LE(peOffset) !== 0x00004550) return null;

  const numSections = buf.readUInt16LE(peOffset + 6);
  const optHeaderSize = buf.readUInt16LE(peOffset + 20);
  const optHeaderOffset = peOffset + 24;
  if (optHeaderSize < 96 || optHeaderOffset + optHeaderSize > buf.length) return null;

  const magic = buf.readUInt16LE(optHeaderOffset);
  let clrDirOffset = -1;
  if (magic === 0x010b) {
    clrDirOffset = optHeaderOffset + 96 + 14 * 8;
  } else if (magic === 0x020b) {
    clrDirOffset = optHeaderOffset + 112 + 14 * 8;
  } else {
    return null;
  }

  if (clrDirOffset + 8 > optHeaderOffset + optHeaderSize) return null;
  const clrRva = buf.readUInt32LE(clrDirOffset);
  const clrSize = buf.readUInt32LE(clrDirOffset + 4);
  if (clrRva === 0 || clrSize < 16) return null;

  const sectionsOffset = optHeaderOffset + optHeaderSize;
  const rvaToOffset = (rva: number): number => {
    for (let i = 0; i < numSections; i += 1) {
      const sec = sectionsOffset + i * 40;
      if (sec + 40 > buf.length) break;
      const virtualSize = buf.readUInt32LE(sec + 8);
      const virtualAddress = buf.readUInt32LE(sec + 12);
      const rawSize = buf.readUInt32LE(sec + 16);
      const rawOffset = buf.readUInt32LE(sec + 20);
      const span = Math.max(virtualSize, rawSize);
      if (span > 0 && rva >= virtualAddress && rva < virtualAddress + span) {
        const fileOff = rawOffset + (rva - virtualAddress);
        if (fileOff >= 0 && fileOff < buf.length) {
          return fileOff;
        }
      }
    }
    return -1;
  };

  const clrOffset = rvaToOffset(clrRva);
  if (clrOffset < 0 || clrOffset + 16 > buf.length) return null;
  const metadataRva = buf.readUInt32LE(clrOffset + 8);
  if (metadataRva === 0) return null;

  const metaOffset = rvaToOffset(metadataRva);
  if (metaOffset < 0 || metaOffset + 16 > buf.length) return null;
  if (buf.readUInt32LE(metaOffset) !== 0x424a5342) return null;

  const versionLen = buf.readUInt32LE(metaOffset + 12);
  const flagsOffset = metaOffset + 16 + versionLen;
  if (versionLen > buf.length || flagsOffset + 4 > buf.length) return null;

  const streamCount = buf.readUInt16LE(flagsOffset + 2);
  let pos = flagsOffset + 4;

  for (let i = 0; i < streamCount; i += 1) {
    if (pos + 8 > buf.length) break;
    const streamOffset = buf.readUInt32LE(pos);
    const streamSize = buf.readUInt32LE(pos + 4);
    let nameEnd = pos + 8;
    while (nameEnd < buf.length && buf[nameEnd] !== 0 && nameEnd - (pos + 8) < 32) {
      nameEnd += 1;
    }
    if (nameEnd >= buf.length || buf[nameEnd] !== 0) break;
    const streamName = buf.toString('ascii', pos + 8, nameEnd);
    const paddedNameLen = Math.ceil((nameEnd - (pos + 8) + 1) / 4) * 4;
    const nextPos = pos + 8 + paddedNameLen;
    if (nextPos <= pos) break;
    pos = nextPos;

    if (streamName === '#US') {
      const start = metaOffset + streamOffset;
      const end = Math.min(buf.length, start + streamSize);
      if (start < 0 || streamSize === 0 || start >= buf.length || end <= start) {
        return null;
      }
      return { start, end };
    }
  }

  return null;
}

export function scanMonoUsHeap(
  buf: Buffer,
  onLiteral: (literal: string) => void,
  maxLiterals: number,
  currentCount: () => number,
  signal?: AbortSignal,
  maxLiteralBytes = DEFAULT_MAX_LITERAL_BYTES
): void {
  const heap = findClrUsHeap(buf);
  if (!heap) return;

  let offset = buf[heap.start] === 0 ? heap.start + 1 : heap.start;
  let iterations = 0;

  while (offset < heap.end && currentCount() < maxLiterals) {
    iterations += 1;
    if ((iterations & 0x3ff) === 0) {
      signal?.throwIfAborted();
    }
    if (iterations > MAX_SCAN_ITERATIONS) break;

    const b0 = buf[offset];
    let rawByteLen = 0;
    let lenBytes = 0;

    if ((b0 & 0x80) === 0) {
      rawByteLen = b0;
      lenBytes = 1;
    } else if ((b0 & 0xc0) === 0x80) {
      if (offset + 2 > heap.end) break;
      rawByteLen = ((b0 & 0x3f) << 8) | buf[offset + 1];
      lenBytes = 2;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (offset + 4 > heap.end) break;
      rawByteLen =
        ((b0 & 0x1f) << 24) |
        (buf[offset + 1] << 16) |
        (buf[offset + 2] << 8) |
        buf[offset + 3];
      lenBytes = 4;
    } else {
      break;
    }

    const nextOffset = offset + lenBytes + rawByteLen;
    if (rawByteLen <= 0 || nextOffset <= offset || nextOffset > heap.end) {
      break;
    }

    const strByteLen = rawByteLen - 1;
    if (strByteLen >= 2 && strByteLen <= maxLiteralBytes * 2) {
      const candidate = buf.toString('utf16le', offset + lenBytes, offset + lenBytes + strByteLen);
      if (isValidUnityLiteralText(candidate, maxLiteralBytes)) {
        onLiteral(candidate);
      }
    }

    offset = nextOffset;
  }
}

function scoreIl2CppPairLayout(
  buf: Buffer,
  tableOffset: number,
  sampleCount: number,
  dataSize: number,
  lengthFirst: boolean
): number {
  let score = 0;
  let prevDataIdx = 0;
  let prevLen = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const entryOff = tableOffset + i * 8;
    const a = buf.readUInt32LE(entryOff);
    const b = buf.readUInt32LE(entryOff + 4);
    const len = lengthFirst ? a : b;
    const dataIdx = lengthFirst ? b : a;
    if (dataIdx + len > dataSize) {
      score -= 1000;
      continue;
    }
    if (len > 0) {
      score += 2;
    }
    if (i === 0) {
      if (dataIdx === 0) {
        score += 10;
      }
    } else if (dataIdx >= prevDataIdx) {
      score += 2;
      if (dataIdx === prevDataIdx + prevLen) {
        score += 4;
      }
    } else {
      score -= 10;
    }
    prevDataIdx = dataIdx;
    prevLen = len;
  }
  return score;
}

export function scanIl2CppStringLiterals(
  buf: Buffer,
  onLiteral: (literal: string, index: number) => boolean | void,
  options?: {
    signal?: AbortSignal;
    logger?: EngineLogger;
    maxLiteralBytes?: number;
    logTag?: string;
  }
): boolean {
  options?.signal?.throwIfAborted();
  const tag = options?.logTag ?? '[unity-string-extractor]';
  const maxLiteralBytes = normalizePositiveInt(options?.maxLiteralBytes, DEFAULT_MAX_LITERAL_BYTES);

  if (buf.length < IL2CPP_HEADER_BYTES) {
    if (options?.logger) {
      safeLog(options.logger, 'debug', `${tag} Skipping truncated IL2CPP metadata header`, {
        stage: 'il2cpp-metadata',
        fileName: 'global-metadata.dat',
        reason: 'truncated-header',
        version: undefined,
      });
    }
    return false;
  }

  const magic = buf.readUInt32LE(0x00);
  const version = buf.readUInt32LE(0x04);
  if (magic !== IL2CPP_METADATA_MAGIC) {
    if (options?.logger) {
      safeLog(options.logger, 'debug', `${tag} Skipping invalid IL2CPP metadata magic`, {
        stage: 'il2cpp-metadata',
        fileName: 'global-metadata.dat',
        reason: 'invalid-magic',
        version,
      });
    }
    return false;
  }

  if (version < IL2CPP_MIN_VERSION || version > IL2CPP_MAX_VERSION) {
    if (options?.logger) {
      safeLog(options.logger, 'debug', `${tag} Skipping unsupported IL2CPP metadata version`, {
        stage: 'il2cpp-metadata',
        fileName: 'global-metadata.dat',
        reason: 'unsupported-version',
        version,
      });
    }
    return false;
  }

  const stringLiteralOffset = buf.readUInt32LE(0x08);
  const stringLiteralSize = buf.readUInt32LE(0x0c);
  const stringLiteralDataOffset = buf.readUInt32LE(0x10);
  const stringLiteralDataSize = buf.readUInt32LE(0x14);
  const stringLiteralEnd = stringLiteralOffset + stringLiteralSize;
  const stringLiteralDataEnd = stringLiteralDataOffset + stringLiteralDataSize;

  if (
    stringLiteralEnd > buf.length ||
    stringLiteralDataEnd > buf.length ||
    (stringLiteralSize > 0 && stringLiteralOffset < IL2CPP_HEADER_BYTES) ||
    (stringLiteralDataSize > 0 && stringLiteralDataOffset < IL2CPP_HEADER_BYTES)
  ) {
    if (options?.logger) {
      safeLog(options.logger, 'debug', `${tag} Skipping out-of-bounds IL2CPP metadata table`, {
        stage: 'il2cpp-metadata',
        fileName: 'global-metadata.dat',
        reason: 'out-of-bounds',
        version,
      });
    }
    return false;
  }

  const entryCount = Math.floor(stringLiteralSize / 8);
  if (entryCount === 0 || stringLiteralDataSize === 0) {
    return true;
  }

  const sampleCount = Math.min(entryCount, IL2CPP_LAYOUT_SAMPLE_LIMIT);
  const lengthFirstScore = scoreIl2CppPairLayout(
    buf,
    stringLiteralOffset,
    sampleCount,
    stringLiteralDataSize,
    true
  );
  const indexFirstScore = scoreIl2CppPairLayout(
    buf,
    stringLiteralOffset,
    sampleCount,
    stringLiteralDataSize,
    false
  );
  const lengthFirst = lengthFirstScore >= indexFirstScore;

  const localSeen = new Set<string>();
  let iterations = 0;

  for (let i = 0; i < entryCount; i += 1) {
    iterations += 1;
    if ((iterations & 0x3ff) === 0) {
      options?.signal?.throwIfAborted();
    }
    if (iterations > MAX_SCAN_ITERATIONS) break;

    const entryOff = stringLiteralOffset + i * 8;
    const a = buf.readUInt32LE(entryOff);
    const b = buf.readUInt32LE(entryOff + 4);
    const length = lengthFirst ? a : b;
    const dataIndex = lengthFirst ? b : a;

    if (length <= 0 || length > maxLiteralBytes) {
      continue;
    }
    const dataOffset = stringLiteralDataOffset + dataIndex;
    if (dataOffset + length > stringLiteralDataEnd) {
      continue;
    }

    const candidate = buf.toString('utf8', dataOffset, dataOffset + length);
    if (!isValidUnityLiteralText(candidate, maxLiteralBytes) || localSeen.has(candidate)) {
      continue;
    }
    localSeen.add(candidate);

    if (onLiteral(candidate, i) === false) {
      break;
    }
  }

  return true;
}

export async function extractUnityStringLiterals(
  exePath: string,
  fs?: IFileSystem,
  options?: ExtractUnityStringsOptions
): Promise<string[]> {
  options?.signal?.throwIfAborted();
  if (typeof exePath !== 'string' || !exePath.trim()) {
    return [];
  }

  const fileSystem = fs ?? new NodeFileSystemProvider();
  const maxAssemblyBytes = normalizePositiveInt(
    options?.maxAssemblyBytes,
    DEFAULT_MAX_ASSEMBLY_BYTES
  );
  const maxMetadataBytes = normalizePositiveInt(
    options?.maxMetadataBytes,
    DEFAULT_MAX_METADATA_BYTES
  );
  const maxLiterals = normalizePositiveInt(options?.maxLiterals, DEFAULT_MAX_UNITY_LITERALS);
  const maxLiteralBytes = normalizePositiveInt(options?.maxLiteralBytes, DEFAULT_MAX_LITERAL_BYTES);

  const literals: string[] = [];
  const seen = new Set<string>();
  const addLiteral = (val: string) => {
    if (!seen.has(val) && literals.length < maxLiterals) {
      seen.add(val);
      literals.push(val);
    }
  };

  const dataDirs = resolveUnityDataDirs(exePath);

  // Mono assemblies (#US heap)
  for (const dataDir of dataDirs) {
    if (literals.length >= maxLiterals) break;
    for (const dllName of ['Assembly-CSharp.dll', 'Assembly-CSharp-firstpass.dll']) {
      if (literals.length >= maxLiterals) break;
      const dllPath = joinPaths(dataDir, 'Managed', dllName);
      const buf = await readBoundedUnityFile(
        fileSystem,
        dllPath,
        maxAssemblyBytes,
        'mono-assembly',
        { signal: options?.signal, logger: options?.logger }
      );
      if (buf) {
        scanMonoUsHeap(
          buf,
          addLiteral,
          maxLiterals,
          () => literals.length,
          options?.signal,
          maxLiteralBytes
        );
      }
    }
  }

  // IL2CPP global-metadata.dat
  for (const dataDir of dataDirs) {
    if (literals.length >= maxLiterals) break;
    for (const metaRel of [
      ['il2cpp_data', 'Metadata', 'global-metadata.dat'],
      ['Managed', 'Metadata', 'global-metadata.dat'],
    ] as const) {
      if (literals.length >= maxLiterals) break;
      const metaPath = joinPaths(dataDir, ...metaRel);
      const buf = await readBoundedUnityFile(
        fileSystem,
        metaPath,
        maxMetadataBytes,
        'il2cpp-metadata',
        { signal: options?.signal, logger: options?.logger }
      );
      const countBefore = literals.length;
      if (
        buf &&
        scanIl2CppStringLiterals(
          buf,
          (literal) => {
            addLiteral(literal);
            return literals.length < maxLiterals;
          },
          {
            signal: options?.signal,
            logger: options?.logger,
            maxLiteralBytes,
          }
        ) &&
        literals.length > countBefore
      ) {
        break;
      }
    }
  }

  return literals;
}
