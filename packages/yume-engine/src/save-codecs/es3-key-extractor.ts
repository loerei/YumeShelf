import * as path from 'node:path';
import { resolveBundleRoot } from '../bundle/app-bundle-inspector.js';
import { NodeFileSystemProvider } from '../fs/node-fs-provider.js';
import { baseName, dirName, joinPaths } from '../save-resolvers/path-utils.js';
import type { EngineLogger, IFileHandle, IFileSystem } from '../types.js';
import { safeLog } from './safe-log.js';

export const DEFAULT_MAX_ASSET_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_ASSEMBLY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_METADATA_BYTES = 32 * 1024 * 1024;
export const MAX_ES3_CANDIDATES = 512;
export const MAX_ES3_CANDIDATE_BYTES = 256;
export const MAX_SCAN_ITERATIONS = 1_000_000;

const STAGE_3_DEFAULTS = ['password', '', '123456'] as const;
const ES3_DEFAULTS_MARKER = Buffer.from('ES3Defaults', 'utf8');
const ES3_DEFAULTS_WINDOW_BYTES = 2048;
const IL2CPP_METADATA_MAGIC = 0xfab11baf;
const IL2CPP_MIN_VERSION = 24;
const IL2CPP_MAX_VERSION = 35;
const IL2CPP_HEADER_BYTES = 24;
const IL2CPP_LAYOUT_SAMPLE_LIMIT = 64;

export interface ExtractEs3PasswordOptions {
  maxAssetBytes?: number;
  maxAssemblyBytes?: number;
  maxMetadataBytes?: number;
  maxCandidates?: number;
  signal?: AbortSignal;
  logger?: EngineLogger;
}

function normalizePositiveInt(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : fallback;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (err instanceof Error && err.name === 'AbortError'));
}

function isEnoentError(err: unknown): boolean {
  const errCode = (err as NodeJS.ErrnoException)?.code;
  return errCode === 'ENOENT' || (err instanceof Error && /^ENOENT[:\s]/.test(err.message));
}

async function readBoundedFile(
  fs: IFileSystem,
  targetPath: string,
  maxBytes: number,
  stage: 'es3-defaults' | 'mono-assembly' | 'il2cpp-metadata',
  options?: ExtractEs3PasswordOptions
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
      safeLog(
        options?.logger,
        'warn',
        '[es3-key-extractor] Failed to read Unity asset/assembly for ES3 key extraction',
        {
          stage,
          fileName: path.posix.basename(targetPath.replace(/\\/g, '/')),
          code: errCode ?? 'UNKNOWN',
        }
      );
    }
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function resolveUnityDataDirs(exePath: string): string[] {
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
    (baseName(exePath).toLowerCase().endsWith('.app') ? exePath : null);
  if (bundleRoot) {
    addDir(joinPaths(bundleRoot, 'Contents', 'Resources', 'Data'));
  }

  const exeDir = dirName(exePath);
  const exeFile = baseName(exePath);
  const stem = exeFile.replace(/\.(exe|x86_64|x86|appimage|sh|bin|app)$/i, '');
  if (stem) {
    addDir(joinPaths(exeDir, `${stem}_Data`));
  }
  addDir(joinPaths(exeDir, 'Data'));

  return dirs;
}

function isValidCandidateText(candidate: string): boolean {
  if (!candidate) return false;
  if (Buffer.byteLength(candidate, 'utf8') > MAX_ES3_CANDIDATE_BYTES) return false;
  if (candidate.includes('\uFFFD')) return false;
  if (/[\x00-\x1f\x7f]/.test(candidate)) return false;
  return true;
}

