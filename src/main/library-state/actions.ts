import * as path from 'node:path';
import {
    isPlainObject,
    isSafeRecordKey,
    DANGEROUS_KEYS,
    normalizeLibraryConfigShape,
    WRAPPER_DIRECTORY_NAMES,
    adaptFileSystem,
    type LibraryConfig
} from './scanner';
import { MAX_COMMITTED_SESSION_IDS } from './migrations';
import {
    AppBundleInspector,
    YumeEngine,
    resolveBundleRoot
} from '@yumeshelf/engine';
import type { GameAddonConfig } from '@yumeshelf/addons';
import {
    normalizePathForPlatform,
    isSubsumedBy,
    subsumeLibraryPaths,
    buildGameKey,
    getFolderBaseName,
    normalizePlatformInput,
    type PlatformInput
} from '../../shared/path-subsumption';
import {
    normalizeGameRecord,
    normalizeGameAddons,
    mergeGameAddons,
    choosePrimaryRecord,
    compareLogicalRecordDepth,
    buildLogicalGames,
    buildLogicalGameId,
    type LogicalGame
} from './continuity';
import { resolveLibraryFolderToOpen } from './config';
import { sanitizeUserPaths, extractSanitizedCauseChain } from '../../shared/path-sanitizer';

function readStoredGames(db: any): Record<string, any> {
    return isPlainObject(db.games) ? db.games : {};
}

function isValidGameKey(gameKey: unknown): gameKey is string {
    return typeof gameKey === 'string' && gameKey.trim().length > 0 && isSafeRecordKey(gameKey);
}

function resolveLogicalGroupKeys(games: Record<string, any>, gameKey: string): string[] {
    if (!isValidGameKey(gameKey)) {
        return [];
    }
    const targetRecord = Object.prototype.hasOwnProperty.call(games, gameKey) ? games[gameKey] : undefined;
    const targetGameId = targetRecord
        ? buildLogicalGameId({ ...targetRecord, gameKey })
        : ((gameKey.startsWith('game:') || gameKey.startsWith('path:')) ? gameKey : undefined);

    if (!targetGameId) {
        return [];
    }

    return Object.entries(games)
        .filter(
            ([k, record]) =>
                isSafeRecordKey(k) &&
                Object.prototype.hasOwnProperty.call(games, k) &&
                record &&
                buildLogicalGameId({ ...(record as any), gameKey: k }) === targetGameId
        )
        .map(([k]) => k);
}

function assertNotDegraded(context: any, actionTag: string, gameKey: string): void {
    if (context.isDegraded?.() === true) {
        console.warn(`[LIBRARY_STATE][${actionTag}] Operation aborted: database is in DEGRADED state`, {
            gameKey: sanitizeUserPaths(gameKey)
        });
        throw new Error('Database is in degraded state');
    }
}

