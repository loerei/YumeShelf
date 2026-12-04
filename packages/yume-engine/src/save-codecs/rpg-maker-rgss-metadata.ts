import path from 'node:path';
import { resolveBundleRoot } from '../bundle/app-bundle-inspector.js';
import { NodeFileSystemProvider } from '../fs/node-fs-provider.js';
import { baseName, dirName, joinPaths } from '../save-resolvers/path-utils.js';
import type {
  EngineLogger,
  IFileSystem,
  SaveMetadataDto,
  SaveMetadataItemDto,
} from '../types.js';
import {
  RgssArchiveReader,
  readArchiveEntries,
  type RgssArchiveBatchResult,
  type RgssArchiveOptions,
} from './rgss-archive.js';
import {
  RubyInteger,
  decodeRubyStringValue,
  loadRubyMarshal,
} from './ruby-marshal.js';
import { safeLog } from './safe-log.js';
import { isDangerousKey } from './sanitize.js';

export interface RpgMakerRgssMetadataPaths {
  exeDir?: string;
  exePath?: string;
  dataDir?: string;
  saveDir?: string;
  langDataDir?: string;
  saveFileName?: string;
}

export interface RpgMakerRgssMetadataOptions extends RgssArchiveOptions {
  logger?: EngineLogger;
}

export interface RpgMakerRgssMetadataWithSource {
  metadata: SaveMetadataDto;
  sourcePath: string | null;
  mtimeMs: number | null;
}

type RgssDbExt = 'rvdata2' | 'rvdata' | 'rxdata';

function basenameOf(p: string): string {
  return path.posix.basename(p.replace(/\\/g, '/'));
}

function resolveExtensionOrder(saveFileName?: string): RgssDbExt[] {
  const lower = typeof saveFileName === 'string' ? saveFileName.trim().toLowerCase() : '';
  if (lower.endsWith('.rxdata')) {
    return ['rxdata', 'rvdata2', 'rvdata'];
  }
  if (lower.endsWith('.rvdata')) {
    return ['rvdata', 'rvdata2', 'rxdata'];
  }
  return ['rvdata2', 'rvdata', 'rxdata'];
}

function getIvar(obj: unknown, propName: string): unknown {
  if (!obj || typeof obj !== 'object') {
    return undefined;
  }
  const atKey = `@${propName}`;
  if (Object.hasOwn(obj, atKey)) {
    return (obj as Record<string, unknown>)[atKey];
  }
  const symKey = Symbol.for(atKey);
  if (Object.prototype.hasOwnProperty.call(obj, symKey)) {
    return (obj as Record<symbol, unknown>)[symKey];
  }
  if (Object.hasOwn(obj, propName)) {
    return (obj as Record<string, unknown>)[propName];
  }
  return undefined;
}

function unwrapIntegerId(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val >= 0 ? val : null;
  }
  if (val instanceof RubyInteger) {
    if (typeof val.value === 'bigint') {
      if (val.value < 0n || val.value > BigInt(Number.MAX_SAFE_INTEGER)) {
        return null;
      }
      return Number(val.value);
    }
    return Number.isInteger(val.value) && val.value >= 0 ? val.value : null;
  }
  return null;
}

function decodeStringList(rawList: unknown): string[] | undefined {
  if (!Array.isArray(rawList)) {
    return undefined;
  }
  return rawList.map((item) => decodeRubyStringValue(item) ?? '');
}

function decodeBaseItemRecord(
  rawList: unknown
): Record<string | number, SaveMetadataItemDto> | undefined {
  if (!Array.isArray(rawList)) {
    return undefined;
  }
  const record: Record<string | number, SaveMetadataItemDto> = {};
  let hasAny = false;

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const id = unwrapIntegerId(getIvar(entry, 'id'));
    if (id === null || isDangerousKey(String(id))) {
      continue;
    }

    const name = decodeRubyStringValue(getIvar(entry, 'name'));
    const description = decodeRubyStringValue(getIvar(entry, 'description'));
    const iconIndexRaw = unwrapIntegerId(getIvar(entry, 'icon_index'));

    const itemDto: SaveMetadataItemDto = {};
    if (name !== undefined) {
      itemDto.name = name;
    }
    if (description !== undefined) {
      itemDto.description = description;
    }
    if (iconIndexRaw !== null) {
      itemDto.iconIndex = iconIndexRaw;
    }

    record[id] = itemDto;
    hasAny = true;
  }

  return hasAny ? record : undefined;
}