function scanEs3DefaultsAssetBuffer(
  buf: Buffer,
  addCandidate: (c: string) => void,
  maxCandidates: number,
  currentCount: () => number,
  signal?: AbortSignal
): void {
  if (buf.length < 16) return;

  let searchFrom = 0;
  let iterations = 0;

  while (searchFrom < buf.length && currentCount() < maxCandidates) {
    iterations += 1;
    if ((iterations & 0x3ff) === 0) {
      signal?.throwIfAborted();
    }
    if (iterations > MAX_SCAN_ITERATIONS) break;

    const markerIdx = buf.indexOf(ES3_DEFAULTS_MARKER, searchFrom);
    if (markerIdx === -1) break;

    searchFrom = markerIdx + ES3_DEFAULTS_MARKER.length;

    const hasLengthPrefix =
      markerIdx >= 4 && buf.readUInt32LE(markerIdx - 4) === ES3_DEFAULTS_MARKER.length;
    const rawStart = hasLengthPrefix
      ? markerIdx + ES3_DEFAULTS_MARKER.length + ((4 - (ES3_DEFAULTS_MARKER.length % 4)) % 4)
      : markerIdx + ES3_DEFAULTS_MARKER.length;

    const windowEnd = Math.min(buf.length, rawStart + ES3_DEFAULTS_WINDOW_BYTES);
    let pos = rawStart;

    while (pos + 4 <= windowEnd && currentCount() < maxCandidates) {
      iterations += 1;
      if ((iterations & 0x3ff) === 0) {
        signal?.throwIfAborted();
      }
      if (iterations > MAX_SCAN_ITERATIONS) break;

      const strLen = buf.readUInt32LE(pos);
      if (strLen >= 1 && strLen <= MAX_ES3_CANDIDATE_BYTES && pos + 4 + strLen <= windowEnd) {
        const padLen = (4 - (strLen % 4)) % 4;
        let padOk = true;
        if (pos + 4 + strLen + padLen <= buf.length) {
          for (let p = 0; p < padLen; p += 1) {
            if (buf[pos + 4 + strLen + p] !== 0) {
              padOk = false;
              break;
            }
          }
        }
        if (padOk) {
          const text = buf.toString('utf8', pos + 4, pos + 4 + strLen);
          if (isValidCandidateText(text)) {
            addCandidate(text);
          }
          const step = 4 + strLen + padLen;
          pos += step;
          continue;
        }
      }

      pos += 4;
    }
  }
}

function findClrUsHeap(buf: Buffer): { start: number; end: number } | null {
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

function scanMonoUsHeap(
  buf: Buffer,
  addCandidate: (c: string) => void,
  maxCandidates: number,
  currentCount: () => number,
  signal?: AbortSignal
): void {
  const heap = findClrUsHeap(buf);
  if (!heap) return;

  let offset = buf[heap.start] === 0 ? heap.start + 1 : heap.start;
  let iterations = 0;

  while (offset < heap.end && currentCount() < maxCandidates) {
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
    if (strByteLen >= 2 && strByteLen <= MAX_ES3_CANDIDATE_BYTES * 2) {
      const candidate = buf.toString('utf16le', offset + lenBytes, offset + lenBytes + strByteLen);
      if (isValidCandidateText(candidate)) {
        addCandidate(candidate);
      }
    }

    offset = nextOffset;
  }
}

const IL2CPP_FRAMEWORK_PREFIX_RE =
  /^(?:Unity|System|Microsoft|Mono|Sirenix|TMPro|TMP_|ES3|Newtonsoft|mscorlib|__Il2Cpp)(?:[._/:\sA-Z0-9]|$)/;
const IL2CPP_URL_RE = /^(?:https?|ftp|file|wss?|mailto):\/\/|^mailto:/i;
const IL2CPP_FORMAT_RE = /\{\d+(?:[:,][^}]*)?\}|%[sdifuxXoOgGeEcpaA]|\$\{[^}]+\}/;
const IL2CPP_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s[^>]*)?\/?>|^<\?xml|^<!DOCTYPE/i;
const IL2CPP_ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|bmp|webp|tga|psd|svg|ico|wav|mp3|ogg|flac|aac|mp4|webm|avi|mov|ttf|otf|woff2?|fnt|shader|cginc|hlsl|glsl|mat|prefab|unity|asset|anim|controller|overridecontroller|physicsmaterial|physicmaterial2d|rendertexture|cubemap|flare|guiskin|fontsettings|mixer|bytes|txt|json|xml|yaml|yml|csv|ini|cfg|toml|md|html?|css|js|ts|cs|cpp|h|hpp|dll|exe|so|dylib|a|lib|pdb|mdb|dat|bin|pak|bundle|zip|tar|gz|7z|rar|es3|sav|save|bak|meta|asmdef|asmref|csproj|sln)$/i;
const IL2CPP_PATH_RE =
  /^[a-zA-Z]:[\\/]|^[.~]?[\\/]|[\\/].*[\\/]|^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$|(?:^|[\\/])(?:Assets|Resources|StreamingAssets|Packages|Managed|Metadata|il2cpp_data|Scripts|Prefabs|Scenes|Textures|Audio|Shaders|Materials|Animations)[\\/]|[\\/][A-Za-z0-9_.-]+\.[a-zA-Z0-9]{1,8}$/;
