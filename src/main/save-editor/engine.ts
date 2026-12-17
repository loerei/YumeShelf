import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  SaveCodecError,
  YumeEngine,
  normalizeSaveEngineFamily,
  normalizeSaveStrategy,
  safeLog,
  type CanonicalSaveStrategy,
  type JsonSchemaDialect,
  type SaveCodecOptions,
  type SaveSchemaOptions,
} from '@yumeshelf/engine';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';
import { formatSaveTooLargeError } from '../../shared/save-size-limit';
import SaveMappingManager from './mapping-manager';
import { resilientRename, sweepOrphanedSaveTmpFiles } from './fs-utils';

// Import all format strategies
import rpgMakerMz from './formats/rpg-maker-mz';
import rpgMakerMv from './formats/rpg-maker-mv';
import rpgMakerRgss from './formats/rpg-maker-rgss';
import unrealGvas from './formats/unreal-gvas';
import rpgWolfSav from './formats/rpg-wolf-sav';
import unityMonoBin from './formats/unity-mono-bin';
import unityUtage from './formats/unity-utage';
import unityEs3 from './formats/unity-es3';
import unityAesJson from './formats/unity-aes-json';
import renpy from './formats/renpy';
import tincDoubleAesJson from './formats/tinc-double-aes-json';
import simpleKeyedJson from './formats/simple-keyed-json';
import pureJson from './formats/pure-json';
import bakinSgs from './formats/bakin-sgs';
import flashSol from './formats/flash-sol';

const DEFAULT_FORMATS_BY_STRATEGY = {
  'rpg-maker-mz': rpgMakerMz,
  'rpg-maker-mv': rpgMakerMv,
  'rpg-maker-rgss': rpgMakerRgss,
  'unreal-gvas': unrealGvas,
  'wolf-sav': rpgWolfSav,
  'unity-binary-formatter': unityMonoBin,
  'unity-utage': unityUtage,
  'unity-es3': unityEs3,
  'unity-aes-json': unityAesJson,
  'renpy-pickle': renpy,
  'tinc-double-aes-json': tincDoubleAesJson,
  'keyed-json': simpleKeyedJson,
  'pure-json': pureJson,
  'bakin-sgs': bakinSgs,
  'flash-sol': flashSol,
} satisfies Record<CanonicalSaveStrategy, SaveFormatStrategy>;

const DEFAULT_FORMAT_BY_STRATEGY: ReadonlyMap<CanonicalSaveStrategy, SaveFormatStrategy> = new Map(
  Object.entries(DEFAULT_FORMATS_BY_STRATEGY) as Array<[CanonicalSaveStrategy, SaveFormatStrategy]>
);

export type LoadSaveOptions = SaveCodecOptions & {
  fsPromises?: typeof fs | typeof fs.promises;
  fs?: typeof fs;
  maxDecompressedBytes?: number;
  resolveEs3Candidates?: (signal?: AbortSignal) => Promise<string[]>;
  onEs3CandidateMatched?: (password: string) => void;
  signal?: AbortSignal;
  shouldCancel?: () => boolean;
};

export type WriteSaveOptions = SaveCodecOptions & {
  isUpdates?: boolean;
  createBackup?: boolean;
  preserveBackup?: boolean;
  maxBackups?: number;
  maxBufferSizeBytes?: number;
  fsPromises?: typeof fs | typeof fs.promises;
  resolveEs3Candidates?: (signal?: AbortSignal) => Promise<string[]>;
  onEs3CandidateMatched?: (password: string) => void;
  signal?: AbortSignal;
  shouldCancel?: () => boolean;
};

function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export interface SaveFormatStrategy {
  strategy?: string;
  match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean;
  decode(rawData: Buffer, paths?: any, fileName?: string): Promise<any>;
  encode(jsonData: any, paths?: any, fileName?: string): Promise<Buffer>;
  metadata?(jsonData: any, paths?: any, fileName?: string, options?: LoadSaveOptions): Promise<any>;
}

export interface GamePaths {
  exeDir: string;
  saveDir: string;
  dataDir: string;
  langDataDir: string | null;
  engine?: string;
}

export interface SaveDataEngineConfig {
  getGamePaths(gameKey: string): Promise<GamePaths | null>;
  loadMetadata(dataDir: string, langDataDir: string | null): Promise<any>;
  platform?: NodeJS.Platform;
  nowProvider?: () => number;
  fs?: typeof fs;
  fsPromises?: typeof fs | typeof fs.promises;
}

const BACKUP_SUBDIR_NAME = '.yumeshelf-backups';