function applyDecodedDatabaseEntry(
  metadata: SaveMetadataDto,
  kind: 'system' | 'items' | 'weapons' | 'armors',
  rawBuffer: Buffer,
  sourceLabel: string,
  options?: RpgMakerRgssMetadataOptions
): void {
  try {
    const decoded = loadRubyMarshal(rawBuffer, {
      regexp: 'wrap',
      logger: options?.logger,
      shouldCancel: options?.shouldCancel,
      maxBufferSizeBytes: options?.maxBufferSizeBytes,
      allowLargeSaves: options?.allowLargeSaves,
    });

    if (kind === 'system') {
      const variables = decodeStringList(getIvar(decoded, 'variables'));
      const switches = decodeStringList(getIvar(decoded, 'switches'));
      const gameTitle = decodeRubyStringValue(getIvar(decoded, 'game_title'));
      if (variables) metadata.variables = variables;
      if (switches) metadata.switches = switches;
      if (gameTitle !== undefined) metadata.gameTitle = gameTitle;
      return;
    }

    const record = decodeBaseItemRecord(decoded);
    if (record) {
      metadata[kind] = record;
    }
  } catch (err: unknown) {
    safeLog(
      options?.logger,
      'warn',
      `[rpg-maker-rgss-metadata] Failed to decode ${kind} database`,
      {
        sourceName: basenameOf(sourceLabel),
        error: err instanceof Error ? err.message : String(err),
      }
    );
  }
}

function collectCandidateDataDirs(paths: RpgMakerRgssMetadataPaths): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (d: string | undefined | null) => {
    if (!d || typeof d !== 'string') return;
    const trimmed = d.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      dirs.push(trimmed);
    }
  };

  if (paths.dataDir) {
    addDir(paths.dataDir);
    const base = baseName(paths.dataDir).toLowerCase();
    if (base !== 'data') {
      addDir(joinPaths(paths.dataDir, 'Data'));
      addDir(joinPaths(paths.dataDir, 'data'));
    }
  }

  const exeDir = paths.exeDir || (paths.exePath ? dirName(paths.exePath) : '');
  if (exeDir) {
    addDir(joinPaths(exeDir, 'Data'));
    addDir(joinPaths(exeDir, 'data'));
  }

  const bundleTarget = paths.exePath || paths.exeDir || '';
  const bundleRoot =
    resolveBundleRoot(bundleTarget) ||
    (bundleTarget && baseName(bundleTarget).toLowerCase().endsWith('.app') ? bundleTarget : null);
  if (bundleRoot) {
    addDir(joinPaths(bundleRoot, 'Contents', 'Resources', 'Data'));
    addDir(joinPaths(bundleRoot, 'Contents', 'Resources', 'data'));
  }

  if (paths.saveDir) {
    const saveParent = dirName(paths.saveDir);
    if (saveParent && saveParent !== paths.saveDir) {
      addDir(joinPaths(saveParent, 'Data'));
      addDir(joinPaths(saveParent, 'data'));
    }
  }

  return dirs;
}

function collectCandidateArchiveDirs(paths: RpgMakerRgssMetadataPaths): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (d: string | undefined | null) => {
    if (!d || typeof d !== 'string') return;
    const trimmed = d.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      dirs.push(trimmed);
    }
  };

  const exeDir = paths.exeDir || (paths.exePath ? dirName(paths.exePath) : '');
  if (exeDir) {
    addDir(exeDir);
  }

  const bundleTarget = paths.exePath || paths.exeDir || '';
  const bundleRoot =
    resolveBundleRoot(bundleTarget) ||
    (bundleTarget && baseName(bundleTarget).toLowerCase().endsWith('.app') ? bundleTarget : null);
  if (bundleRoot) {
    addDir(joinPaths(bundleRoot, 'Contents', 'Resources'));
  }

  if (paths.saveDir) {
    const saveParent = dirName(paths.saveDir);
    if (saveParent && saveParent !== paths.saveDir) {
      addDir(saveParent);
    }
  }

  return dirs;
}

