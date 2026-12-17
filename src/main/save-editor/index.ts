import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app } from 'electron';
import {
  SaveCodecError,
  YumeEngine,
  normalizeSaveEngineFamily,
  type EngineLogger,
  type SaveUpdatesPayload,
  type UnityAesKeyDescriptor,
} from '@yumeshelf/engine';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import { adaptFileSystem } from '../library-state/scanner';
import { sweepOrphanedSaveTmpFiles } from './fs-utils';
import { FileTranslationCache } from './translation-cache';
import {
  SaveDataEngine,
  type LoadSaveOptions,
  type SaveFormatStrategy,
  type WriteSaveOptions,
} from './engine';

export type SaveFormat = SaveFormatStrategy;
export type { LoadSaveOptions, SaveFormatStrategy, WriteSaveOptions };

export interface WriteSaveDataPayload {
  gameKey: string;
  fileName: string;
  updates?: SaveUpdatesPayload | Record<string, any>;
  data?: any;
  options?: WriteSaveOptions;
}

export interface SaveEditorService {
  listSaveFiles(gameKey: string): Promise<string[]>;
  loadSaveData(gameKey: string, fileName: string, options?: any): Promise<any>;
  writeSaveData(
    gameKeyOrPayload: string | WriteSaveDataPayload,
    fileName?: string,
    updatesOrData?: SaveUpdatesPayload | Record<string, any>,
    options?: WriteSaveOptions
  ): Promise<{ ok: boolean; error?: string; code?: string; bytesWritten?: number }>;
  renameSaveFile(
    gameKey: string,
    oldFileName: string,
    newFileName: string,
    overwrite?: boolean
  ): Promise<{ ok: boolean; renamed?: boolean; fileName?: string; error?: string; message?: string }>;
  deleteSaveFile(gameKey: string, fileName: string): Promise<{ ok: boolean }>;
  clearEs3Password(gameKey: string): Promise<{ ok: boolean; error?: string }>;
  loadTranslations(lang?: string): Promise<Record<string, string>>;
  saveTranslations(lang?: string, translations?: Record<string, string>): Promise<{ ok: boolean; error?: string }>;
}

export interface SaveEditorServiceConfig {
  libraryState: any;
  saveFolderResolver: any;
  translationsDir?: string;
  translationCache?: FileTranslationCache;
  nowProvider?: () => number;
  fsPromises?: typeof fs | typeof fs.promises;
  fs?: typeof fs;
  platform?: NodeJS.Platform;
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_LOG_KEYS = new Set([
  'password',
  'usedpassword',
  'es3password',
  'keyhex',
  'ivhex',
  'outerkey',
  'outeriv',
  'innerkey',
  'inneriv',
  'utagecryptkey',
]);

function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function sanitizeLoggerContext(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return sanitizeUserPaths(value);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeUserPaths(value.message),
      stack: value.stack ? sanitizeUserPaths(value.stack) : undefined,
      ...(value.cause !== undefined ? { causeChain: extractSanitizedCauseChain(value.cause) } : {}),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => sanitizeLoggerContext(item, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      if (SENSITIVE_LOG_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLoggerContext(v, seen);
      }
    }
    return out;
  }
  return value;
}

function resolveFsPromisesImpl(overrideFs?: typeof fs | typeof fs.promises): typeof fs.promises {
  const raw = overrideFs ?? fs;
  return 'promises' in (raw as any) && (raw as any).promises
    ? (raw as any).promises
    : (raw as any);
}

async function exists(p: string, fsImpl: typeof fs.promises): Promise<boolean> {
  try {
    await fsImpl.access(p);
    return true;
  } catch {
    return false;
  }
}