export async function renameGame(context: any, gameKey: string, newName: string): Promise<boolean> {
    if (!isValidGameKey(gameKey)) {
        return false;
    }

    assertNotDegraded(context, 'RENAME_GAME', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'RENAME_GAME', gameKey);

    const games = readStoredGames(db);
    const matchedKeys = resolveLogicalGroupKeys(games, gameKey);
    if (matchedKeys.length === 0) {
        return false;
    }

    const previousValues = matchedKeys.map((k) => ({
        key: k,
        name: games[k]?.name,
        hadName: Object.prototype.hasOwnProperty.call(games[k], 'name'),
        customName: games[k]?.customName,
        hadCustomName: Object.prototype.hasOwnProperty.call(games[k], 'customName')
    }));

    matchedKeys.forEach((k) => {
        if (isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && games[k]) {
            games[k].name = newName;
            games[k].customName = true;
        }
    });

    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return true;
    } catch (err) {
        previousValues.forEach(({ key, name, hadName, customName, hadCustomName }) => {
            if (isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(games, key) && games[key]) {
                if (hadName) {
                    games[key].name = name;
                } else {
                    delete games[key].name;
                }
                if (hadCustomName) {
                    games[key].customName = customName;
                } else {
                    delete games[key].customName;
                }
            }
        });
        console.error('[LIBRARY_STATE][RENAME_GAME] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export async function toggleFavorite(
    context: any,
    gameKey: string,
    targetFavorite?: boolean
): Promise<boolean> {
    if (!isValidGameKey(gameKey)) {
        throw new Error(`Game not found: ${gameKey}`);
    }

    assertNotDegraded(context, 'TOGGLE_FAVORITE', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'TOGGLE_FAVORITE', gameKey);

    const games = readStoredGames(db);
    const matchedKeys = resolveLogicalGroupKeys(games, gameKey);

    if (matchedKeys.length === 0) {
        throw new Error(`Game not found: ${gameKey}`);
    }

    const currentFavorite = matchedKeys.some((k) => Boolean(games[k]?.favorite));
    const nextFavorite = typeof targetFavorite === 'boolean' ? targetFavorite : !currentFavorite;

    const previousFavorites = matchedKeys.map((k: string) => ({
        key: k,
        favorite: games[k]?.favorite
    }));

    matchedKeys.forEach((k: string) => {
        if (isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && games[k]) {
            games[k].favorite = nextFavorite;
        }
    });

    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return nextFavorite;
    } catch (err) {
        previousFavorites.forEach(({ key, favorite }) => {
            if (isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(games, key) && games[key]) {
                games[key].favorite = favorite;
            }
        });
        console.error('[LIBRARY_STATE][TOGGLE_FAVORITE] Failed to persist favorite toggle:', {
            gameKey: sanitizeUserPaths(gameKey),
            targetFavorite,
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export async function toggleRunInBackground(context: any, gameKey: string): Promise<boolean> {
    if (!isValidGameKey(gameKey)) {
        return false;
    }

    assertNotDegraded(context, 'TOGGLE_RUN_IN_BACKGROUND', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'TOGGLE_RUN_IN_BACKGROUND', gameKey);

    const games = readStoredGames(db);
    const matchedKeys = resolveLogicalGroupKeys(games, gameKey);
    if (matchedKeys.length === 0) {
        return false;
    }

    const currentRunInBackground = matchedKeys.some((k) => Boolean(games[k]?.runInBackground));
    const nextRunInBackground = !currentRunInBackground;

    const previousValues = matchedKeys.map((k) => ({
        key: k,
        value: games[k]?.runInBackground,
        hadProp: Object.prototype.hasOwnProperty.call(games[k], 'runInBackground')
    }));

    matchedKeys.forEach((k) => {
        if (isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && games[k]) {
            games[k].runInBackground = nextRunInBackground;
        }
    });

    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return nextRunInBackground;
    } catch (err) {
        previousValues.forEach(({ key, value, hadProp }) => {
            if (isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(games, key) && games[key]) {
                if (hadProp) {
                    games[key].runInBackground = value;
                } else {
                    delete games[key].runInBackground;
                }
            }
        });
        console.error('[LIBRARY_STATE][TOGGLE_RUN_IN_BACKGROUND] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export async function toggleAutoTranslate(context: any, gameKey: string): Promise<boolean> {
    if (!isValidGameKey(gameKey)) {
        return false;
    }

    assertNotDegraded(context, 'TOGGLE_AUTO_TRANSLATE', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'TOGGLE_AUTO_TRANSLATE', gameKey);

    const games = readStoredGames(db);
    const matchedKeys = resolveLogicalGroupKeys(games, gameKey);
    if (matchedKeys.length === 0) {
        return false;
    }

    const currentAutoTranslate = matchedKeys.some((k) => Boolean(games[k]?.autoTranslate));
    const nextAutoTranslate = !currentAutoTranslate;

    const previousValues = matchedKeys.map((k) => ({
        key: k,
        value: games[k]?.autoTranslate,
        hadProp: Object.prototype.hasOwnProperty.call(games[k], 'autoTranslate')
    }));

    matchedKeys.forEach((k) => {
        if (isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && games[k]) {
            games[k].autoTranslate = nextAutoTranslate;
        }
    });

    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return nextAutoTranslate;
    } catch (err) {
        previousValues.forEach(({ key, value, hadProp }) => {
            if (isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(games, key) && games[key]) {
                if (hadProp) {
                    games[key].autoTranslate = value;
                } else {
                    delete games[key].autoTranslate;
                }
            }
        });
        console.error('[LIBRARY_STATE][TOGGLE_AUTO_TRANSLATE] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

function isStrictPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isStrictValidAddonId(addonId: unknown): addonId is string {
    return (
        typeof addonId === 'string' &&
        addonId.trim().length > 0 &&
        isSafeRecordKey(addonId) &&
        isSafeRecordKey(addonId.trim())
    );
}

function validateAndCloneAddonConfig(config: unknown): GameAddonConfig {
    if (!isStrictPlainObject(config)) {
        throw new Error('Invalid add-on config: expected plain object');
    }
    if (!isStrictValidAddonId(config.addonId)) {
        throw new Error(`Invalid addonId: ${String(config.addonId)}`);
    }
    if (typeof config.enabled !== 'boolean') {
        throw new Error(`Invalid enabled flag for addonId "${config.addonId}": expected boolean`);
    }

    if (config.settings === undefined) {
        return {
            addonId: config.addonId,
            enabled: config.enabled
        };
    }

    if (!isStrictPlainObject(config.settings) || Object.getOwnPropertySymbols(config.settings).length > 0) {
        throw new Error(`Invalid settings for addonId "${config.addonId}": expected plain object`);
    }

    const cleanSettings: Record<string, string | number | boolean> = {};
    for (const key of Object.getOwnPropertyNames(config.settings)) {
        if (!isSafeRecordKey(key) || !isSafeRecordKey(key.trim())) {
            throw new Error(`Disallowed settings key "${key}" for addonId "${config.addonId}"`);
        }
        const val = config.settings[key];
        if (typeof val === 'string' || typeof val === 'boolean') {
            cleanSettings[key] = val;
        } else if (typeof val === 'number' && Number.isFinite(val)) {
            cleanSettings[key] = val;
        } else {
            throw new Error(`Invalid settings value for key "${key}" on addonId "${config.addonId}"`);
        }
    }

    return {
        addonId: config.addonId,
        enabled: config.enabled,
        settings: cleanSettings
    };
}

function cloneAddonEntry(entry: GameAddonConfig): GameAddonConfig {
    return entry.settings !== undefined
        ? { addonId: entry.addonId, enabled: entry.enabled, settings: { ...entry.settings } }
        : { addonId: entry.addonId, enabled: entry.enabled };
}

function cloneRawAddonsForRollback(raw: unknown): unknown {
    if (!Array.isArray(raw)) {
        return raw;
    }
    return raw.map((item) => {
        if (!isPlainObject(item)) {
            return item;
        }
        return {
            ...item,
            ...(isPlainObject(item.settings) ? { settings: { ...item.settings } } : {})
        };
    });
}

function resolveLogicalGroupBaseAddons(
    games: Record<string, any>,
    matchedKeys: string[]
): GameAddonConfig[] {
    const groupRecords = matchedKeys
        .filter((k) => isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && isPlainObject(games[k]))
        .map((k) => ({ ...games[k], gameKey: k, relativePath: games[k].relativePath || k }));
    if (groupRecords.length === 0) {
        return [];
    }
    const ordered = [...groupRecords].sort(compareLogicalRecordDepth);
    const primary = choosePrimaryRecord(ordered);
    return (
        mergeGameAddons(
            primary?.addons,
            ...ordered.map((r) => r?.addons)
        ) ?? []
    );
}

export async function setGameAddonConfig(
    context: any,
    gameKey: string,
    config: GameAddonConfig
): Promise<GameAddonConfig[]> {
    if (!isValidGameKey(gameKey)) {
        throw new Error(`Invalid gameKey: ${String(gameKey)}`);
    }
    const validatedEntry = validateAndCloneAddonConfig(config);

    assertNotDegraded(context, 'SET_GAME_ADDON_CONFIG', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'SET_GAME_ADDON_CONFIG', gameKey);

    const games = readStoredGames(db);
    const matchedKeys = resolveLogicalGroupKeys(games, gameKey);
    if (matchedKeys.length === 0) {
        throw new Error(`Game not found: ${gameKey}`);
    }

    const baseAddons = resolveLogicalGroupBaseAddons(games, matchedKeys);
    const nextAddons: GameAddonConfig[] = [];
    let replaced = false;
    for (const existingEntry of baseAddons) {
        if (existingEntry.addonId === validatedEntry.addonId) {
            nextAddons.push(cloneAddonEntry(validatedEntry));
            replaced = true;
        } else {
            nextAddons.push(cloneAddonEntry(existingEntry));
        }
    }
    if (!replaced) {
        nextAddons.push(cloneAddonEntry(validatedEntry));
    }

    const previousValues = matchedKeys.map((k) => ({
        key: k,
        hadProp: Object.prototype.hasOwnProperty.call(games[k], 'addons'),
        value: cloneRawAddonsForRollback(games[k]?.addons)
    }));

    for (const k of matchedKeys) {
        if (isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && games[k]) {
            games[k].addons = nextAddons.map(cloneAddonEntry);
        }
    }

    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return nextAddons.map(cloneAddonEntry);
    } catch (err) {
        for (const { key, hadProp, value } of previousValues) {
            if (isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(games, key) && games[key]) {
                if (hadProp) {
                    games[key].addons = value;
                } else {
                    delete games[key].addons;
                }
            }
        }
        console.error('[LIBRARY_STATE][SET_GAME_ADDON_CONFIG] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            addonId: validatedEntry.addonId,
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export async function removeGameAddonConfig(
    context: any,
    gameKey: string,
    addonId: string
): Promise<GameAddonConfig[]> {
    if (!isValidGameKey(gameKey)) {
        throw new Error(`Invalid gameKey: ${String(gameKey)}`);
    }
    if (!isStrictValidAddonId(addonId)) {
        throw new Error(`Invalid addonId: ${String(addonId)}`);
    }

    assertNotDegraded(context, 'REMOVE_GAME_ADDON_CONFIG', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'REMOVE_GAME_ADDON_CONFIG', gameKey);

    const games = readStoredGames(db);
    const matchedKeys = resolveLogicalGroupKeys(games, gameKey);
    if (matchedKeys.length === 0) {
        throw new Error(`Game not found: ${gameKey}`);
    }

    const baseAddons = resolveLogicalGroupBaseAddons(games, matchedKeys);
    const nextAddons = baseAddons
        .filter((entry) => entry.addonId !== addonId)
        .map(cloneAddonEntry);

    const previousValues = matchedKeys.map((k) => ({
        key: k,
        hadProp: Object.prototype.hasOwnProperty.call(games[k], 'addons'),
        value: cloneRawAddonsForRollback(games[k]?.addons)
    }));

    for (const k of matchedKeys) {
        if (isSafeRecordKey(k) && Object.prototype.hasOwnProperty.call(games, k) && games[k]) {
            if (nextAddons.length > 0) {
                games[k].addons = nextAddons.map(cloneAddonEntry);
            } else {
                delete games[k].addons;
            }
        }
    }

    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return nextAddons.map(cloneAddonEntry);
    } catch (err) {
        for (const { key, hadProp, value } of previousValues) {
            if (isSafeRecordKey(key) && Object.prototype.hasOwnProperty.call(games, key) && games[key]) {
                if (hadProp) {
                    games[key].addons = value;
                } else {
                    delete games[key].addons;
                }
            }
        }
        console.error('[LIBRARY_STATE][REMOVE_GAME_ADDON_CONFIG] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            addonId,
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export async function pruneAddonFromAllGames(
    context: any,
    addonId: string
): Promise<number> {
    if (!isStrictValidAddonId(addonId)) {
        throw new Error(`Invalid addonId: ${String(addonId)}`);
    }

    assertNotDegraded(context, 'PRUNE_ADDON_FROM_ALL_GAMES', addonId);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'PRUNE_ADDON_FROM_ALL_GAMES', addonId);

    interface BucketSnapshot {
        bucket: Record<string, any>;
        key: string;
        hadProp: boolean;
        value: unknown;
    }
    const snapshots: BucketSnapshot[] = [];
    let prunedCount = 0;

    const pruneBucket = (bucket: unknown) => {
        if (!isPlainObject(bucket)) {
            return;
        }
        for (const [key, record] of Object.entries(bucket)) {
            if (!isSafeRecordKey(key) || !isPlainObject(record) || !Array.isArray(record.addons)) {
                continue;
            }
            const hasTarget = record.addons.some(
                (entry: any) => isPlainObject(entry) && entry.addonId === addonId
            );
            if (!hasTarget) {
                continue;
            }

            snapshots.push({
                bucket,
                key,
                hadProp: Object.prototype.hasOwnProperty.call(record, 'addons'),
                value: cloneRawAddonsForRollback(record.addons)
            });

            const remaining = normalizeGameAddons(
                record.addons.filter(
                    (entry: any) => !(isPlainObject(entry) && entry.addonId === addonId)
                )
            );
            if (remaining && remaining.length > 0) {
                record.addons = remaining;
            } else {
                delete record.addons;
            }
            prunedCount++;
        }
    };

    pruneBucket(db.games);
    pruneBucket(db.archivedGames);

    if (prunedCount === 0) {
        return 0;
    }

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return prunedCount;
    } catch (err) {
        for (const { bucket, key, hadProp, value } of snapshots) {
            if (isSafeRecordKey(key) && isPlainObject(bucket[key])) {
                if (hadProp) {
                    bucket[key].addons = value;
                } else {
                    delete bucket[key].addons;
                }
            }
        }
        console.error('[LIBRARY_STATE][PRUNE_ADDON_FROM_ALL_GAMES] Failed to persist mutation:', {
            addonId,
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

function resolveTargetGameKey(games: Record<string, any>, gameKey: string): { targetKey: string | null; targetGroup?: any } {
    if (!isSafeRecordKey(gameKey)) {
        return { targetKey: null };
    }
    if (Object.prototype.hasOwnProperty.call(games, gameKey) && games[gameKey]) {
        return { targetKey: gameKey };
    }
    const normalizedGames = Object.entries(games)
        .filter(([storedGameKey]) => isSafeRecordKey(storedGameKey))
        .map(([storedGameKey, record]) => normalizeGameRecord(storedGameKey, record));
    const targetGroup = buildLogicalGames(normalizedGames).find((record) => record.gameId === gameKey);
    return { targetKey: targetGroup?.gameKey || null, targetGroup };
}

export async function addPlaytime(context: any, gameKey: string, durationMs: number): Promise<void> {
    if (!isValidGameKey(gameKey)) {
        return;
    }

    assertNotDegraded(context, 'ADD_PLAYTIME', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'ADD_PLAYTIME', gameKey);

    const games = readStoredGames(db);
    const { targetKey } = resolveTargetGameKey(games, gameKey);

    if (!targetKey || !isSafeRecordKey(targetKey) || !Object.prototype.hasOwnProperty.call(games, targetKey) || !games[targetKey]) {
        return;
    }

    const safeDurationMs = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    const record = games[targetKey];
    const prevPlaytime = record.playtime;
    const hadPrevPlaytime = Object.prototype.hasOwnProperty.call(record, 'playtime');
    const currentPlaytime = typeof record.playtime === 'number' && Number.isFinite(record.playtime) ? record.playtime : 0;

    record.playtime = currentPlaytime + safeDurationMs;
    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
    } catch (err) {
        if (hadPrevPlaytime) {
            record.playtime = prevPlaytime;
        } else {
            delete record.playtime;
        }
        console.error('[LIBRARY_STATE][ADD_PLAYTIME] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export interface FinalizeTrackedSessionResult {
    committed: boolean;
    alreadyCommitted?: boolean;
    targetKey?: string;
    targetBucket?: 'games' | 'archivedGames';
    reason?: 'degraded' | 'game-not-found';
}

function resolveSessionTargetInBucket(
    bucket: unknown,
    gameKey: string,
    normGameKey: string,
    normExePath: string,
    targetPlatform?: PlatformInput
): { targetKey: string; record: Record<string, any> } | null {
    if (!isPlainObject(bucket)) {
        return null;
    }
    const recordBucket = bucket as Record<string, unknown>;

    if (Object.prototype.hasOwnProperty.call(recordBucket, gameKey) && isPlainObject(recordBucket[gameKey])) {
        return { targetKey: gameKey, record: recordBucket[gameKey] as Record<string, any> };
    }

    const safeEntries = Object.entries(recordBucket).filter(
        ([k, record]) => isSafeRecordKey(k) && isPlainObject(record)
    ) as Array<[string, Record<string, any>]>;

    if (normGameKey) {
        for (const [k, record] of safeEntries) {
            const normK = normalizePathForPlatform(k, targetPlatform);
            if (normK && normK === normGameKey) {
                return { targetKey: k, record };
            }
        }
    }

    if (normExePath) {
        for (const [k, record] of safeEntries) {
            const rawRecordExe = typeof record.exePath === 'string' ? record.exePath.trim() : '';
            const normRecordExe = rawRecordExe ? normalizePathForPlatform(rawRecordExe, targetPlatform) : '';
            if (normRecordExe && normRecordExe === normExePath) {
                return { targetKey: k, record };
            }
        }
    }

    if (normGameKey) {
        for (const [k, record] of safeEntries) {
            const rawFolder = typeof record.folderPath === 'string' ? record.folderPath.trim() : '';
            const normFolder = rawFolder ? normalizePathForPlatform(rawFolder, targetPlatform) : '';
            if (normFolder && normFolder === normGameKey) {
                return { targetKey: k, record };
            }
        }
    }

    const logicalMatches = safeEntries.filter(
        ([k, record]) => buildLogicalGameId({ ...record, gameKey: k }) === gameKey
    );
    if (logicalMatches.length > 0) {
        if (normExePath) {
            const exeMatched = logicalMatches.find(([, record]) => {
                const rawRecordExe = typeof record.exePath === 'string' ? record.exePath.trim() : '';
                const normRecordExe = rawRecordExe ? normalizePathForPlatform(rawRecordExe, targetPlatform) : '';
                return normRecordExe && normRecordExe === normExePath;
            });
            if (exeMatched) {
                return { targetKey: exeMatched[0], record: exeMatched[1] };
            }
        }
        return { targetKey: logicalMatches[0][0], record: logicalMatches[0][1] };
    }

    return null;
}

export async function finalizeTrackedSession(
    context: any,
    gameKey: string,
    durationMs: number,
    endedAt: number,
    exePath?: string,
    sessionId?: string
): Promise<FinalizeTrackedSessionResult> {
    if (!isSafeRecordKey(gameKey) || !gameKey.trim()) {
        return { committed: false, reason: 'game-not-found' };
    }

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][FINALIZE_TRACKED_SESSION] Operation aborted: database is in DEGRADED state', {
            gameKey: sanitizeUserPaths(gameKey)
        });
        throw new Error('Database is in degraded state');
    }

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][FINALIZE_TRACKED_SESSION] Operation aborted: database is in DEGRADED state', {
            gameKey: sanitizeUserPaths(gameKey)
        });
        throw new Error('Database is in degraded state');
    }

    const existingCommittedIds: string[] = Array.isArray(db.committedSessionIds)
        ? db.committedSessionIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
        : [];
    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (normalizedSessionId && existingCommittedIds.includes(normalizedSessionId)) {
        return { committed: false, alreadyCommitted: true };
    }

    const targetPlatform: PlatformInput | undefined = context.targetPlatform;
    const normGameKey = normalizePathForPlatform(gameKey, targetPlatform);
    const normExePath = typeof exePath === 'string' && exePath.trim()
        ? normalizePathForPlatform(exePath.trim(), targetPlatform)
        : '';

    let targetBucket: 'games' | 'archivedGames' = 'games';
    let resolved = resolveSessionTargetInBucket(db.games, gameKey, normGameKey, normExePath, targetPlatform);
    if (!resolved) {
        resolved = resolveSessionTargetInBucket(db.archivedGames, gameKey, normGameKey, normExePath, targetPlatform);
        if (resolved) {
            targetBucket = 'archivedGames';
        }
    }

    if (!resolved) {
        return { committed: false, reason: 'game-not-found' };
    }

    const { targetKey, record: targetRecord } = resolved;
    const prevPlaytime = targetRecord.playtime;
    const hadPrevPlaytime = Object.prototype.hasOwnProperty.call(targetRecord, 'playtime');
    const prevLastPlayed = targetRecord.lastPlayed;
    const hadPrevLastPlayed = Object.prototype.hasOwnProperty.call(targetRecord, 'lastPlayed');
    const prevCommittedSessionIds = Array.isArray(db.committedSessionIds) ? [...db.committedSessionIds] : undefined;

    const safeDurationMs = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    const safeEndedAt = typeof endedAt === 'number' && Number.isFinite(endedAt) && endedAt > 0 ? endedAt : Date.now();

    const currentPlaytime = typeof targetRecord.playtime === 'number' && Number.isFinite(targetRecord.playtime)
        ? targetRecord.playtime
        : 0;
    const currentLastPlayed = typeof targetRecord.lastPlayed === 'number' && Number.isFinite(targetRecord.lastPlayed)
        ? targetRecord.lastPlayed
        : 0;

    targetRecord.playtime = currentPlaytime + safeDurationMs;
    targetRecord.lastPlayed = Math.max(currentLastPlayed, safeEndedAt);

    if (normalizedSessionId) {
        const nextCommittedIds = [...existingCommittedIds, normalizedSessionId];
        db.committedSessionIds = nextCommittedIds.length > MAX_COMMITTED_SESSION_IDS
            ? nextCommittedIds.slice(-MAX_COMMITTED_SESSION_IDS)
            : nextCommittedIds;
    }

    const persist = persistDbDirectly || saveDB;
    try {
        await persist(db);
    } catch (err: unknown) {
        if (hadPrevPlaytime) {
            targetRecord.playtime = prevPlaytime;
        } else {
            delete targetRecord.playtime;
        }
        if (hadPrevLastPlayed) {
            targetRecord.lastPlayed = prevLastPlayed;
        } else {
            delete targetRecord.lastPlayed;
        }
        if (prevCommittedSessionIds !== undefined) {
            db.committedSessionIds = prevCommittedSessionIds;
        } else {
            delete db.committedSessionIds;
        }
        console.error('[LIBRARY_STATE][FINALIZE_TRACKED_SESSION] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }

    return {
        committed: true,
        targetKey,
        targetBucket
    };
}

export async function getGameRecord(context: any, gameKey: string): Promise<Record<string, any> | null> {
    const { loadDB } = context;
    const db = await loadDB();
    const games = readStoredGames(db);
    
    if (Object.prototype.hasOwnProperty.call(games, gameKey)) return games[gameKey];

    for (const [internalKey, record] of Object.entries(games)) {
        const logicalId = buildLogicalGameId({ ...record, gameKey: internalKey });
        if (logicalId === gameKey) {
            return record;
        }
    }

    return null;
}

export async function setSaveFolderOverride(context: any, gameKey: string, folderPath: string): Promise<any> {
    if (!isValidGameKey(gameKey)) {
        return null;
    }

    assertNotDegraded(context, 'SET_SAVE_FOLDER_OVERRIDE', gameKey);

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    assertNotDegraded(context, 'SET_SAVE_FOLDER_OVERRIDE', gameKey);

    const games = readStoredGames(db);

    let targetKey = gameKey;
    if (!Object.prototype.hasOwnProperty.call(games, gameKey)) {
        for (const [internalKey, record] of Object.entries(games)) {
            if (!isSafeRecordKey(internalKey)) continue;
            const logicalId = buildLogicalGameId({ ...record, gameKey: internalKey });
            if (logicalId === gameKey) {
                targetKey = internalKey;
                break;
            }
        }
    }

    if (!isSafeRecordKey(targetKey) || !Object.prototype.hasOwnProperty.call(games, targetKey) || !games[targetKey]) {
        return null;
    }

    const record = games[targetKey];
    const prevOverride = record.saveFolderOverride;
    const hadPrevOverride = Object.prototype.hasOwnProperty.call(record, 'saveFolderOverride');

    record.saveFolderOverride = folderPath || undefined;
    db.games = games;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return { ok: true, saveFolderOverride: record.saveFolderOverride || null };
    } catch (err) {
        if (hadPrevOverride) {
            record.saveFolderOverride = prevOverride;
        } else {
            delete record.saveFolderOverride;
        }
        console.error('[LIBRARY_STATE][SET_SAVE_FOLDER_OVERRIDE] Failed to persist mutation:', {
            gameKey: sanitizeUserPaths(gameKey),
            ...(folderPath ? { folderPath: sanitizeUserPaths(folderPath) } : {}),
            errorChain: extractSanitizedCauseChain(err)
        });
        throw err;
    }
}

export async function getGameEs3Password(context: any, gameKey: string): Promise<string | null> {
    if (typeof gameKey !== 'string' || !gameKey.trim() || DANGEROUS_KEYS.has(gameKey)) {
        return null;
    }
    const record = await getGameRecord(context, gameKey);
    if (typeof record?.es3Password === 'string' && record.es3Password.trim()) {
        return record.es3Password.trim();
    }
    return null;
}

export async function setGameEs3Password(
    context: any,
    gameKey: string,
    password: string | null
): Promise<{ ok: boolean; hasEs3Password: boolean } | null> {
    if (typeof gameKey !== 'string' || !gameKey.trim() || DANGEROUS_KEYS.has(gameKey)) {
        return null;
    }

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][SET_ES3_PASSWORD] Operation aborted: database is in DEGRADED state', {
            gameKey: sanitizeUserPaths(gameKey),
        });
        throw new Error('Database is in degraded state');
    }

    const { loadDB, saveDB } = context;
    const db = await loadDB();

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][SET_ES3_PASSWORD] Operation aborted: database is in DEGRADED state', {
            gameKey: sanitizeUserPaths(gameKey),
        });
        throw new Error('Database is in degraded state');
    }

    const games = readStoredGames(db);
    let targetKey = gameKey;
    if (!Object.prototype.hasOwnProperty.call(games, gameKey)) {
        for (const [internalKey, record] of Object.entries(games)) {
            if (DANGEROUS_KEYS.has(internalKey)) continue;
            const logicalId = buildLogicalGameId({ ...record, gameKey: internalKey });
            if (logicalId === gameKey) {
                targetKey = internalKey;
                break;
            }
        }
    }

    if (DANGEROUS_KEYS.has(targetKey) || !Object.prototype.hasOwnProperty.call(games, targetKey)) {
        return null;
    }

    const normalizedPassword =
        typeof password === 'string' && password.trim() ? password.trim() : undefined;
    const previousPassword = games[targetKey].es3Password;

    if (normalizedPassword !== undefined) {
        games[targetKey].es3Password = normalizedPassword;
    } else {
        delete games[targetKey].es3Password;
    }
    db.games = games;

    try {
        await saveDB(db);
    } catch (err: unknown) {
        if (previousPassword !== undefined) {
            games[targetKey].es3Password = previousPassword;
        } else {
            delete games[targetKey].es3Password;
        }
        console.error('[LIBRARY_STATE][SET_ES3_PASSWORD] Failed to persist ES3 password:', {
            gameKey: sanitizeUserPaths(gameKey),
            error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
            stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
        });
        throw err;
    }

    return { ok: true, hasEs3Password: normalizedPassword !== undefined };
}

