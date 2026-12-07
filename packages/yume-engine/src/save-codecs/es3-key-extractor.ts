import { NodeFileSystemProvider } from '../fs/node-fs-provider.js';
import { joinPaths } from '../save-resolvers/path-utils.js';
import type { EngineLogger, IFileSystem } from '../types.js';
import { safeLog } from './safe-log.js';
import {
  DEFAULT_MAX_ASSET_BYTES,
  DEFAULT_MAX_ASSEMBLY_BYTES,
  DEFAULT_MAX_METADATA_BYTES,
  MAX_SCAN_ITERATIONS,
  isValidUnityLiteralText,
  normalizePositiveInt,
  readBoundedUnityFile,
  resolveUnityDataDirs,
  scanIl2CppStringLiterals,
  scanMonoUsHeap,
} from './unity-string-extractor.js';

export {
  DEFAULT_MAX_ASSET_BYTES,
  DEFAULT_MAX_ASSEMBLY_BYTES,
  DEFAULT_MAX_METADATA_BYTES,
  MAX_SCAN_ITERATIONS,
};

export const MAX_ES3_CANDIDATES = 512;
export const MAX_ES3_CANDIDATE_BYTES = 256;

const STAGE_3_DEFAULTS = ['password', '', '123456'] as const;
const ES3_DEFAULTS_MARKER = Buffer.from('ES3Defaults', 'utf8');
const ES3_DEFAULTS_WINDOW_BYTES = 2048;

export interface ExtractEs3PasswordOptions {
  maxAssetBytes?: number;
  maxAssemblyBytes?: number;
  maxMetadataBytes?: number;
  maxCandidates?: number;
  signal?: AbortSignal;
  logger?: EngineLogger;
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
          if (isValidUnityLiteralText(text, MAX_ES3_CANDIDATE_BYTES)) {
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

function scanIl2CppMetadataBuffer(
  buf: Buffer,
  addCandidate: (c: string) => void,
  maxCandidates: number,
  currentCount: () => number,
  options?: ExtractEs3PasswordOptions
): boolean {
  if (currentCount() >= maxCandidates) {
    return true;
  }

  const scored: Array<{ candidate: string; score: number; order: number }> = [];
  const parsed = scanIl2CppStringLiterals(
    buf,
    (candidate, index) => {
      const score = scoreIl2CppPasswordLiteral(candidate);
      if (score > 0) {
        scored.push({ candidate, score, order: index });
      }
    },
    {
      signal: options?.signal,
      logger: options?.logger,
      maxLiteralBytes: MAX_ES3_CANDIDATE_BYTES,
      logTag: '[es3-key-extractor]',
    }
  );
  if (!parsed) {
    return false;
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
      const buf = await readBoundedUnityFile(
        fileSystem,
        assetPath,
        maxAssetBytes,
        'es3-defaults',
        { signal: options?.signal, logger: options?.logger, logTag: '[es3-key-extractor]' }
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
      const buf = await readBoundedUnityFile(
        fileSystem,
        dllPath,
        maxAssemblyBytes,
        'mono-assembly',
        { signal: options?.signal, logger: options?.logger, logTag: '[es3-key-extractor]' }
      );
      if (buf) {
        scanMonoUsHeap(
          buf,
          addCandidate,
          maxCandidates,
          () => candidates.length,
          options?.signal,
          MAX_ES3_CANDIDATE_BYTES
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
      const buf = await readBoundedUnityFile(
        fileSystem,
        metaPath,
        maxMetadataBytes,
        'il2cpp-metadata',
        { signal: options?.signal, logger: options?.logger, logTag: '[es3-key-extractor]' }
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