async function loadMetadata(
  dataDir: string,
  langDataDir: string | null,
  fsImpl: typeof fs.promises = fs.promises
) {
  const metadata: any = {
    variables: [],
    switches: [],
    items: {},
    weapons: {},
    armors: {},
    gameTitle: '',
  };

  try {
    async function getFilePath(fileName: string) {
      if (langDataDir) {
        const lp = path.join(langDataDir, fileName);
        if (await exists(lp, fsImpl)) return lp;
      }
      return path.join(dataDir, fileName);
    }

    const systemPath = await getFilePath('System.json');
    if (await exists(systemPath, fsImpl)) {
      const system = JSON.parse(await fsImpl.readFile(systemPath, 'utf8'));
      metadata.variables = system.variables || [];
      metadata.switches = system.switches || [];
      metadata.gameTitle = system.gameTitle || '';
    }

    async function loadItemType(fileName: string, target: Record<string, any>) {
      const p = await getFilePath(fileName);
      if (await exists(p, fsImpl)) {
        const list = JSON.parse(await fsImpl.readFile(p, 'utf8'));
        list.forEach((item: any) => {
          if (item?.id) {
            target[item.id] = {
              name: item.name,
              description: item.description,
              iconIndex: item.iconIndex,
            };
          }
        });
      }
    }

    await loadItemType('Items.json', metadata.items);
    await loadItemType('Weapons.json', metadata.weapons);
    await loadItemType('Armors.json', metadata.armors);
  } catch (err: any) {
    console.warn('[SAVE-EDITOR] Failed to load metadata:', sanitizeUserPaths(err?.message || String(err)));
  }

  return metadata;
}

export function resolveEffectiveSaveEngine(
  saveInfoEngine: string | null | undefined,
  recordEngine: unknown
): string | undefined {
  if (normalizeSaveEngineFamily(saveInfoEngine) !== null) {
    return saveInfoEngine ?? undefined;
  }
  if (typeof recordEngine === 'string' && recordEngine.trim()) {
    const trimmed = recordEngine.trim();
    const family = normalizeSaveEngineFamily(trimmed);
    if (family === null) {
      return saveInfoEngine ?? undefined;
    }
    return family !== 'other' ? family : trimmed;
  }
  return saveInfoEngine ?? undefined;
}

export async function resolveCandidateDataDir(
  exeDir: string,
  saveDir: string,
  fsImpl: Pick<typeof fs.promises, 'access'>
): Promise<string> {
  const parentOfSave = path.dirname(saveDir);
  const candidateDataDirs = [
    path.join(parentOfSave, 'data'),
    path.join(parentOfSave, 'Data'),
    path.join(exeDir, 'www', 'data'),
    path.join(exeDir, 'data'),
    path.join(exeDir, 'Data'),
    path.join(exeDir, 'bin', 'www', 'data'),
    path.join(exeDir, 'bin', 'data'),
  ];
  let dataDir = path.join(exeDir, 'www', 'data');
  for (const cand of candidateDataDirs) {
    try {
      await fsImpl.access(cand);
      dataDir = cand;
      break;
    } catch {
      // Try next candidate
    }
  }
  return dataDir;
}