export async function setFolderAlias(
    context: any,
    folderPath: string,
    alias: string,
    targetPlatform?: PlatformInput
): Promise<{ ok: boolean; config?: LibraryConfig; error?: string }> {
    const canonicalFolderPath = typeof folderPath === 'string'
        ? normalizePathForPlatform(folderPath, targetPlatform)
        : '';

    const isUnsafeKey = (k: string) => {
        const trimmed = k.trim().toLowerCase();
        return trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype';
    };

    if (
        typeof folderPath !== 'string' ||
        !folderPath.trim() ||
        /\0|\r|\n/.test(folderPath) ||
        isUnsafeKey(folderPath) ||
        !canonicalFolderPath ||
        isUnsafeKey(canonicalFolderPath)
    ) {
        console.warn('[SECURITY][SET_FOLDER_ALIAS] Blocked invalid folder path containing illegal characters or unsafe key:', { folderPath });
        return { ok: false, error: 'invalid-folder-path' };
    }

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][SET_FOLDER_ALIAS] Operation aborted: database is in DEGRADED state', { folderPath, alias });
        return { ok: false, error: 'degraded-database' };
    }

    const { loadDB, saveDB, persistDbDirectly } = context;
    const db = await loadDB();

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][SET_FOLDER_ALIAS] Operation aborted: database is in DEGRADED state', { folderPath, alias });
        return { ok: false, error: 'degraded-database' };
    }

    const config = normalizeLibraryConfigShape(db.config, targetPlatform);
    config.folderAliases = config.folderAliases || {};

    const preExistingCanonicalKeys = new Set(
        Object.keys(config.folderAliases).map((k) => normalizePathForPlatform(k, targetPlatform))
    );
    const isPreExisting = preExistingCanonicalKeys.has(canonicalFolderPath);

    if (!isPreExisting) {
        const isContained = (config.libraryPaths || []).some((root: string) =>
            isSubsumedBy(canonicalFolderPath, root, targetPlatform)
        );
        if (!isContained) {
            console.warn('[SECURITY][SET_FOLDER_ALIAS] Blocked unauthorized folder path outside library roots:', { folderPath });
            return { ok: false, error: 'outside-library' };
        }
    }

    const rawAlias = typeof alias === 'string' ? alias : '';
    const cleanAlias = rawAlias
        .replace(/[\r\n\t\x00-\x1f]/g, '')
        .trim()
        .slice(0, 255)
        .trim();

    const previousAliases = { ...(config.folderAliases || {}) };

    if (!cleanAlias) {
        if (Object.prototype.hasOwnProperty.call(config.folderAliases, canonicalFolderPath)) {
            delete config.folderAliases[canonicalFolderPath];
        }
        for (const k of Object.keys(config.folderAliases)) {
            if (normalizePathForPlatform(k, targetPlatform) === canonicalFolderPath) {
                delete config.folderAliases[k];
            }
        }
    } else {
        for (const k of Object.keys(config.folderAliases)) {
            if (k !== canonicalFolderPath && normalizePathForPlatform(k, targetPlatform) === canonicalFolderPath) {
                delete config.folderAliases[k];
            }
        }
        config.folderAliases[canonicalFolderPath] = cleanAlias;
    }

    db.config = config;

    try {
        const persistFn = persistDbDirectly || saveDB;
        await persistFn(db);
        return { ok: true, config };
    } catch (err: any) {
        config.folderAliases = previousAliases;
        db.config = config;
        console.error('[LIBRARY_STATE][SET_FOLDER_ALIAS] Failed to persist folder alias:', {
            folderPath,
            alias,
            error: err
        });
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export interface AddManualGameOptions {
    enclosingFolderPath?: string;
    targetPlatform?: PlatformInput;
}

export async function addManualGameCore(
    context: any,
    targetPath: string,
    options?: AddManualGameOptions
): Promise<{ ok: boolean; game?: LogicalGame; error?: string }> {
    if (typeof targetPath !== 'string' || !targetPath.trim() || /\0|\r|\n/.test(targetPath)) {
        console.warn('[SECURITY][MANUAL_ADD] Invalid target path: expected non-empty string without illegal characters', { targetPath });
        return { ok: false, error: 'target-not-found' };
    }

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][MANUAL_ADD] Operation aborted: database is in DEGRADED state', { targetPath });
        return { ok: false, error: 'degraded-database' };
    }

    const opts: AddManualGameOptions = options ?? {};
    const platform = normalizePlatformInput(opts.targetPlatform ?? (context.targetPlatform || process.platform));

    const db = await context.loadDB();
    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][MANUAL_ADD] Operation aborted: database is in DEGRADED state', { targetPath });
        return { ok: false, error: 'degraded-database' };
    }

    const config = normalizeLibraryConfigShape(db.config, platform);
    const candidateRoots = subsumeLibraryPaths(config.libraryPaths, platform);

    const cleanTarget = targetPath.trim().replace(/[\\/]+$/, '');
    const casedTarget = cleanTarget.replace(/\\/g, '/');
    const normalizedTarget = normalizePathForPlatform(cleanTarget, platform);

    const isContainedInRoots = candidateRoots.length > 0 && candidateRoots.some((rootPath: string) => isSubsumedBy(cleanTarget, rootPath, platform));
    if (!isContainedInRoots) {
        console.warn('[SECURITY][MANUAL_ADD] Blocked executable path outside library roots:', { targetPath });
        return { ok: false, error: 'outside-library' };
    }

    if (opts.enclosingFolderPath !== undefined) {
        const enc = opts.enclosingFolderPath;
        const isEnclosingSafe = typeof enc === 'string' &&
            enc.trim().length > 0 &&
            !/\0|\r|\n/.test(enc) &&
            !['__proto__', 'constructor', 'prototype'].includes(enc.trim());

        if (!isEnclosingSafe || !isSubsumedBy(normalizedTarget, normalizePathForPlatform(enc, platform), platform)) {
            console.warn('[SECURITY][MANUAL_ADD] Blocked invalid enclosing folder path containing illegal characters, unsafe key, or outside enclosing folder:', {
                targetPath,
                enclosingFolderPath: opts.enclosingFolderPath
            });
            return { ok: false, error: 'outside-enclosing-folder' };
        }
    }

    const isOuterAppBundle = cleanTarget.toLowerCase().endsWith('.app');
    const bundleRoot = resolveBundleRoot(cleanTarget);
    const isMacBundle = isOuterAppBundle || Boolean(bundleRoot);

    let stats: any = null;
    try {
        stats = await (context.fs?.stat
            ? context.fs.stat(targetPath).catch(() => (targetPath !== cleanTarget && context.fs?.stat ? context.fs.stat(cleanTarget) : null))
            : Promise.resolve(context.fsSync?.statSync ? (context.fsSync.statSync(targetPath, { throwIfNoEntry: false }) ?? context.fsSync.statSync(cleanTarget, { throwIfNoEntry: false })) : null));
    } catch {
        try {
            if (context.fsSync?.statSync && targetPath !== cleanTarget) {
                stats = context.fsSync.statSync(cleanTarget);
            }
        } catch {}
    }

    if (!stats || (isOuterAppBundle ? stats.isDirectory?.() !== true : stats.isFile?.() !== true)) {
        console.warn('[SECURITY][MANUAL_ADD] Target path not found on disk:', { targetPath });
        return { ok: false, error: 'target-not-found' };
    }

    const adaptedFs = adaptFileSystem(context.fs);
    let folderPath: string;
    if (isMacBundle) {
        const resolvedBundleRoot = resolveBundleRoot(cleanTarget) || (isOuterAppBundle ? cleanTarget : undefined);
        folderPath = (resolvedBundleRoot || cleanTarget).replace(/\\/g, '/').replace(/\/+$/, '');
    } else {
        let currentDir = casedTarget.includes('/') ? casedTarget.slice(0, casedTarget.lastIndexOf('/')) || '/' : casedTarget;
        while (currentDir && currentDir !== '/' && !/^[A-Za-z]:\/?$/.test(currentDir)) {
            const leafDir = currentDir.includes('/') ? currentDir.slice(currentDir.lastIndexOf('/') + 1) : currentDir;
            if (WRAPPER_DIRECTORY_NAMES.has(leafDir.toLowerCase())) {
                let parentDir = currentDir.includes('/') ? currentDir.slice(0, currentDir.lastIndexOf('/')) || '/' : '/';
                if (/^[A-Za-z]:$/.test(parentDir)) {
                    parentDir = `${parentDir}/`;
                }
                // Unwrapping MUST NOT ascend into parentDir if parentDir is already a candidate library root
                if (candidateRoots.some((root: string) => normalizePathForPlatform(parentDir, platform) === normalizePathForPlatform(root, platform))) {
                    break;
                }
                if (!candidateRoots.some((root: string) => isSubsumedBy(parentDir, root, platform))) {
                    break;
                }
                currentDir = parentDir;
            } else {
                break;
            }
        }
        folderPath = currentDir;
    }

    let exePath = '';
    if (isOuterAppBundle) {
        let bundleExecutable: string | null | undefined;
        try {
            bundleExecutable = (await AppBundleInspector.fromPath(folderPath, adaptedFs))?.executablePath;
        } catch (err) {
            console.warn('[SECURITY][MANUAL_ADD] AppBundleInspector failed for macOS app bundle, falling back to Contents/MacOS resolution:', { folderPath, error: err });
        }
        let validBundleExe = false;
        if (bundleExecutable) {
            const casedBundleExe = bundleExecutable.replace(/\\/g, '/');
            const normalizedBundleExe = normalizePathForPlatform(bundleExecutable, platform);
            if (isSubsumedBy(normalizedBundleExe, folderPath, platform)) {
                let statErr: any = null;
                const isRegularFile = await (context.fs?.stat
                    ? context.fs.stat(casedBundleExe).then((stat: any) => Boolean(stat?.isFile?.()), (err: any) => { statErr = err; return false; })
                    : Promise.resolve((() => {
                        try {
                            return Boolean(context.fsSync?.statSync?.(casedBundleExe)?.isFile?.());
                        } catch (err) {
                            statErr = err;
                            return false;
                        }
                    })()));
                if (isRegularFile) {
                    exePath = casedBundleExe;
                    validBundleExe = true;
                } else {
                    console.warn('[SECURITY][MANUAL_ADD] Resolved macOS app bundle executable is missing or not a regular file:', { folderPath, bundleExecutable: casedBundleExe, error: statErr });
                }
            } else {
                console.warn('[SECURITY][MANUAL_ADD] Blocked invalid or escaping macOS app bundle executable:', { folderPath, bundleExecutable: casedBundleExe });
            }
        }
        if (!validBundleExe) {
            const bundleName = (folderPath.replace(/\/+$/, '').split('/').pop()?.replace(/\.app$/i, '') || '').trim();
            if (!bundleName) {
                console.warn('[SECURITY][MANUAL_ADD] Empty bundle name in macOS app bundle fallback executable resolution:', { folderPath });
                return { ok: false, error: 'unresolvable-executable' };
            }
            const casedFallbackExe = `${folderPath}/Contents/MacOS/${bundleName}`;
            const fallbackExe = normalizePathForPlatform(casedFallbackExe, platform);
            if (!isSubsumedBy(fallbackExe, normalizePathForPlatform(`${folderPath}/Contents/MacOS`, platform), platform)) {
                console.warn('[SECURITY][MANUAL_ADD] Blocked traversal in macOS app bundle fallback executable:', { folderPath, fallbackExe: casedFallbackExe });
                return { ok: false, error: 'unresolvable-executable' };
            }
            let fallbackErr: any = null;
            const isRegularFile = await (context.fs?.stat
                ? context.fs.stat(casedFallbackExe).then((stat: any) => Boolean(stat?.isFile?.()), (err: any) => { fallbackErr = err; return false; })
                : Promise.resolve((() => {
                    try {
                        return Boolean(context.fsSync?.statSync?.(casedFallbackExe)?.isFile?.());
                    } catch (err) {
                        fallbackErr = err;
                        return false;
                    }
                })()));
            if (!isRegularFile) {
                console.warn('[SECURITY][MANUAL_ADD] Failed to resolve regular executable binary for macOS app bundle on disk:', { folderPath, fallbackExe: casedFallbackExe, error: fallbackErr });
                return { ok: false, error: 'unresolvable-executable' };
            }
            exePath = casedFallbackExe;
        }
    } else {
        exePath = casedTarget;
        if (isMacBundle) {
            if (!isSubsumedBy(normalizePathForPlatform(exePath, platform), normalizePathForPlatform(folderPath, platform), platform)) {
                console.warn('[SECURITY][MANUAL_ADD] Blocked inner macOS executable escaping resolved bundle root:', { folderPath, exePath });
                return { ok: false, error: 'outside-library' };
            }
        }
    }

    const owningLibPath = candidateRoots.find((root: string) => isSubsumedBy(folderPath, root, platform));
    if (!owningLibPath) {
        console.warn('[SECURITY][MANUAL_ADD] Folder path falls outside candidate library roots:', { folderPath, candidateRoots });
        return { ok: false, error: 'outside-library' };
    }
    if (normalizePathForPlatform(folderPath, platform) === normalizePathForPlatform(owningLibPath, platform)) {
        console.warn('[SECURITY][MANUAL_ADD] Blocked root-level executable without dedicated game folder:', { targetPath, folderPath, owningLibPath });
        return { ok: false, error: 'root-level-executable' };
    }

    const folderName = getFolderBaseName(folderPath);
    const gameKey = buildGameKey(owningLibPath, folderPath, platform);
    const isUnsafeGameKey = typeof gameKey !== 'string' ||
        !gameKey.trim() ||
        gameKey === '__proto__' ||
        gameKey === 'constructor' ||
        gameKey === 'prototype';

    if (isUnsafeGameKey) {
        console.warn('[SECURITY][MANUAL_ADD] Blocked unsafe game key:', { gameKey, folderPath });
        return { ok: false, error: 'invalid-game-key' };
    }

    let inspectedProfile: any = null;
    try {
        inspectedProfile = await YumeEngine.inspectExecutable(exePath, adaptedFs);
    } catch (err) {
        console.warn('[ADD_MANUAL_GAME] Executable inspection failed, falling back to default profile:', { targetPath, error: err });
        inspectedProfile = null;
    }

    const persistTask = async (): Promise<{ ok: boolean; game?: LogicalGame; error?: string }> => {
        if (context.isDegraded?.() === true) {
            console.warn('[LIBRARY_STATE][MANUAL_ADD] Operation aborted: database is in DEGRADED state', { targetPath });
            return { ok: false, error: 'degraded-database' };
        }

        const latestDb = await context.loadDB();
        if (context.isDegraded?.() === true) {
            console.warn('[LIBRARY_STATE][MANUAL_ADD] Operation aborted: database is in DEGRADED state', { targetPath });
            return { ok: false, error: 'degraded-database' };
        }

        const latestRoots = subsumeLibraryPaths(latestDb.config?.libraryPaths || [], platform);
        const latestOwningLibPath = latestRoots.find((root: string) => isSubsumedBy(folderPath, root, platform));
        if (!latestOwningLibPath) {
            console.warn('[SECURITY][MANUAL_ADD] Owning library path removed during binary inspection, aborting persistence:', { folderPath, latestRoots });
            return { ok: false, error: 'outside-library' };
        }
        if (normalizePathForPlatform(folderPath, platform) === normalizePathForPlatform(latestOwningLibPath, platform)) {
            console.warn('[SECURITY][MANUAL_ADD] Blocked root-level executable without dedicated game folder:', { targetPath, folderPath, latestOwningLibPath });
            return { ok: false, error: 'root-level-executable' };
        }

        const canonicalGameKey = buildGameKey(latestOwningLibPath, folderPath, platform);
        const isUnsafeCanonicalKey = typeof canonicalGameKey !== 'string' ||
            !canonicalGameKey.trim() ||
            canonicalGameKey === '__proto__' ||
            canonicalGameKey === 'constructor' ||
            canonicalGameKey === 'prototype';

        if (isUnsafeCanonicalKey) {
            console.warn('[SECURITY][MANUAL_ADD] Blocked unsafe game key:', { canonicalGameKey, folderPath });
            return { ok: false, error: 'invalid-game-key' };
        }

        const games = readStoredGames(latestDb);
        const existing = Object.prototype.hasOwnProperty.call(games, canonicalGameKey) ? games[canonicalGameKey] : undefined;
        const existingRecordSnapshot = existing ? { ...existing } : undefined;

        const targetPlatformCategory = isMacBundle
            ? 'macos'
            : (cleanTarget.toLowerCase().endsWith('.exe')
                ? 'windows'
                : (platform === 'darwin' ? 'macos' : (platform === 'win32' ? 'windows' : 'linux')));

        const normalizedExistingAddons = normalizeGameAddons(existing?.addons);
        const updatedRecord: Record<string, any> = {
            ...(existing || {}),
            folderPath,
            folderName: getFolderBaseName(folderPath),
            exePath,
            gameKey: canonicalGameKey,
            relativePath: canonicalGameKey,
            favorite: existing ? existing.favorite ?? false : false,
            playtime: existing ? existing.playtime ?? 0 : 0,
            lastPlayed: existing ? existing.lastPlayed ?? 0 : 0,
            runInBackground: existing ? existing.runInBackground ?? false : false,
            autoTranslate: existing ? existing.autoTranslate ?? false : false,
            dateAdded: existing ? existing.dateAdded || Date.now() : Date.now(),
            engine: inspectedProfile ? (YumeEngine.formatEngineName(inspectedProfile) ?? null) : (existing?.engine ?? null),
            saveFolderOverride: existing ? existing.saveFolderOverride : undefined,
            sizeBytes: typeof existing?.sizeBytes === 'number' ? existing.sizeBytes : undefined,
            sizeMtime: typeof existing?.sizeMtime === 'number' ? existing.sizeMtime : undefined,
            name: existing?.customName ? existing.name : (inspectedProfile?.title || getFolderBaseName(folderPath)),
            customName: existing ? !!existing.customName : false,
            manual: true,
            platform: targetPlatformCategory
        };
        if (normalizedExistingAddons) {
            updatedRecord.addons = normalizedExistingAddons;
        } else {
            delete updatedRecord.addons;
        }

        games[canonicalGameKey] = updatedRecord;
        latestDb.games = games;

        try {
            const persistFn = context.persistDbDirectly || context.saveDB;
            await persistFn(latestDb);
        } catch (err: any) {
            if (existingRecordSnapshot) {
                games[canonicalGameKey] = existingRecordSnapshot;
            } else {
                delete games[canonicalGameKey];
            }
            latestDb.games = games;
            console.error('[LIBRARY_STATE][MANUAL_ADD] Failed to persist manual game:', { targetPath, error: err });
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }

        const recordCopy = { ...updatedRecord };
        const targetGameId = buildLogicalGameId(recordCopy);

        let catState: any = { assignments: {} };
        if (context.categoryState?.isDegraded?.() === true) {
            console.warn('[LIBRARY_STATE][MANUAL_ADD] Category state is in DEGRADED state, defaulting to empty categories:', { gameKey: canonicalGameKey });
            catState = { assignments: {} };
        } else if (typeof context.categoryState?.loadCategoryState === 'function') {
            try {
                const loadedCat = await context.categoryState.loadCategoryState();
                if (loadedCat && typeof loadedCat === 'object' && !Array.isArray(loadedCat)) {
                    catState = loadedCat;
                }
            } catch (err) {
                console.warn('[LIBRARY_STATE][MANUAL_ADD] Failed to load category state, defaulting to empty categories:', { gameKey: canonicalGameKey, error: err });
                catState = { assignments: {} };
            }
        }

        const matchingRecords: any[] = [];
        for (const [storedGameKey, record] of Object.entries(latestDb.games || {})) {
            if (record && typeof record === 'object') {
                const normalized = normalizeGameRecord(storedGameKey, record);
                if (buildLogicalGameId(normalized) === targetGameId) {
                    matchingRecords.push(normalized);
                }
            }
        }

        if (!matchingRecords.some((r) => r.gameKey === canonicalGameKey)) {
            matchingRecords.push(normalizeGameRecord(canonicalGameKey, recordCopy));
        }

        const logicalGames = buildLogicalGames(matchingRecords, catState?.assignments || {});
        const matchingLogicalGame = logicalGames.find((g) => g.gameId === targetGameId) || logicalGames[0];

        return { ok: true, game: matchingLogicalGame };
    };

    if (typeof context.queue === 'function') {
        return await context.queue(persistTask);
    }
    return await persistTask();
}