function getBackupPath(saveDir: string, fileName: string): string {
  return path.join(saveDir, BACKUP_SUBDIR_NAME, `${fileName}.bak`);
}

function resolveMaxBufferSizeBytes(raw?: unknown, allowLargeSaves?: boolean): number | undefined {
  if (allowLargeSaves === true || raw === Number.POSITIVE_INFINITY) {
    return undefined;
  }
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.trunc(raw)
    : DEFAULT_MAX_DECOMPRESSED_BYTES;
}

function isUnityEngine(engine?: string | null): boolean {
  return normalizeSaveEngineFamily(engine) === 'unity';
}

function normalizeGamePathsForContext(paths: GamePaths): {
  safePaths: Omit<GamePaths, 'engine'> & { engine?: string };
  codecPaths: NonNullable<SaveCodecOptions['paths']>;
} {
  const { engine: pathsEngine, ...restPaths } = paths;
  const safePaths =
    normalizeSaveEngineFamily(pathsEngine) !== null
      ? { ...restPaths, engine: pathsEngine }
      : restPaths;
  const codecPaths: NonNullable<SaveCodecOptions['paths']> = {
    exeDir: restPaths.exeDir,
    saveDir: restPaths.saveDir,
    dataDir: restPaths.dataDir,
    langDataDir: restPaths.langDataDir ?? undefined,
  };
  return { safePaths, codecPaths };
}

function snapshotDialectArray(
  raw: readonly JsonSchemaDialect[]
): readonly JsonSchemaDialect[] {
  const len = raw.length;
  const copy = new Array<JsonSchemaDialect>(len);
  for (let i = 0; i < len; i += 1) {
    if (Object.hasOwn(raw, i)) {
      copy[i] = raw[i];
    }
  }
  return copy;
}

export class SaveDataEngine {
  private readonly formats: SaveFormatStrategy[];
  private readonly defaultFormatByStrategy: ReadonlyMap<CanonicalSaveStrategy, SaveFormatStrategy> | null;
  private readonly config: SaveDataEngineConfig;
  public lastSweepPromise: Promise<void> | null = null;
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  private tempCounter = 0;

  constructor(config: SaveDataEngineConfig, customFormats?: SaveFormatStrategy[]) {
    this.config = config;
    this.defaultFormatByStrategy = customFormats ? null : DEFAULT_FORMAT_BY_STRATEGY;
    this.formats = customFormats || [
      rpgMakerMz,
      rpgMakerMv,
      rpgMakerRgss,
      unrealGvas,
      rpgWolfSav,
      unityMonoBin,
      unityUtage,
      unityEs3,
      unityAesJson,
      renpy,
      tincDoubleAesJson,
      simpleKeyedJson,
      pureJson,
      bakinSgs,
      flashSol,
    ];
  }

  private resolveFsPromises(overrideFs?: typeof fs | typeof fs.promises): typeof fs.promises {
    const raw = overrideFs ?? this.config.fsPromises ?? this.config.fs ?? fs;
    return 'promises' in (raw as any) && (raw as any).promises
      ? (raw as any).promises
      : (raw as any);
  }

  private normalizeMutexKey(p: string): string {
    const resolved = path.resolve(p);
    const targetPlatform = this.config.platform ?? process.platform;
    return targetPlatform === 'win32' || targetPlatform === 'darwin'
      ? resolved.toLowerCase()
      : resolved;
  }

  private queueWrite<T>(savePath: string, task: () => Promise<T>): Promise<T> {
    const key = this.normalizeMutexKey(savePath);
    const prev = this.writeQueues.get(key) ?? Promise.resolve();
    const current = prev
      .catch((prevErr) => {
        // Isolate predecessor rejection to prevent queue deadlock while retaining debug trace
        if (process.env.NODE_ENV !== 'production' && prevErr) {
          console.debug('[Mutex] Predecessor queue task rejected; isolating pipeline queue:', {
            key: sanitizeUserPaths(key),
            error: sanitizeUserPaths(prevErr instanceof Error ? prevErr.message : String(prevErr)),
            cause:
              prevErr instanceof Error && prevErr.cause
                ? sanitizeUserPaths((prevErr.cause as Error).message || String(prevErr.cause))
                : undefined,
          });
        }
      })
      .then(async () => task());
    this.writeQueues.set(key, current);

    return current.finally(() => {
      if (this.writeQueues.get(key) === current) {
        this.writeQueues.delete(key);
      }
    }) as Promise<T>;
  }