export function createSaveEditorService(config: SaveEditorServiceConfig): SaveEditorService {
  const { libraryState, saveFolderResolver } = config;
  const fsImpl = resolveFsPromisesImpl(config.fsPromises ?? config.fs);
  const adaptedFs = adaptFileSystem(fsImpl);
  const autoKeyCache = new Map<string, { password: string; exeMtimeMs: number | null }>();
  const unityAesKeyCache = new Map<
    string,
    { descriptor: UnityAesKeyDescriptor; exeMtimeMs: number | null }
  >();
  const staleManualGames = new Set<string>();

  async function safeGetExeMtimeMs(exePath: string): Promise<number | null> {
    try {
      const st = await fsImpl.stat(exePath);
      return typeof st?.mtimeMs === 'number' ? st.mtimeMs : null;
    } catch {
      return null;
    }
  }

  const engineLogger: EngineLogger = {
    warn(message: string, context?: Record<string, unknown>) {
      const safeMsg = sanitizeUserPaths(message);
      if (context !== undefined) {
        console.warn(safeMsg, sanitizeLoggerContext(context));
      } else {
        console.warn(safeMsg);
      }
    },
    error(message: string, context?: Record<string, unknown>) {
      const safeMsg = sanitizeUserPaths(message);
      if (context !== undefined) {
        console.error(safeMsg, sanitizeLoggerContext(context));
      } else {
        console.error(safeMsg);
      }
    },
  };

  const translationsDir =
    config.translationsDir ??
    (app?.getPath ? app.getPath('userData') : path.join(os.tmpdir(), 'yumeshelf', 'userData'));

  // Non-blocking startup tmp sweep with sanitized error boundary
  void sweepOrphanedSaveTmpFiles(
    translationsDir,
    24 * 60 * 60 * 1000,
    config.nowProvider,
    { promises: fsImpl } as unknown as typeof fs
  ).catch((sweepErr: unknown) => {
    console.warn('[SAVE-EDITOR] Startup translation temp sweep failed:', {
      translationsDir: sanitizeUserPaths(translationsDir),
      error: sanitizeUserPaths(sweepErr instanceof Error ? sweepErr.message : String(sweepErr)),
    });
  });

  async function getGamePaths(gameKey: string) {
    const record = await libraryState.getGameRecord(gameKey);
    if (!record?.exePath) return null;

    const exeDir = path.dirname(record.exePath);
    const saveInfo = await saveFolderResolver.resolveSaveFolder(record.exePath, record.saveFolderOverride);

    if (!saveInfo?.path || saveInfo.overrideMissing) return null;

    const dataDir = await resolveCandidateDataDir(exeDir, saveInfo.path, fsImpl);

    let langDataDir: string | null = null;
    const langConfigPath = path.join(exeDir, 'www', 'language_config.json');
    if (await exists(langConfigPath, fsImpl)) {
      try {
        const langConfig = JSON.parse(await fsImpl.readFile(langConfigPath, 'utf8'));
        if (langConfig?.lang) {
          const potentialPath = path.join(exeDir, 'www', 'lang_packs', langConfig.lang, 'data');
          if (await exists(potentialPath, fsImpl)) {
            langDataDir = potentialPath;
          }
        }
      } catch (e: any) {
        console.warn('[SAVE-EDITOR] Failed to read language_config.json:', sanitizeUserPaths(e?.message || String(e)));
      }
    }

    const resolvedEngine = resolveEffectiveSaveEngine(saveInfo.engine, record.engine);

    return {
      exeDir,
      saveDir: saveInfo.path,
      dataDir,
      langDataDir,
      ...(resolvedEngine !== undefined ? { engine: resolvedEngine } : {}),
    };
  }

  const engine = new SaveDataEngine({
    getGamePaths,
    loadMetadata: (dataDir, langDataDir) => loadMetadata(dataDir, langDataDir, fsImpl),
    platform: config.platform,
    nowProvider: config.nowProvider,
    fs: config.fs,
    fsPromises: fsImpl,
  });

  const translationCache =
    config.translationCache ??
    new FileTranslationCache({
      translationsDir,
      fsPromises: fsImpl,
      nowProvider: config.nowProvider,
    });

  async function loadTranslations(lang = 'en'): Promise<Record<string, string>> {
    return translationCache.getAll(lang);
  }

  async function saveTranslations(
    lang = 'en',
    translations: Record<string, string> = {}
  ): Promise<{ ok: boolean; error?: string }> {
    const toDelete: string[] = [];
    const toUpdate = new Map<string, string>();
    for (const [k, v] of Object.entries(translations)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      if (typeof v === 'string') {
        if (k === v) {
          toDelete.push(k);
        } else {
          toUpdate.set(k, v);
        }
      }
    }
    if (toDelete.length > 0) {
      await translationCache.deleteMany(lang, toDelete);
    }
    if (toUpdate.size > 0) {
      await translationCache.setMany(lang, toUpdate);
    }
    return translationCache.flush(lang);
  }

  async function listSaveFiles(gameKey: string): Promise<string[]> {
    try {
      return await engine.listSaveFiles(gameKey);
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error('[SAVE-EDITOR] Error listing save files:', {
        gameKey: sanitizeUserPaths(gameKey),
        error: sanitizeUserPaths(rawMsg),
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
      });
      throw err;
    }
  }

  async function loadSaveData(gameKey: string, fileName: string, options?: LoadSaveOptions) {
    const record = await libraryState.getGameRecord(gameKey);
    const hasExplicitPassword = typeof options?.password === 'string';
    const manualPassword = typeof record?.es3Password === 'string' ? record.es3Password : undefined;

    try {
      const currentExeMtimeMs = record?.exePath ? await safeGetExeMtimeMs(record.exePath) : null;
      const cachedEntry = autoKeyCache.get(gameKey);
      let validCachedAutoPassword: string | undefined;
      if (cachedEntry) {
        if (cachedEntry.exeMtimeMs === currentExeMtimeMs) {
          validCachedAutoPassword = cachedEntry.password;
        } else {
          autoKeyCache.delete(gameKey);
        }
      }

      let effectivePassword: string | undefined;
      if (hasExplicitPassword) {
        effectivePassword = options!.password;
      } else if (
        manualPassword !== undefined &&
        !(staleManualGames.has(gameKey) && validCachedAutoPassword !== undefined)
      ) {
        effectivePassword = manualPassword;
      } else if (validCachedAutoPassword !== undefined) {
        effectivePassword = validCachedAutoPassword;
      }

      let matchedAutoCandidate: string | undefined;
      const resolveEs3Candidates =
        !hasExplicitPassword && record?.exePath
          ? async (signal?: AbortSignal) =>
              YumeEngine.extractEs3PasswordCandidates(record.exePath, adaptedFs, {
                signal,
                logger: engineLogger,
              })
          : undefined;

      const onEs3CandidateMatched = !hasExplicitPassword
        ? (candidate: string) => {
            matchedAutoCandidate = candidate;
          }
        : undefined;

      const cachedUnityAes = unityAesKeyCache.get(gameKey);
      let validCachedUnityAesKey: UnityAesKeyDescriptor | undefined;
      if (cachedUnityAes) {
        if (cachedUnityAes.exeMtimeMs === currentExeMtimeMs) {
          validCachedUnityAesKey = cachedUnityAes.descriptor;
        } else {
          unityAesKeyCache.delete(gameKey);
        }
      }

      let matchedUnityAesKey: UnityAesKeyDescriptor | undefined;
      const onUnityAesKeyMatched = (descriptor: UnityAesKeyDescriptor) => {
        matchedUnityAesKey = descriptor;
      };

      const result = await engine.loadSave(gameKey, fileName, {
        ...options,
        password: effectivePassword,
        exePath: record?.exePath,
        fileSystem: adaptedFs,
        unityAesKey: validCachedUnityAesKey,
        onUnityAesKeyMatched,
        logger: options?.logger ?? engineLogger,
        resolveEs3Candidates,
        onEs3CandidateMatched,
      });

      if (options?.shouldCancel?.() || options?.signal?.aborted) {
        throw createAbortError();
      }

      if (matchedUnityAesKey !== undefined) {
        const mtimeAfter = record?.exePath ? await safeGetExeMtimeMs(record.exePath) : null;
        unityAesKeyCache.set(gameKey, { descriptor: matchedUnityAesKey, exeMtimeMs: mtimeAfter });
      }

      if (matchedAutoCandidate !== undefined) {
        const mtimeAfter = record?.exePath ? await safeGetExeMtimeMs(record.exePath) : null;
        autoKeyCache.set(gameKey, { password: matchedAutoCandidate, exeMtimeMs: mtimeAfter });
        if (manualPassword !== undefined) {
          staleManualGames.add(gameKey);
        }
      } else if (hasExplicitPassword && result.strategy === 'unity-es3') {
        await libraryState.setGameEs3Password(gameKey, options!.password);
        staleManualGames.delete(gameKey);
      }

      return result;
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.error('[SAVE-EDITOR] Error loading save data:', {
          gameKey: sanitizeUserPaths(gameKey),
          fileName: sanitizeUserPaths(fileName),
          error: sanitizeUserPaths(err.message),
          stack: err.stack ? sanitizeUserPaths(err.stack) : undefined,
          causeChain: err.cause ? extractSanitizedCauseChain(err.cause) : undefined,
        });
        throw err;
      }

      if (
        err instanceof SaveCodecError &&
        (err.code === 'ES3_KEY_REQUIRED' || err.code === 'ES3_KEY_INVALID')
      ) {
        const code = hasExplicitPassword || manualPassword !== undefined ? 'ES3_KEY_INVALID' : 'ES3_KEY_REQUIRED';
        const baseMessage =
          err.message || (code === 'ES3_KEY_INVALID' ? 'Invalid ES3 password' : 'ES3 password required');
        const wrappedErr = new Error(sanitizeUserPaths(`[${code}] ${baseMessage}`), { cause: err });
        console.error('[SAVE-EDITOR] Error loading save data:', {
          gameKey: sanitizeUserPaths(gameKey),
          fileName: sanitizeUserPaths(fileName),
          error: sanitizeUserPaths(wrappedErr.message),
          stack: wrappedErr.stack ? sanitizeUserPaths(wrappedErr.stack) : undefined,
          causeChain: wrappedErr.cause ? extractSanitizedCauseChain(wrappedErr.cause) : undefined,
        });
        throw wrappedErr;
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error('[SAVE-EDITOR] Error loading save data:', {
        gameKey: sanitizeUserPaths(gameKey),
        fileName: sanitizeUserPaths(fileName),
        error: sanitizeUserPaths(rawMsg),
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
        causeChain: err instanceof Error && err.cause ? extractSanitizedCauseChain(err.cause) : undefined,
      });
      throw err;
    }
  }

  async function writeSaveData(
    gameKeyOrPayload: string | WriteSaveDataPayload,
    fileName?: string,
    updatesOrData?: SaveUpdatesPayload | Record<string, any>,
    options?: WriteSaveOptions
  ): Promise<{ ok: boolean; error?: string; code?: string; bytesWritten?: number }> {
    let gameKey: string;
    let resolvedFileName: string;
    let resolvedUpdatesOrData: SaveUpdatesPayload | Record<string, any>;
    let normalizedOptions: WriteSaveOptions | undefined;

    if (typeof gameKeyOrPayload === 'object' && gameKeyOrPayload !== null) {
      gameKey = gameKeyOrPayload.gameKey;
      resolvedFileName = gameKeyOrPayload.fileName;
      resolvedUpdatesOrData = (gameKeyOrPayload.updates ?? gameKeyOrPayload.data)!;
      normalizedOptions = gameKeyOrPayload.options ?? options;
    } else {
      gameKey = gameKeyOrPayload;
      resolvedFileName = fileName!;
      resolvedUpdatesOrData = updatesOrData!;
      normalizedOptions = options;
    }

    const { password: _ignoredPassword, ...safeWriteOptions } = normalizedOptions ?? {};

    try {
      const record = await libraryState.getGameRecord(gameKey);
      const manualPassword = typeof record?.es3Password === 'string' ? record.es3Password : undefined;
      const currentExeMtimeMs = record?.exePath ? await safeGetExeMtimeMs(record.exePath) : null;
      const cachedEntry = autoKeyCache.get(gameKey);
      let validCachedAutoPassword: string | undefined;
      if (cachedEntry) {
        if (cachedEntry.exeMtimeMs === currentExeMtimeMs) {
          validCachedAutoPassword = cachedEntry.password;
        } else {
          autoKeyCache.delete(gameKey);
        }
      }

      const resolvedPassword =
        manualPassword !== undefined &&
        !(staleManualGames.has(gameKey) && validCachedAutoPassword !== undefined)
          ? manualPassword
          : validCachedAutoPassword;

      let matchedAutoCandidate: string | undefined;
      const resolveEs3Candidates = record?.exePath
        ? async (signal?: AbortSignal) => {
            const mtimeNow = await safeGetExeMtimeMs(record.exePath);
            const cached = autoKeyCache.get(gameKey);
            if (cached && cached.exeMtimeMs === mtimeNow) {
              return [cached.password];
            }
            if (cached && cached.exeMtimeMs !== mtimeNow) {
              autoKeyCache.delete(gameKey);
            }
            return YumeEngine.extractEs3PasswordCandidates(record.exePath, adaptedFs, {
              signal,
              logger: engineLogger,
            });
          }
        : undefined;

      const onEs3CandidateMatched = (candidate: string) => {
        matchedAutoCandidate = candidate;
      };

      const cachedUnityAes = unityAesKeyCache.get(gameKey);
      let validCachedUnityAesKey: UnityAesKeyDescriptor | undefined;
      if (cachedUnityAes) {
        if (cachedUnityAes.exeMtimeMs === currentExeMtimeMs) {
          validCachedUnityAesKey = cachedUnityAes.descriptor;
        } else {
          unityAesKeyCache.delete(gameKey);
        }
      }

      let matchedUnityAesKey: UnityAesKeyDescriptor | undefined;
      const onUnityAesKeyMatched = (descriptor: UnityAesKeyDescriptor) => {
        matchedUnityAesKey = descriptor;
      };

      const res = await engine.writeSave(gameKey, resolvedFileName, resolvedUpdatesOrData, {
        ...safeWriteOptions,
        password: resolvedPassword,
        exePath: record?.exePath,
        fileSystem: adaptedFs,
        unityAesKey: validCachedUnityAesKey,
        onUnityAesKeyMatched,
        logger: safeWriteOptions.logger ?? engineLogger,
        resolveEs3Candidates,
        onEs3CandidateMatched,
      });

      if (matchedUnityAesKey !== undefined) {
        const mtimeAfter = record?.exePath ? await safeGetExeMtimeMs(record.exePath) : null;
        unityAesKeyCache.set(gameKey, { descriptor: matchedUnityAesKey, exeMtimeMs: mtimeAfter });
      }

      if (matchedAutoCandidate !== undefined) {
        const mtimeAfter = record?.exePath ? await safeGetExeMtimeMs(record.exePath) : null;
        autoKeyCache.set(gameKey, { password: matchedAutoCandidate, exeMtimeMs: mtimeAfter });
        if (manualPassword !== undefined) {
          staleManualGames.add(gameKey);
        }
      }

      return res;
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error('[SAVE-EDITOR] Error writing save data:', {
        gameKey: sanitizeUserPaths(gameKey),
        fileName: sanitizeUserPaths(resolvedFileName),
        error: sanitizeUserPaths(rawMsg),
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
        causeChain: err instanceof Error && err.cause ? extractSanitizedCauseChain(err.cause) : undefined,
      });
      throw err;
    }
  }

  async function renameSaveFile(
    gameKey: string,
    oldFileName: string,
    newFileName: string,
    overwrite = false
  ) {
    try {
      return await engine.renameSave(gameKey, oldFileName, newFileName, overwrite);
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error('[SAVE-EDITOR] Error renaming save file:', {
        gameKey: sanitizeUserPaths(gameKey),
        oldFileName: sanitizeUserPaths(oldFileName),
        newFileName: sanitizeUserPaths(newFileName),
        error: sanitizeUserPaths(rawMsg),
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
      });
      throw err;
    }
  }

  async function deleteSaveFile(gameKey: string, fileName: string) {
    try {
      return await engine.deleteSave(gameKey, fileName);
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error('[SAVE-EDITOR] Error deleting save file:', {
        gameKey: sanitizeUserPaths(gameKey),
        fileName: sanitizeUserPaths(fileName),
        error: sanitizeUserPaths(rawMsg),
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
      });
      throw err;
    }
  }

  async function clearEs3Password(gameKey: string): Promise<{ ok: boolean; error?: string }> {
    autoKeyCache.delete(gameKey);
    staleManualGames.delete(gameKey);
    await libraryState.setGameEs3Password(gameKey, null);
    return { ok: true };
  }

  return {
    listSaveFiles,
    loadSaveData,
    writeSaveData,
    renameSaveFile,
    deleteSaveFile,
    clearEs3Password,
    loadTranslations,
    saveTranslations,
  };
}