const IL2CPP_GUID_OR_HEX_RE =
  /^(?:[0-9a-fA-F]{32,}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const IL2CPP_COMPILER_GEN_RE = /^(?:get|set|op)_[A-Za-z0-9_]+$|^<[A-Za-z0-9_]+>b__\d+/;
const IL2CPP_JSON_BLOB_RE = /^\s*[\[{].*".*:.*[\]}]\s*$/;

function scoreIl2CppPasswordLiteral(candidate: string): number {
  if (candidate.length < 3 || candidate.length > 128) return 0;
  if (candidate.trim() !== candidate) return 0;
  if (IL2CPP_URL_RE.test(candidate)) return 0;
  if (IL2CPP_PATH_RE.test(candidate)) return 0;
  if (IL2CPP_FORMAT_RE.test(candidate)) return 0;
  if (IL2CPP_TAG_RE.test(candidate)) return 0;
  if (IL2CPP_FRAMEWORK_PREFIX_RE.test(candidate)) return 0;
  if (IL2CPP_ASSET_EXT_RE.test(candidate)) return 0;
  if (IL2CPP_GUID_OR_HEX_RE.test(candidate)) return 0;
  if (IL2CPP_COMPILER_GEN_RE.test(candidate)) return 0;
  if (IL2CPP_JSON_BLOB_RE.test(candidate)) return 0;

  let spaceCount = 0;
  for (let i = 0; i < candidate.length; i += 1) {
    if (candidate[i] === ' ') {
      spaceCount += 1;
      if (spaceCount >= 3) return 0;
    }
  }
  if (candidate.includes('  ')) return 0;

  const hasLower = /[a-z]/.test(candidate);
  const hasUpper = /[A-Z]/.test(candidate);
  const hasDigit = /[0-9]/.test(candidate);
  const hasAsciiSymbol = /[!@#$%^&*()\-_=+[\]{};:'",.<>?/\\|`~]/.test(candidate);
  const hasNonAscii = /[^\x00-\x7f]/.test(candidate);

  if (!hasLower && !hasUpper && !hasDigit && !hasNonAscii) return 0;

  const classCount =
    (hasLower ? 1 : 0) +
    (hasUpper ? 1 : 0) +
    (hasDigit ? 1 : 0) +
    (hasAsciiSymbol ? 1 : 0);

  let score = 10;
  if (classCount === 4) score += 50;
  else if (classCount === 3) score += 35;
  else if (classCount === 2) score += 15;

  const strongSymbols = candidate.match(/[!@#$%^&*()+=\[\]{};:'",<>?/|\\`~]/g);
  if (strongSymbols && strongSymbols.length > 0) {
    score += 25 + Math.min(strongSymbols.length, 4) * 5;
  }

  if (candidate.length >= 6 && candidate.length <= 32) {
    score += 15;
  } else if (candidate.length >= 4 && candidate.length < 6) {
    score += 5;
  } else if (candidate.length > 32 && candidate.length <= 64) {
    score += 5;
  } else if (candidate.length > 64) {
    score -= 15;
  }

  if (hasNonAscii) {
    score += 20;
  }

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
    if (candidate.includes('_') || /^[A-Za-z]+$/.test(candidate)) {
      score -= 5;
    }
  }

  if (spaceCount > 0) {
    score -= 20 * spaceCount;
  }

  if (candidate.startsWith('_') || candidate.startsWith('.')) {
    score -= 10;
  }

  if (/^[A-Za-z0-9_]+\.[A-Za-z0-9_.]+$/.test(candidate)) {
    score -= 15;
  }

  return Math.max(1, score);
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

function scanIl2CppMetadataBuffer(
  buf: Buffer,
  addCandidate: (c: string) => void,
  maxCandidates: number,
  currentCount: () => number,
  options?: ExtractEs3PasswordOptions
): boolean {
  options?.signal?.throwIfAborted();

  if (buf.length < IL2CPP_HEADER_BYTES) {
    if (options?.logger) {
      safeLog(options.logger, 'debug', '[es3-key-extractor] Skipping truncated IL2CPP metadata header', {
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
      safeLog(options.logger, 'debug', '[es3-key-extractor] Skipping invalid IL2CPP metadata magic', {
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
      safeLog(options.logger, 'debug', '[es3-key-extractor] Skipping unsupported IL2CPP metadata version', {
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
      safeLog(options.logger, 'debug', '[es3-key-extractor] Skipping out-of-bounds IL2CPP metadata table', {
        stage: 'il2cpp-metadata',
        fileName: 'global-metadata.dat',
        reason: 'out-of-bounds',
        version,
      });
    }
    return false;
  }

  const entryCount = Math.floor(stringLiteralSize / 8);
  if (entryCount === 0 || stringLiteralDataSize === 0 || currentCount() >= maxCandidates) {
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

  const scored: Array<{ candidate: string; score: number; order: number }> = [];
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

    if (length <= 0 || length > MAX_ES3_CANDIDATE_BYTES) {
      continue;
    }
    const dataOffset = stringLiteralDataOffset + dataIndex;
    if (dataOffset + length > stringLiteralDataEnd) {
      continue;
    }

    const candidate = buf.toString('utf8', dataOffset, dataOffset + length);
    if (!isValidCandidateText(candidate) || localSeen.has(candidate)) {
      continue;
    }
    localSeen.add(candidate);

    const score = scoreIl2CppPasswordLiteral(candidate);
    if (score > 0) {
      scored.push({ candidate, score, order: i });
    }
  }

  scored.sort((x, y) => y.score - x.score || x.order - y.order);
  for (const item of scored) {
    if (currentCount() >= maxCandidates) break;
    addCandidate(item.candidate);
  }

  return true;
}

export async function extractUnityEs3PasswordCandidates(
  exePath: string,
  fs?: IFileSystem,
  options?: ExtractEs3PasswordOptions
): Promise<string[]> {
  options?.signal?.throwIfAborted();

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (val: string) => {
    if (!seen.has(val)) {
      seen.add(val);
      candidates.push(val);
    }
  };

  if (typeof exePath !== 'string' || !exePath.trim()) {
    for (const def of STAGE_3_DEFAULTS) {
      addCandidate(def);
    }
    return candidates;
  }

  const fileSystem = fs ?? new NodeFileSystemProvider();
  const maxAssetBytes = normalizePositiveInt(options?.maxAssetBytes, DEFAULT_MAX_ASSET_BYTES);
  const maxAssemblyBytes = normalizePositiveInt(
    options?.maxAssemblyBytes,
    DEFAULT_MAX_ASSEMBLY_BYTES
  );
  const maxMetadataBytes = normalizePositiveInt(
    options?.maxMetadataBytes,
    DEFAULT_MAX_METADATA_BYTES
  );
  const maxCandidates = normalizePositiveInt(options?.maxCandidates, MAX_ES3_CANDIDATES);

  const dataDirs = resolveUnityDataDirs(exePath);

  // Stage 1: ES3Defaults Asset Parse
  for (const dataDir of dataDirs) {
    if (candidates.length >= maxCandidates) break;
    for (const assetName of ['resources.assets', 'globalgamemanagers.assets']) {
      if (candidates.length >= maxCandidates) break;
      const assetPath = joinPaths(dataDir, assetName);
      const buf = await readBoundedFile(
        fileSystem,
        assetPath,
        maxAssetBytes,
        'es3-defaults',
        options
      );
      if (buf) {
        scanEs3DefaultsAssetBuffer(
          buf,
          addCandidate,
          maxCandidates,
          () => candidates.length,
          options?.signal
        );
      }
    }
  }

  // Stage 2: Mono Assembly Literal Fallback
  for (const dataDir of dataDirs) {
    if (candidates.length >= maxCandidates) break;
    for (const dllName of ['Assembly-CSharp.dll', 'Assembly-CSharp-firstpass.dll']) {
      if (candidates.length >= maxCandidates) break;
      const dllPath = joinPaths(dataDir, 'Managed', dllName);
      const buf = await readBoundedFile(
        fileSystem,
        dllPath,
        maxAssemblyBytes,
        'mono-assembly',
        options
      );
      if (buf) {
        scanMonoUsHeap(
          buf,
          addCandidate,
          maxCandidates,
          () => candidates.length,
          options?.signal
        );
      }
    }
  }

  // Stage 2b: IL2CPP Metadata Literal Fallback
  for (const dataDir of dataDirs) {
    if (candidates.length >= maxCandidates) break;
    for (const metaRel of [
      ['il2cpp_data', 'Metadata', 'global-metadata.dat'],
      ['Managed', 'Metadata', 'global-metadata.dat'],
    ] as const) {
      if (candidates.length >= maxCandidates) break;
      const metaPath = joinPaths(dataDir, ...metaRel);
      const buf = await readBoundedFile(
        fileSystem,
        metaPath,
        maxMetadataBytes,
        'il2cpp-metadata',
        options
      );
      const countBefore = candidates.length;
      if (
        buf &&
        scanIl2CppMetadataBuffer(
          buf,
          addCandidate,
          maxCandidates,
          () => candidates.length,
          options
        ) &&
        candidates.length > countBefore
      ) {
        break;
      }
    }
  }

  // Stage 3: Common Defaults
  for (const def of STAGE_3_DEFAULTS) {
    addCandidate(def);
  }

  if (options?.logger) {
    safeLog(options.logger, 'debug', '[es3-key-extractor] Completed ES3 password candidate extraction', {
      candidateCount: candidates.length,
      dataDirCount: dataDirs.length,
    });
  }

  return candidates;
}