async function tryLoadLooseDataDir(
  dir: string,
  exts: RgssDbExt[],
  fs: IFileSystem,
  options?: RpgMakerRgssMetadataOptions
): Promise<RpgMakerRgssMetadataWithSource | null> {
  const kinds: Array<{ key: 'system' | 'items' | 'weapons' | 'armors'; stem: string }> = [
    { key: 'system', stem: 'System' },
    { key: 'items', stem: 'Items' },
    { key: 'weapons', stem: 'Weapons' },
    { key: 'armors', stem: 'Armors' },
  ];

  let foundAny = false;
  let primarySourcePath: string | null = null;
  let primaryMtimeMs: number | null = null;
  const metadata: SaveMetadataDto = {};

  for (const kind of kinds) {
    for (const ext of exts) {
      const candidatePath = joinPaths(dir, `${kind.stem}.${ext}`);
      let stat: { isFile(): boolean; mtimeMs?: number };
      try {
        stat = await fs.stat(candidatePath);
        if (!stat.isFile()) {
          continue;
        }
      } catch {
        continue;
      }

      foundAny = true;
      if (primarySourcePath === null) {
        primarySourcePath = candidatePath;
        primaryMtimeMs = typeof stat.mtimeMs === 'number' ? stat.mtimeMs : null;
      }

      try {
        const raw = await fs.readFile(candidatePath);
        const buf = typeof raw === 'string' ? Buffer.from(raw, 'latin1') : raw;
        applyDecodedDatabaseEntry(metadata, kind.key, buf, candidatePath, options);
      } catch (err: unknown) {
        safeLog(
          options?.logger,
          'warn',
          `[rpg-maker-rgss-metadata] Failed to read loose ${kind.key} database`,
          {
            sourceName: basenameOf(candidatePath),
            error: err instanceof Error ? err.message : String(err),
          }
        );
      }
      break;
    }
  }

  if (!foundAny) {
    return null;
  }

  return {
    metadata,
    sourcePath: primarySourcePath,
    mtimeMs: primaryMtimeMs,
  };
}

export async function loadRpgMakerRgssMetadataWithSource(
  paths: RpgMakerRgssMetadataPaths,
  fs?: IFileSystem,
  options?: RpgMakerRgssMetadataOptions
): Promise<RpgMakerRgssMetadataWithSource> {
  const fileSystem = fs ?? new NodeFileSystemProvider();
  const exts = resolveExtensionOrder(paths.saveFileName);

  // 1. Loose Data/ / data/ directories take priority over archive fallback
  const candidateDirs = collectCandidateDataDirs(paths);
  for (const dir of candidateDirs) {
    const looseResult = await tryLoadLooseDataDir(dir, exts, fileSystem, options);
    if (looseResult) {
      return looseResult;
    }
  }

  // 2. Encrypted archive fallback (single readArchiveEntries pass per archive)
  const targetGroups: string[][] = [
    exts.map((ext) => `Data/System.${ext}`),
    exts.map((ext) => `Data/Items.${ext}`),
    exts.map((ext) => `Data/Weapons.${ext}`),
    exts.map((ext) => `Data/Armors.${ext}`),
  ];
  const groupKinds: Array<'system' | 'items' | 'weapons' | 'armors'> = [
    'system',
    'items',
    'weapons',
    'armors',
  ];

  const archiveDirs = collectCandidateArchiveDirs(paths);
  const seenArchives = new Set<string>();

  for (const archiveDir of archiveDirs) {
    const candidateArchives = await RgssArchiveReader.resolveCandidateArchives(
      archiveDir,
      fileSystem,
      paths.exePath
    );

    for (const archivePath of candidateArchives) {
      if (seenArchives.has(archivePath)) {
        continue;
      }
      seenArchives.add(archivePath);

      let batch: RgssArchiveBatchResult[];
      try {
        batch = await readArchiveEntries(archivePath, targetGroups, fileSystem, options);
      } catch (err: unknown) {
        safeLog(
          options?.logger,
          'warn',
          '[rpg-maker-rgss-metadata] Failed to read RGSS archive',
          {
            archiveName: basenameOf(archivePath),
            error: err instanceof Error ? err.message : String(err),
          }
        );
        continue;
      }

      if (batch.every((item) => item === null)) {
        continue;
      }

      const metadata: SaveMetadataDto = {};
      for (let i = 0; i < groupKinds.length; i += 1) {
        const entryResult = batch[i];
        const kind = groupKinds[i]!;
        if (!entryResult) {
          continue;
        }
        if ('error' in entryResult) {
          safeLog(
            options?.logger,
            'warn',
            `[rpg-maker-rgss-metadata] Failed to extract ${kind} from RGSS archive`,
            {
              archiveName: basenameOf(archivePath),
              entryName: basenameOf(entryResult.path),
              error: entryResult.error.message,
            }
          );
          continue;
        }
        applyDecodedDatabaseEntry(metadata, kind, entryResult.data, entryResult.path, options);
      }

      let mtimeMs: number | null = null;
      try {
        const stat = await fileSystem.stat(archivePath);
        mtimeMs = typeof stat.mtimeMs === 'number' ? stat.mtimeMs : null;
      } catch {
        mtimeMs = null;
      }

      return {
        metadata,
        sourcePath: archivePath,
        mtimeMs,
      };
    }
  }

  return {
    metadata: {},
    sourcePath: null,
    mtimeMs: null,
  };
}

export async function loadRpgMakerRgssMetadata(
  paths: RpgMakerRgssMetadataPaths,
  fs?: IFileSystem,
  options?: RpgMakerRgssMetadataOptions
): Promise<SaveMetadataDto> {
  const result = await loadRpgMakerRgssMetadataWithSource(paths, fs, options);
  return result.metadata;
}