  private findFormatWithStrategy(
    fileName: string,
    rawData?: Buffer,
    jsonData?: any,
    options?: any
  ): { format: SaveFormatStrategy; strategy?: string } {
    if (this.defaultFormatByStrategy) {
      const strategy = YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options);
      const matched = strategy ? this.defaultFormatByStrategy.get(strategy) : undefined;
      if (!matched) {
        throw new Error(`Unsupported save file format for file: ${fileName}`);
      }
      return { format: matched, strategy: strategy ?? undefined };
    }
    const matched = this.formats.find((f) => f.match(fileName, rawData, jsonData, options));
    if (!matched) {
      throw new Error(`Unsupported save file format for file: ${fileName}`);
    }
    return { format: matched, strategy: matched.strategy };
  }

  findFormat(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): SaveFormatStrategy {
    return this.findFormatWithStrategy(fileName, rawData, jsonData, options).format;
  }

  async listSaveFiles(gameKey: string): Promise<string[]> {
    const paths = await this.config.getGamePaths(gameKey);
    const fsImpl = this.resolveFsPromises();
    if (!paths || !(await this.exists(paths.saveDir, fsImpl))) return [];

    const entries = await fsImpl.readdir(paths.saveDir, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (name.includes('.tmp.') || name.includes('.corrupt.')) {
        continue;
      }

      if (typeof entry !== 'string') {
        if (entry.isFile()) {
          // regular file
        } else if (entry.isSymbolicLink()) {
          try {
            const linkStat = await fsImpl.stat(path.join(paths.saveDir, name));
            if (!linkStat.isFile()) continue;
          } catch {
            // Exclude broken or dangling symlinks cleanly
            continue;
          }
        } else {
          continue;
        }
      }

      if (
        this.defaultFormatByStrategy
          ? YumeEngine.isSupportedSaveFile(name)
          : this.formats.some((fmt) => fmt.match(name))
      ) {
        files.push(name);
        continue;
      }

      if (isUnityEngine(paths.engine) && YumeEngine.isUnitySniffableSaveName(name)) {
        const fullPath = path.join(paths.saveDir, name);
        try {
          const stat = await fsImpl.stat(fullPath);
          if (!stat.isFile() || stat.size === 0) {
            continue;
          }
          const toRead = Math.min(stat.size, 4096);
          const headerBuf = Buffer.allocUnsafe(toRead);
          let handle: fs.promises.FileHandle | null = null;
          let bytesRead = 0;
          try {
            handle = await fsImpl.open(fullPath, 'r');
            const res = await handle.read(headerBuf, 0, toRead, 0);
            bytesRead = res.bytesRead;
          } finally {
            await handle?.close().catch(() => {});
          }
          const headerSlice = headerBuf.subarray(0, bytesRead);
          if (YumeEngine.isCandidateSaveFile(name, headerSlice, { engine: paths.engine, byteLength: stat.size })) {
            files.push(name);
          }
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          const isEnoent = code === 'ENOENT' || (err instanceof Error && /^ENOENT[:\s]/.test(err.message));
          if (!isEnoent) {
            console.warn('[SaveDataEngine] Failed to sniff Unity save candidate:', {
              fileName: sanitizeUserPaths(name),
              code: code ?? 'UNKNOWN',
              error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
            });
          }
          continue;
        }
      }
    }

    this.lastSweepPromise = sweepOrphanedSaveTmpFiles(
      paths.saveDir,
      24 * 60 * 60 * 1000,
      this.config.nowProvider,
      { promises: fsImpl } as unknown as typeof fs
    ).catch((sweepErr: unknown) => {
      console.warn('[SaveDataEngine] Background temp file sweep failed:', {
        saveDir: sanitizeUserPaths(paths.saveDir),
        error: sanitizeUserPaths(sweepErr instanceof Error ? sweepErr.message : String(sweepErr)),
      });
    });

    return files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }

  async loadSave(gameKey: string, fileName: string, options?: LoadSaveOptions) {
    const rawDialects = options?.dialects;
    const snapshotDialects: readonly JsonSchemaDialect[] | undefined = Array.isArray(rawDialects)
      ? snapshotDialectArray(rawDialects)
      : undefined;
    if (rawDialects !== undefined && !Array.isArray(rawDialects) && options?.logger) {
      safeLog(
        options.logger,
        'warn',
        '[SaveDataEngine] Ignoring non-array options.dialects; falling back to default dialects',
        { rawType: rawDialects === null ? 'null' : typeof rawDialects }
      );
    }

    const paths = await this.config.getGamePaths(gameKey);
    if (!paths) throw new Error('Could not resolve game paths');

    const savePath = this.resolveSafePath(paths.saveDir, fileName);

    return this.queueWrite(savePath, async () => {
      const { resolveEs3Candidates, onEs3CandidateMatched, dialects: _rawDialects, ...restOptions } =
        options ?? {};
      const signal = restOptions.signal;
      const codecOptions = restOptions;
      const fsImpl = this.resolveFsPromises(codecOptions.fsPromises);
      const stat = await fsImpl.stat(savePath);
      if (!stat.isFile()) {
        throw new Error(`Target save path is not a regular file: ${fileName}`);
      }
      if (stat.size === 0) {
        throw new Error(`Target save file is empty (0 bytes): ${fileName}`);
      }

      const maxBytes = resolveMaxBufferSizeBytes(codecOptions.maxBufferSizeBytes, codecOptions.allowLargeSaves);
      if (maxBytes !== undefined && stat.size > maxBytes) {
        throw new Error(formatSaveTooLargeError(stat.size, maxBytes));
      }

      const rawData = await fsImpl.readFile(savePath);
      if (rawData.length === 0) {
        throw new Error(`Target save file is empty (0 bytes): ${fileName}`);
      }

      const { safePaths } = normalizeGamePathsForContext(paths);
      const decodeContext = { ...codecOptions, ...safePaths };
      const { format: activeFormat, strategy: activeStrategy } = this.findFormatWithStrategy(
        fileName,
        rawData,
        undefined,
        decodeContext
      );

      let decodedData: any;
      try {
        decodedData = await activeFormat.decode(rawData, decodeContext, fileName);
      } catch (initialErr: unknown) {
        if (
          initialErr instanceof SaveCodecError &&
          (initialErr.code === 'ES3_KEY_REQUIRED' || initialErr.code === 'ES3_KEY_INVALID') &&
          resolveEs3Candidates
        ) {
          if (codecOptions.shouldCancel?.() || signal?.aborted) {
            throw createAbortError();
          }
          const localController = signal ? null : new AbortController();
          const effectiveSignal = signal ?? localController!.signal;
          let candidates: string[];
          try {
            candidates = await resolveEs3Candidates(effectiveSignal);
          } catch (extractErr: unknown) {
            if (extractErr instanceof Error && extractErr.name === 'AbortError') {
              throw extractErr;
            }
            throw initialErr;
          }

          if (codecOptions.shouldCancel?.() || effectiveSignal.aborted) {
            throw createAbortError();
          }

          let matched = false;
          for (const candidate of candidates) {
            if (codecOptions.shouldCancel?.() || effectiveSignal.aborted) {
              throw createAbortError();
            }
            try {
              decodedData = await activeFormat.decode(
                rawData,
                { ...decodeContext, password: candidate },
                fileName
              );
              if (codecOptions.shouldCancel?.() || effectiveSignal.aborted) {
                throw createAbortError();
              }
              onEs3CandidateMatched?.(candidate);
              matched = true;
              break;
            } catch (err: unknown) {
              if (
                err instanceof SaveCodecError &&
                (err.code === 'ES3_KEY_INVALID' || err.code === 'ES3_KEY_REQUIRED')
              ) {
                continue;
              }
              throw err;
            }
          }

          if (!matched) {
            throw initialErr;
          }
        } else {
          throw initialErr;
        }
      }

      // Inject user variable mappings without leaking host OS disk I/O
      const raw =
        codecOptions.fs ?? codecOptions.fsPromises ?? this.config.fs ?? this.config.fsPromises ?? fs;
      const rawFs = raw && typeof (raw as any).existsSync === 'function' ? (raw as typeof fs) : undefined;
      const mappingMgr = new SaveMappingManager(gameKey, {
        fs: rawFs,
        nowProvider: this.config.nowProvider,
      });

      if (decodedData && typeof decodedData === 'object') {
        decodedData._userMappings = mappingMgr.mappings.variables;
        if (process.env.NODE_ENV !== 'production' && mappingMgr.mappings.variables.length > 0) {
          console.debug('[SaveDataEngine] Injected user variable mappings into save schema extraction', {
            gameKey: sanitizeUserPaths(gameKey),
            count: mappingMgr.mappings.variables.length,
          });
        }
      }

      const metadata =
        typeof activeFormat.metadata === 'function'
          ? await activeFormat.metadata(decodedData, paths, fileName, {
              ...decodeContext,
              langDataDir: decodeContext.langDataDir ?? undefined,
              fsPromises: fsImpl,
            })
          : await this.config.loadMetadata(paths.dataDir, paths.langDataDir);

      const detected =
        activeFormat.strategy ||
        activeStrategy ||
        YumeEngine.detectSaveStrategy(fileName, rawData, decodedData, decodeContext);
      const resolvedStrategy = normalizeSaveStrategy(detected || fileName);
      const schemaOptions: SaveSchemaOptions = {
        ...(codecOptions.stalenessTimeoutMs !== undefined
          ? { stalenessTimeoutMs: codecOptions.stalenessTimeoutMs }
          : {}),
        ...(codecOptions.stalenessTracker !== undefined
          ? { stalenessTracker: codecOptions.stalenessTracker }
          : {}),
        ...(codecOptions.earlyExit !== undefined ? { earlyExit: codecOptions.earlyExit } : {}),
        ...(codecOptions.earlyExitRoots !== undefined
          ? { earlyExitRoots: codecOptions.earlyExitRoots }
          : {}),
        ...(codecOptions.onProgress !== undefined ? { onProgress: codecOptions.onProgress } : {}),
        ...(codecOptions.shouldCancel !== undefined ? { shouldCancel: codecOptions.shouldCancel } : {}),
        ...(codecOptions.logger !== undefined ? { logger: codecOptions.logger } : {}),
        ...(codecOptions.maxBufferSizeBytes !== undefined
          ? { maxBufferSizeBytes: codecOptions.maxBufferSizeBytes }
          : {}),
        ...(codecOptions.allowLargeSaves !== undefined
          ? { allowLargeSaves: codecOptions.allowLargeSaves }
          : {}),
        ...(snapshotDialects !== undefined ? { dialects: snapshotDialects } : {}),
        gameKey,
        fileName,
        metadata,
      };
      const normalizedDto = YumeEngine.extractSaveSchema(resolvedStrategy, decodedData, schemaOptions);

      return { ...normalizedDto, data: decodedData, metadata };
    });
  }

  async writeSave(
    gameKey: string,
    fileName: string,
    updatesOrData: Record<string, unknown> | Buffer,
    options?: WriteSaveOptions
  ): Promise<{ ok: boolean; error?: string }> {
    // Immediate guard against invalid zero-byte buffer inputs before acquiring locks
    if (Buffer.isBuffer(updatesOrData) && updatesOrData.length === 0) {
      throw new Error('Cannot write zero-byte save buffer');
    }

    if (options?.isUpdates === true) {
      if (
        !updatesOrData ||
        typeof updatesOrData !== 'object' ||
        Buffer.isBuffer(updatesOrData) ||
        Array.isArray(updatesOrData)
      ) {
        throw new Error('isUpdates option requires a plain object record');
      }
    }

    // Immediate entry guard: empty update objects, null, or undefined resolve as a safe no-op
    if (
      !updatesOrData ||
      (typeof updatesOrData === 'object' &&
        !Buffer.isBuffer(updatesOrData) &&
        Object.keys(updatesOrData).length === 0)
    ) {
      return { ok: true };
    }

    const rawDialects = options?.dialects;
    const snapshotDialects: readonly JsonSchemaDialect[] | undefined = Array.isArray(rawDialects)
      ? snapshotDialectArray(rawDialects)
      : undefined;
    if (rawDialects !== undefined && !Array.isArray(rawDialects) && options?.logger) {
      safeLog(
        options.logger,
        'warn',
        '[SaveDataEngine] Ignoring non-array options.dialects; falling back to default dialects',
        { rawType: rawDialects === null ? 'null' : typeof rawDialects }
      );
    }

    const paths = await this.config.getGamePaths(gameKey);
    if (!paths) throw new Error('Could not resolve game paths');
    const savePath = this.resolveSafePath(paths.saveDir, fileName);

    return this.queueWrite(savePath, async () => {
      let outputBuffer!: Buffer;
      const {
        resolveEs3Candidates,
        onEs3CandidateMatched,
        dialects: _rawDialects,
        ...restWriteOptions
      } = options ?? {};
      const signal = restWriteOptions.signal;
      const codecInputOptions = restWriteOptions;
      const fsImpl = this.resolveFsPromises(codecInputOptions.fsPromises);

      const isSurgicalUpdates =
        typeof codecInputOptions.isUpdates === 'boolean'
          ? codecInputOptions.isUpdates
          : updatesOrData !== null &&
            typeof updatesOrData === 'object' &&
            !Buffer.isBuffer(updatesOrData) &&
            Object.keys(updatesOrData).some((k) => k.includes(':'));

      const { safePaths, codecPaths } = normalizeGamePathsForContext(paths);

      if (isSurgicalUpdates) {
        const stat = await fsImpl.stat(savePath);
        if (!stat.isFile()) {
          throw new Error(`Target save path is not a regular file: ${fileName}`);
        }
        const maxBytes = resolveMaxBufferSizeBytes(
          codecInputOptions.maxBufferSizeBytes,
          codecInputOptions.allowLargeSaves
        );
        if (maxBytes !== undefined && stat.size > maxBytes) {
          throw new Error(formatSaveTooLargeError(stat.size, maxBytes));
        }
        const rawBuffer = await fsImpl.readFile(savePath);
        if (rawBuffer.length === 0) {
          throw new Error(`Target save file on disk is empty (0 bytes): ${fileName}`);
        }
        const encodeContext = { ...codecInputOptions, ...safePaths };
        const { format, strategy: activeStrategy } = this.findFormatWithStrategy(
          fileName,
          rawBuffer,
          undefined,
          encodeContext
        );
        const detectedStrategy =
          format.strategy ||
          activeStrategy ||
          YumeEngine.detectSaveStrategy(fileName, rawBuffer, undefined, encodeContext) ||
          fileName;
        const resolvedStrategy = normalizeSaveStrategy(detectedStrategy);

        const codecOptions: SaveCodecOptions = {
          ...codecInputOptions,
          ...(snapshotDialects !== undefined ? { dialects: snapshotDialects } : {}),
          ...safePaths,
          langDataDir: paths.langDataDir ?? undefined,
          paths: codecPaths,
          fileName,
          savePath,
        };

        try {
          outputBuffer = await YumeEngine.applySaveUpdates(
            resolvedStrategy,
            rawBuffer,
            updatesOrData as Record<string, any>,
            codecOptions
          );
        } catch (initialErr: unknown) {
          if (
            initialErr instanceof SaveCodecError &&
            (initialErr.code === 'ES3_KEY_REQUIRED' || initialErr.code === 'ES3_KEY_INVALID') &&
            resolveEs3Candidates
          ) {
            signal?.throwIfAborted();
            if (codecInputOptions.shouldCancel?.()) {
              throw createAbortError();
            }
            const localController = signal ? null : new AbortController();
            const effectiveSignal = signal ?? localController!.signal;
            let candidates: string[];
            try {
              candidates = await resolveEs3Candidates(effectiveSignal);
            } catch (extractErr: unknown) {
              if (extractErr instanceof Error && extractErr.name === 'AbortError') {
                throw extractErr;
              }
              throw initialErr;
            }

            effectiveSignal.throwIfAborted();
            if (codecInputOptions.shouldCancel?.()) {
              throw createAbortError();
            }

            let matched = false;
            for (const candidate of candidates) {
              effectiveSignal.throwIfAborted();
              if (codecInputOptions.shouldCancel?.()) {
                throw createAbortError();
              }
              try {
                outputBuffer = await YumeEngine.applySaveUpdates(
                  resolvedStrategy,
                  rawBuffer,
                  updatesOrData as Record<string, any>,
                  { ...codecOptions, password: candidate }
                );
                effectiveSignal.throwIfAborted();
                if (codecInputOptions.shouldCancel?.()) {
                  throw createAbortError();
                }
                onEs3CandidateMatched?.(candidate);
                matched = true;
                break;
              } catch (err: unknown) {
                if (
                  err instanceof SaveCodecError &&
                  (err.code === 'ES3_KEY_INVALID' || err.code === 'ES3_KEY_REQUIRED')
                ) {
                  continue;
                }
                throw err;
              }
            }

            if (!matched) {
              throw initialErr;
            }
          } else {
            throw initialErr;
          }
        }
      } else {
        const encodeContext = { ...codecInputOptions, ...safePaths };
        const format = this.findFormat(fileName, undefined, updatesOrData, encodeContext);
        const cleanData = this.sanitizeSaveData(updatesOrData);
        outputBuffer = await format.encode(cleanData, encodeContext, fileName);
      }

      if (!outputBuffer || outputBuffer.length === 0) {
        throw new Error('Engine generated zero-byte save buffer; aborting write');
      }

      const nowMs = this.config.nowProvider ? this.config.nowProvider() : Date.now();
      const tempPath = `${savePath}.tmp.${nowMs}_${process.pid}_${++this.tempCounter}_${crypto.randomBytes(4).toString('hex')}`;
      let handle: any = null;

      // Ensure parent directory exists recursively before allocating temporary staging file
      await fsImpl.mkdir(path.dirname(savePath), { recursive: true });

      try {
        try {
          handle = await fsImpl.open(tempPath, 'w');
          await handle.writeFile(outputBuffer);
          if (typeof handle.sync === 'function') {
            await handle.sync();
          }
        } finally {
          if (handle) {
            await handle.close().catch(() => {});
            handle = null;
          }
        }

        // Backup creation before atomic replacement (stored inside .yumeshelf-backups/ subfolder):
        if (codecInputOptions.createBackup !== false && (await this.exists(savePath, fsImpl))) {
          const bakPath = getBackupPath(paths.saveDir, fileName);
          try {
            await fsImpl.mkdir(path.dirname(bakPath), { recursive: true });
            await fsImpl.copyFile(savePath, bakPath);
          } catch (err: any) {
            console.warn('[SaveDataEngine] Failed to create backup file:', sanitizeUserPaths(err?.message || String(err)));
          }
        }

        await resilientRename(tempPath, savePath, 5, 50, { promises: fsImpl } as unknown as typeof fs);
      } catch (err) {
        await fsImpl.unlink(tempPath).catch(() => {});
        throw err;
      }

      return { ok: true };
    });
  }

  async renameSave(
    gameKey: string,
    oldFileName: string,
    newFileName: string,
    overwrite = false
  ): Promise<{ ok: boolean; renamed?: boolean; fileName?: string; error?: string; message?: string }> {
    if (!newFileName || typeof newFileName !== 'string') {
      throw new Error('New save file name cannot be empty');
    }
    const trimmedNewName = newFileName.trim();
    if (!trimmedNewName) {
      throw new Error('New save file name cannot be empty');
    }

    const paths = await this.config.getGamePaths(gameKey);
    if (!paths) throw new Error('Could not resolve game paths');

    if (!(isUnityEngine(paths.engine) && YumeEngine.isUnitySniffableSaveName(trimmedNewName))) {
      this.findFormat(trimmedNewName);
    }

    const oldPath = this.resolveSafePath(paths.saveDir, oldFileName);
    const newPath = this.resolveSafePath(paths.saveDir, trimmedNewName);
    const fsImpl = this.resolveFsPromises();

    // Same-name identity no-op (preserves legacy test expectation: renamed: false)
    if (oldPath === newPath) {
      return { ok: true, renamed: false, fileName: trimmedNewName };
    }

    const normOld = this.normalizeMutexKey(oldPath);
    const normNew = this.normalizeMutexKey(newPath);
    const isCaseOnlyRename = normOld === normNew;

    const oldBak = getBackupPath(paths.saveDir, oldFileName);
    const newBak = getBackupPath(paths.saveDir, trimmedNewName);
    const legacyOldBak = `${oldPath}.bak`;
    const legacyNewBak = `${newPath}.bak`;

    const migrateBackup = async () => {
      const sourceBak = (await this.exists(oldBak, fsImpl))
        ? oldBak
        : (await this.exists(legacyOldBak, fsImpl))
          ? legacyOldBak
          : null;
      if (!sourceBak) return;
      try {
        await fsImpl.mkdir(path.dirname(newBak), { recursive: true });
        await resilientRename(sourceBak, newBak, 5, 50, { promises: fsImpl } as unknown as typeof fs);
      } catch (err: any) {
        console.warn('[SaveDataEngine] Failed to migrate backup file:', {
          source: sanitizeUserPaths(sourceBak),
          dest: sanitizeUserPaths(newBak),
          error: sanitizeUserPaths(err?.message || String(err)),
        });
      }
    };

    if (isCaseOnlyRename) {
      // Single mutex lock acquisition for case-only rename to prevent self-deadlock
      return this.queueWrite(oldPath, async () => {
        if (!(await this.exists(oldPath, fsImpl))) {
          throw new Error(`Original save file does not exist: ${oldFileName}`);
        }
        await this.assertUnitySniffedCandidate(oldPath, trimmedNewName, paths.engine, fsImpl);
        await resilientRename(oldPath, newPath, 5, 50, { promises: fsImpl } as unknown as typeof fs);
        await migrateBackup();
        return { ok: true, renamed: true, fileName: trimmedNewName };
      });
    }

    // Distinct path rename: establish deterministic total lock ordering lexicographically
    const [firstPath, secondPath] = [oldPath, newPath].sort((a, b) =>
      this.normalizeMutexKey(a).localeCompare(this.normalizeMutexKey(b))
    );

    return this.queueWrite(firstPath, () =>
      this.queueWrite(secondPath, async () => {
        if (!(await this.exists(oldPath, fsImpl))) {
          throw new Error(`Original save file does not exist: ${oldFileName}`);
        }
        await this.assertUnitySniffedCandidate(oldPath, trimmedNewName, paths.engine, fsImpl);
        const targetExists = await this.exists(newPath, fsImpl);
        if (targetExists && !overwrite) {
          return {
            ok: false,
            error: 'FILE_EXISTS',
            message: `Target save file already exists: ${trimmedNewName}`,
          };
        }
        await resilientRename(oldPath, newPath, 5, 50, { promises: fsImpl } as unknown as typeof fs);
        if (targetExists && overwrite) {
          const hasSourceBak =
            (await this.exists(oldBak, fsImpl)) || (await this.exists(legacyOldBak, fsImpl));
          if (!hasSourceBak) {
            if (await this.exists(newBak, fsImpl)) {
              await fsImpl.unlink(newBak).catch(() => {});
            }
          }
          if (await this.exists(legacyNewBak, fsImpl)) {
            await fsImpl.unlink(legacyNewBak).catch(() => {});
          }
        }
        await migrateBackup();
        return { ok: true, renamed: true, fileName: trimmedNewName };
      })
    );
  }

  async deleteSave(gameKey: string, fileName: string) {
    const paths = await this.config.getGamePaths(gameKey);
    if (!paths) throw new Error('Could not resolve game paths');

    const savePath = this.resolveSafePath(paths.saveDir, fileName);
    const fsImpl = this.resolveFsPromises();

    return this.queueWrite(savePath, async () => {
      if (await this.exists(savePath, fsImpl)) {
        await fsImpl.unlink(savePath);
      }

      for (const bakPath of [getBackupPath(paths.saveDir, fileName), `${savePath}.bak`]) {
        try {
          if (await this.exists(bakPath, fsImpl)) {
            await fsImpl.unlink(bakPath);
          }
        } catch (err: any) {
          console.warn('[SaveDataEngine] Failed to unlink backup file:', sanitizeUserPaths(err?.message || String(err)));
        }
      }

      return { ok: true };
    });
  }

  sanitizeSaveData(data: any): any {
    if (Buffer.isBuffer(data)) return data;
    if (!data || typeof data !== 'object') return data;
    const clean = { ...data };
    for (const sym of Object.getOwnPropertySymbols(data)) {
      const desc = Object.getOwnPropertyDescriptor(data, sym);
      if (desc) {
        Object.defineProperty(clean, sym, desc);
      }
    }
    delete clean._userMappings;
    return clean;
  }

  private async assertUnitySniffedCandidate(
    filePath: string,
    targetName: string,
    engine: string | undefined,
    fsImpl: typeof fs.promises
  ): Promise<void> {
    if (!isUnityEngine(engine) || !YumeEngine.isUnitySniffableSaveName(targetName)) {
      return;
    }
    const stat = await fsImpl.stat(filePath);
    const toRead = Math.min(stat.size, 4096);
    const headerBuf = Buffer.allocUnsafe(toRead);
    let handle: fs.promises.FileHandle | null = null;
    let bytesRead = 0;
    try {
      handle = await fsImpl.open(filePath, 'r');
      if (toRead > 0) {
        const res = await handle.read(headerBuf, 0, toRead, 0);
        bytesRead = res.bytesRead;
      }
    } finally {
      await handle?.close().catch(() => {});
    }
    const headerSlice = headerBuf.subarray(0, bytesRead);
    if (!YumeEngine.isCandidateSaveFile(targetName, headerSlice, { engine, byteLength: stat.size })) {
      throw new Error(`Unsupported save file format for file: ${targetName}`);
    }
  }

  private resolveSafePath(baseDir: string, fileName: string): string {
    if (!fileName || fileName.includes('/') || fileName.includes('\\') || path.basename(fileName) !== fileName) {
      throw new Error('Invalid save file path: Path traversal detected');
    }
    const targetPath = path.join(baseDir, fileName);
    const resolvedPath = path.resolve(targetPath);
    const resolvedBase = path.resolve(baseDir);

    if (!resolvedPath.startsWith(resolvedBase + path.sep) && resolvedPath !== resolvedBase) {
      throw new Error('Invalid save file path: Path traversal detected');
    }
    return targetPath;
  }

  private async exists(p: string, customFs?: typeof fs | typeof fs.promises): Promise<boolean> {
    try {
      const fsTarget = this.resolveFsPromises(customFs);
      await fsTarget.access(p);
      return true;
    } catch {
      return false;
    }
  }
}