export async function addManualGame(
    context: any,
    options?: { folderPath?: string; targetPlatform?: PlatformInput } | string
): Promise<{ ok: boolean; game?: LogicalGame; canceled?: boolean; error?: string }> {
    const normalizedOpts = typeof options === 'string' ? { folderPath: options.trim() } : (options ?? {});

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][ADD_MANUAL_GAME] Operation aborted: database is in DEGRADED state');
        return { ok: false, error: 'degraded-database' };
    }

    const db = await context.loadDB();

    if (context.isDegraded?.() === true) {
        console.warn('[LIBRARY_STATE][ADD_MANUAL_GAME] Operation aborted: database is in DEGRADED state');
        return { ok: false, error: 'degraded-database' };
    }

    const targetPlatform = normalizedOpts.targetPlatform || context.targetPlatform;
    const config = normalizeLibraryConfigShape(db?.config, targetPlatform);

    if (!config.libraryPaths || config.libraryPaths.length === 0) {
        console.warn('[LIBRARY_STATE][ADD_MANUAL_GAME] Aborted: no library paths configured in library.', { configuredRoots: config.libraryPaths });
        return { ok: false, error: 'outside-library' };
    }

    const { dialog } = context;
    if (!dialog?.showOpenDialog) {
        console.warn('[LIBRARY_STATE][ADD_MANUAL_GAME] Native directory open dialog is unavailable in current runtime context.', { targetPlatform });
        return { ok: false, error: 'dialog-unavailable' };
    }

    const rawFolderPath = normalizedOpts.folderPath;
    const explicitFolderPath = typeof rawFolderPath === 'string' &&
        rawFolderPath.trim().length > 0 &&
        !/\0|\r|\n/.test(rawFolderPath) &&
        !['__proto__', 'constructor', 'prototype'].includes(rawFolderPath.trim())
            ? rawFolderPath.trim()
            : undefined;

    const validatedEnclosing = (explicitFolderPath && config.libraryPaths.some((r: string) => isSubsumedBy(explicitFolderPath, r, targetPlatform)))
        ? explicitFolderPath
        : undefined;

    const fallbackDefault = (await resolveLibraryFolderToOpen(context)) || config.libraryPaths[0];
    const defaultPath = validatedEnclosing || fallbackDefault;

    const normPlatform = normalizePlatformInput(targetPlatform);
    let filters: { name: string; extensions: string[] }[];
    if (normPlatform === 'win32') {
        filters = [
            { name: 'Executables', extensions: ['exe'] },
            { name: 'All Files', extensions: ['*'] }
        ];
    } else if (normPlatform === 'darwin') {
        filters = [
            { name: 'Applications', extensions: ['app'] },
            { name: 'All Files', extensions: ['*'] }
        ];
    } else {
        filters = [
            { name: 'All Files', extensions: ['*'] }
        ];
    }

    let result: any;
    try {
        result = await dialog.showOpenDialog({ defaultPath, filters, properties: ['openFile'] });
    } catch (err) {
        console.error('[ADD_MANUAL_GAME] Open dialog failed:', { error: err, defaultPath });
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (result.canceled === true || !result.filePaths || result.filePaths.length === 0 || !result.filePaths[0]) {
        return { ok: false, canceled: true };
    }

    const selectedPath = result.filePaths[0];
    return await addManualGameCore(context, selectedPath, { enclosingFolderPath: validatedEnclosing, targetPlatform });
}

