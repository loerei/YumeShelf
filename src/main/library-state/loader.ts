import {
    normalizeLibraryConfigShape,
    normalizePathForComparison,
    getLeafFolderName,
    collectGameCandidatesDetailed,
    dedupeCandidates,
    isPlainObject,
    isSafeRecordKey,
    adaptFileSystem,
    LibraryConfig
} from './scanner';
import {
    type PlatformInput,
    resolvePlatform,
    normalizePathForPlatform,
    subsumeLibraryPaths,
    isSubsumedBy,
    buildGameKey
} from '../../shared/path-subsumption';
import {
    sanitizeUserPaths,
    extractSanitizedCauseChain
} from '../../shared/path-sanitizer';
import { resolveGameTitle } from './title-resolver';
import { YumeEngine } from '@yumeshelf/engine';
import type { ArchivedGameReason, ArchivedGameRecord } from './migrations';

import {
    mapStoredGamesByFolderPath,
    buildMoveMigrationMap,
    buildArchiveRestoreMap,
    normalizeGameRecord,
    normalizeGameAddons,
    buildLogicalGames
} from './continuity';

function isRegularFileSafe(fsSync: any, targetPath: string): boolean {
    if (!fsSync?.statSync || typeof targetPath !== 'string' || !targetPath.trim()) return false;
    try {
        const stat = fsSync.statSync(targetPath, { throwIfNoEntry: false });
        if (!stat) return false;
        return typeof stat.isFile === 'function' ? stat.isFile() : Boolean(stat.isFile);
    } catch {
        return false;
    }
}

export async function loadGamesForConfig(
    context: any,
    config: LibraryConfig,
    targetPlatform?: PlatformInput
): Promise<any[]> {
    const { categoryState, fs, fsSync, loadDB, saveDB } = context;
    const resolvedPlatform = resolvePlatform(targetPlatform || context.targetPlatform);
    const normalizedConfig = normalizeLibraryConfigShape(config, resolvedPlatform);
    if (normalizedConfig.libraryPaths.length === 0) return [];

    const activePaths = normalizedConfig.libraryPaths.filter((p: string) => p && fsSync?.existsSync?.(p));

    const db = await loadDB();
    if (context.isDegraded?.() === true) {
        console.warn('[LOADER] Library database is in DEGRADED state, skipping scan and persistence:', { isDegraded: true });
        const storedGamesDegraded = db.games && typeof db.games === 'object' && !Array.isArray(db.games) ? db.games : {};
        const normalizedGamesDegraded = Object.entries(storedGamesDegraded).map(([storedGameKey, record]) =>
            normalizeGameRecord(storedGameKey, record)
        );
        let categorySnapshot = { assignments: {} };
        if (categoryState?.isDegraded?.() === true) {
            console.warn('[LOADER][CATEGORY_DEGRADED] Category state is in degraded mode, skipping category metadata overlay in loader:', { isDegraded: true });
        } else if (categoryState && typeof categoryState.loadCategoryState === 'function') {
            try {
                categorySnapshot = (await categoryState.loadCategoryState()) || { assignments: {} };
            } catch (err) {
                console.warn('[LOADER][CATEGORY_LOAD_FAIL] Failed to load category state during library scan:', {
                    errorChain: extractSanitizedCauseChain(err)
                });
            }
        }
        return buildLogicalGames(normalizedGamesDegraded, categorySnapshot.assignments || {});
    }

    const storedGames = db.games && typeof db.games === 'object' && !Array.isArray(db.games) ? db.games : {};
    const archivedGames = isPlainObject(db.archivedGames) ? db.archivedGames : {};

    if (activePaths.length === 0 && Object.keys(storedGames).length === 0 && Object.keys(archivedGames).length === 0) {
        return [];
    }

    let candidates: any[] = [];
    const erroredRoots: string[] = [];
    const unreadableDirs: string[] = [];
    const moveMigrationMap = new Map<string, any>();
    const canonicalActiveRoots = subsumeLibraryPaths(activePaths, resolvedPlatform);

    if (activePaths.length > 0) {
        // Collect candidates from all active library paths and merge
        const scanResults = await Promise.all(
            activePaths.map(async (libPath: string) => {
                const scanResult = await collectGameCandidatesDetailed(fs, libPath, libPath, 0, normalizedConfig.maxDepth, resolvedPlatform);
                if (scanResult.hadRootError) {
                    erroredRoots.push(libPath);
                }
                if (scanResult.unreadableDirs.length > 0) {
                    unreadableDirs.push(...scanResult.unreadableDirs);
                }
                if (scanResult.hadRootError || scanResult.unreadableDirs.length > 0) {
                    console.warn('[LOADER][SCAN_IO_ERROR] Directory scan encountered unreadable paths; retaining existing records under affected directories:', {
                        libraryPath: sanitizeUserPaths(libPath),
                        hadRootError: scanResult.hadRootError,
                        unreadableDirs: scanResult.unreadableDirs.map(sanitizeUserPaths)
                    });
                }
                return scanResult;
            })
        );
        candidates = dedupeCandidates(scanResults.flatMap((r) => r.candidates), resolvedPlatform);

        // Build move migration map from all library paths
        const moveMigrationMaps = activePaths.map((libraryPath: string) =>
            buildMoveMigrationMap({ candidates, libraryPath, storedGames, targetPlatform: resolvedPlatform })
        );
        for (const m of moveMigrationMaps) {
            for (const [k, v] of m.entries()) moveMigrationMap.set(k, v);
        }
    }

    const storedGamesByFolderPath = mapStoredGamesByFolderPath(storedGames, resolvedPlatform);

    const unmatchedCandidates = candidates.filter((candidate) => {
        const owningLibPath = canonicalActiveRoots.find((root: string) =>
            isSubsumedBy(candidate.folderPath, root, resolvedPlatform)
        ) || canonicalActiveRoots[0] || activePaths[0];
        const gameKey = buildGameKey(owningLibPath, candidate.folderPath, resolvedPlatform);
        const folderPathKey = normalizePathForComparison(candidate.folderPath, resolvedPlatform);
        return !(
            (isSafeRecordKey(gameKey) && Object.prototype.hasOwnProperty.call(storedGames, gameKey))
            || storedGamesByFolderPath.has(folderPathKey)
            || moveMigrationMap.has(folderPathKey)
        );
    });
    const archiveRestoreMap = buildArchiveRestoreMap({
        candidates: unmatchedCandidates,
        archivedGames,
        targetPlatform: resolvedPlatform
    });
    const statFailedFolderPaths = new Set<string>();

    // Check if title display configuration has changed since last resolution
    const lastTitleConfig = isPlainObject(db.titleResolutionConfig) ? db.titleResolutionConfig : {};
    const titleConfigUnchanged = (
        lastTitleConfig.titleDisplayMode === normalizedConfig.titleDisplayMode &&
        lastTitleConfig.displayProductCodes === normalizedConfig.displayProductCodes &&
        (lastTitleConfig.preferredLocale || '') === (normalizedConfig.preferredLocale || '')
    );

    const candidateResults = await Promise.all(
        candidates.map(async (candidate) => {
            // Determine which libraryPath this candidate belongs to
            const owningLibPath = canonicalActiveRoots.find((root: string) =>
                isSubsumedBy(candidate.folderPath, root, resolvedPlatform)
            ) || canonicalActiveRoots[0] || activePaths[0];

            const gameKey = buildGameKey(owningLibPath, candidate.folderPath, resolvedPlatform);
            if (!isSafeRecordKey(gameKey)) {
                console.warn('[LOADER][UNSAFE_SCANNED_KEY] Skipping scanned candidate with unsafe canonical game key:', {
                    gameKey,
                    folderPath: sanitizeUserPaths(candidate.folderPath)
                });
                return null;
            }

            const folderPathKey = normalizePathForComparison(candidate.folderPath, resolvedPlatform);
            let existingRecord: any = null;
            let sourceGameKey: string | undefined;
            let restoredFromArchiveKey: string | undefined;

            if (Object.prototype.hasOwnProperty.call(storedGames, gameKey)) {
                existingRecord = storedGames[gameKey];
                sourceGameKey = gameKey;
            } else if (storedGamesByFolderPath.has(folderPathKey)) {
                const matched = storedGamesByFolderPath.get(folderPathKey);
                existingRecord = matched;
                if (isSafeRecordKey(matched?.gameKey)) {
                    sourceGameKey = matched.gameKey;
                }
            } else if (moveMigrationMap.has(folderPathKey)) {
                const matched = moveMigrationMap.get(folderPathKey);
                existingRecord = matched;
                if (isSafeRecordKey(matched?.gameKey)) {
                    sourceGameKey = matched.gameKey;
                }
            } else if (Object.prototype.hasOwnProperty.call(archivedGames, gameKey) && isPlainObject(archivedGames[gameKey])) {
                existingRecord = archivedGames[gameKey];
                restoredFromArchiveKey = gameKey;
            } else if (archiveRestoreMap.has(folderPathKey)) {
                const matched = archiveRestoreMap.get(folderPathKey)!;
                existingRecord = matched.record;
                restoredFromArchiveKey = matched.archiveKey;
            }

            const folderName = getLeafFolderName(candidate.folderPath);

            let stats: any;
            try {
                stats = await fs.stat(candidate.folderPath);
            } catch (err) {
                statFailedFolderPaths.add(normalizePathForPlatform(candidate.folderPath, resolvedPlatform));
                console.warn('[LOADER][STAT_FAIL] Failed to stat candidate folder:', {
                    folderPath: sanitizeUserPaths(candidate.folderPath),
                    errorChain: extractSanitizedCauseChain(err)
                });
                return null;
            }

            let resolvedTitle: string;
            const hasValidCachedName = typeof existingRecord?.name === 'string' && existingRecord.name.trim().length > 0;
            const hasMatchingExe = existingRecord?.exePath && (
                normalizePathForComparison(existingRecord.exePath, resolvedPlatform) === normalizePathForComparison(candidate.exePath, resolvedPlatform)
            );

            if (existingRecord?.customName && hasValidCachedName) {
                resolvedTitle = existingRecord.name;
            } else if (titleConfigUnchanged && hasValidCachedName && hasMatchingExe) {
                resolvedTitle = existingRecord.name;
            } else {
                try {
                    resolvedTitle = await resolveGameTitle({
                        folderPath: candidate.folderPath,
                        exePath: candidate.exePath,
                        preferredLocale: normalizedConfig.preferredLocale,
                        titleDisplayMode: normalizedConfig.titleDisplayMode,
                        displayProductCodes: normalizedConfig.displayProductCodes,
                        fs,
                        fsSync
                    });
                } catch (err) {
                    console.warn('[LOADER][TITLE_RESOLVE] Failed to resolve title for game:', {
                        exePath: sanitizeUserPaths(candidate.exePath),
                        folderPath: sanitizeUserPaths(candidate.folderPath),
                        errorChain: extractSanitizedCauseChain(err)
                    });
                    resolvedTitle = folderName;
                }
            }

            const hasCachedEngine = hasMatchingExe && (
                typeof existingRecord?.engine === 'string' || existingRecord?.engine === null
            );
            let engine: string | null;
            if (hasCachedEngine) {
                engine = existingRecord.engine;
            } else {
                try {
                    const profile = await YumeEngine.inspectExecutable(candidate.exePath, adaptFileSystem(fs));
                    engine = YumeEngine.formatEngineName(profile) ?? null;
                } catch (err) {
                    console.warn('[LOADER][ENGINE_INSPECT] Failed to inspect executable for engine profile:', {
                        exePath: sanitizeUserPaths(candidate.exePath),
                        errorChain: extractSanitizedCauseChain(err)
                    });
                    engine = null;
                }
            }

            const currentMtimeMs = typeof stats?.mtimeMs === 'number' ? stats.mtimeMs : (stats?.mtime ? new Date(stats.mtime).getTime() : 0);
            const hasCachedSize = (
                currentMtimeMs > 0 &&
                existingRecord?.sizeMtime === currentMtimeMs &&
                typeof existingRecord?.sizeBytes === 'number'
            );
            let sizeBytes: number;
            let sizeMtime: number;
            if (hasCachedSize) {
                sizeBytes = existingRecord.sizeBytes;
                sizeMtime = existingRecord.sizeMtime;
            } else {
                try {
                    const sizeResult = await YumeEngine.calculateDirectorySize(candidate.folderPath, adaptFileSystem(fs));
                    sizeBytes = sizeResult.sizeBytes;
                    sizeMtime = currentMtimeMs || sizeResult.mtimeMs;
                } catch (err) {
                    console.warn('[LOADER][DIR_SIZE] Failed to calculate directory size:', {
                        folderPath: sanitizeUserPaths(candidate.folderPath),
                        errorChain: extractSanitizedCauseChain(err)
                    });
                    sizeBytes = existingRecord?.sizeBytes || 0;
                    sizeMtime = currentMtimeMs;
                }
            }

            const initialAddons = normalizeGameAddons(existingRecord?.addons);
            const record: Record<string, any> = {
                dateAdded: existingRecord?.dateAdded || stats?.birthtimeMs || Date.now(),
                engine,
                exePath: candidate.exePath,
                platform: candidate.platform || (candidate.exePath.toLowerCase().endsWith('.exe') ? 'windows' : 'linux'),
                favorite: existingRecord?.favorite || false,
                folderName,
                folderPath: candidate.folderPath,
                lastPlayed: existingRecord?.lastPlayed || 0,
                name: existingRecord?.customName && existingRecord.name ? existingRecord.name : resolvedTitle,
                customName: Boolean(existingRecord?.customName),
                relativePath: gameKey,
                playtime: existingRecord?.playtime || 0,
                runInBackground: existingRecord?.runInBackground || false,
                autoTranslate: existingRecord?.autoTranslate || false,
                saveFolderOverride: existingRecord?.saveFolderOverride || undefined,
                ...(typeof existingRecord?.es3Password === 'string' && existingRecord.es3Password.trim()
                    ? { es3Password: existingRecord.es3Password.trim() }
                    : {}),
                ...(existingRecord?.runnerConfig !== undefined ? { runnerConfig: existingRecord.runnerConfig } : {}),
                ...(initialAddons ? { addons: initialAddons } : {}),
                sizeBytes,
                sizeMtime
            };

            return { gameKey, record, sourceGameKey, restoredFromArchiveKey };
        })
    );

    const scannedGames: Record<string, any> = {};
    const scannedMetaByKey = new Map<string, { sourceGameKey?: string; restoredFromArchiveKey?: string }>();
    for (const item of candidateResults) {
        if (item) {
            scannedGames[item.gameKey] = item.record;
            scannedMetaByKey.set(item.gameKey, {
                sourceGameKey: item.sourceGameKey,
                restoredFromArchiveKey: item.restoredFromArchiveKey
            });
        }
    }

    const persistPhase = async () => {
        const latestDb = await loadDB();
        const latestStoredGames = latestDb.games && typeof latestDb.games === 'object' && !Array.isArray(latestDb.games)
            ? latestDb.games
            : {};
        const latestArchivedGames = isPlainObject(latestDb.archivedGames) ? latestDb.archivedGames : {};
        const nextGames: Record<string, any> = {};
        const nextArchivedGames: Record<string, ArchivedGameRecord> = {};
        for (const [archiveKey, archiveRecord] of Object.entries(latestArchivedGames)) {
            if (!isSafeRecordKey(archiveKey) || !isPlainObject(archiveRecord)) continue;
            nextArchivedGames[archiveKey] = archiveRecord as ArchivedGameRecord;
        }

        const consumedSourceKeys = new Set<string>();
        const restoredArchiveKeys = new Set<string>();

        const authoritativeRoots = (latestDb.config?.libraryPaths && latestDb.config.libraryPaths.length > 0)
            ? latestDb.config.libraryPaths
            : normalizedConfig.libraryPaths;

        if (!latestDb.config) {
            latestDb.config = { ...normalizedConfig };
        }
        if (!latestDb.config.libraryPaths || latestDb.config.libraryPaths.length === 0) {
            latestDb.config.libraryPaths = authoritativeRoots;
            latestDb.config.libraryPath = authoritativeRoots[0] || '';
        }

        const authoritativeCanonicalRoots = subsumeLibraryPaths(authoritativeRoots, resolvedPlatform);

        // Stage 1: Scanned Games Overlay
        for (const [scannedKey, scannedRecord] of Object.entries(scannedGames)) {
            const authoritativeOwningLibPath = authoritativeCanonicalRoots.find((root: string) =>
                isSubsumedBy(scannedRecord.folderPath, root, resolvedPlatform)
            );
            if (!authoritativeOwningLibPath) {
                continue;
            }

            const gameKey = buildGameKey(authoritativeOwningLibPath, scannedRecord.folderPath, resolvedPlatform);
            if (!isSafeRecordKey(gameKey)) {
                console.warn('[LOADER][UNSAFE_SCANNED_KEY] Skipping scanned candidate with unsafe canonical game key:', {
                    gameKey,
                    folderPath: sanitizeUserPaths(scannedRecord.folderPath)
                });
                continue;
            }

            const meta = scannedMetaByKey.get(scannedKey);
            const sourceGameKey = meta?.sourceGameKey;
            const restoredFromArchiveKey = meta?.restoredFromArchiveKey;

            consumedSourceKeys.add(gameKey);
            if (sourceGameKey) {
                consumedSourceKeys.add(sourceGameKey);
            }
            if (restoredFromArchiveKey) {
                restoredArchiveKeys.add(restoredFromArchiveKey);
            }

            scannedRecord.gameKey = gameKey;
            scannedRecord.relativePath = gameKey;

            const latest = (Object.prototype.hasOwnProperty.call(latestStoredGames, gameKey) ? latestStoredGames[gameKey] : undefined)
                ?? (sourceGameKey && Object.prototype.hasOwnProperty.call(latestStoredGames, sourceGameKey) ? latestStoredGames[sourceGameKey] : undefined)
                ?? (restoredFromArchiveKey && Object.prototype.hasOwnProperty.call(latestArchivedGames, restoredFromArchiveKey) ? latestArchivedGames[restoredFromArchiveKey] : undefined);

            if (latest?.manual === true) {
                const isValidExeString = typeof latest.exePath === 'string' && latest.exePath.trim().length > 0;
                const normExe = isValidExeString ? normalizePathForPlatform(latest.exePath, resolvedPlatform) : '';
                const normFolder = normalizePathForPlatform(scannedRecord.folderPath, resolvedPlatform);
                const isNotFolder = isValidExeString && normExe !== normFolder;
                const isContained = isValidExeString && isSubsumedBy(latest.exePath, scannedRecord.folderPath, resolvedPlatform);
                const isFile = isValidExeString && isRegularFileSafe(context.fsSync, latest.exePath);

                if (isValidExeString && isNotFolder && isContained && isFile) {
                    scannedRecord.manual = true;
                    scannedRecord.exePath = latest.exePath;
                    scannedRecord.engine = latest.engine;
                    scannedRecord.platform = latest.platform;
                } else {
                    scannedRecord.manual = false;
                    console.warn('[LOADER][MANUAL_EXE_FALLBACK] Stored manual executable invalid, escaping, directory, or missing from disk, falling back to scanned candidate:', {
                        gameKey,
                        missingExe: sanitizeUserPaths(latest?.exePath),
                        fallbackExe: sanitizeUserPaths(scannedRecord.exePath),
                        folderPath: sanitizeUserPaths(scannedRecord.folderPath)
                    });
                }
            }

            if (latest) {
                if (latest.customName && latest.name) {
                    scannedRecord.name = latest.name;
                    scannedRecord.customName = true;
                }
                if (typeof latest.favorite === 'boolean') scannedRecord.favorite = latest.favorite;
                if (typeof latest.playtime === 'number') scannedRecord.playtime = latest.playtime;
                if (typeof latest.lastPlayed === 'number') scannedRecord.lastPlayed = latest.lastPlayed;
                if (typeof latest.runInBackground === 'boolean') scannedRecord.runInBackground = latest.runInBackground;
                if (typeof latest.autoTranslate === 'boolean') scannedRecord.autoTranslate = latest.autoTranslate;
                if (latest.dateAdded !== undefined) scannedRecord.dateAdded = latest.dateAdded;
                if (latest.saveFolderOverride !== undefined) scannedRecord.saveFolderOverride = latest.saveFolderOverride;
                if (latest.runnerConfig !== undefined) scannedRecord.runnerConfig = latest.runnerConfig;
                if (typeof latest.es3Password === 'string' && latest.es3Password.trim()) {
                    scannedRecord.es3Password = latest.es3Password.trim();
                } else {
                    delete scannedRecord.es3Password;
                }
                const latestAddons = normalizeGameAddons(latest.addons);
                if (latestAddons) {
                    scannedRecord.addons = latestAddons;
                } else {
                    delete scannedRecord.addons;
                }
            }

            delete scannedRecord.archivedAt;
            delete scannedRecord.archiveReason;
            delete scannedRecord.archivedFromKey;
            nextGames[gameKey] = scannedRecord;
        }

        // Stage 2: Inactive Library Paths Sweep
        const inactivePaths = authoritativeRoots.filter((p: string) =>
            !activePaths.some((ap: string) => normalizePathForPlatform(ap, resolvedPlatform) === normalizePathForPlatform(p, resolvedPlatform))
        );

        if (inactivePaths.length > 0) {
            for (const [storedGameKey, record] of Object.entries(latestStoredGames)) {
                if (
                    !isSafeRecordKey(storedGameKey) ||
                    !storedGameKey.trim() ||
                    typeof (record as any)?.folderPath !== 'string' ||
                    !(record as any).folderPath.trim()
                ) {
                    console.warn('[LOADER][UNSAFE_INACTIVE_KEY] Skipping stored record with unsafe key or malformed folderPath under inactive path:', {
                        storedGameKey,
                        folderPath: sanitizeUserPaths((record as any)?.folderPath)
                    });
                    continue;
                }

                const matchesInactive = inactivePaths.some((ip: string) =>
                    isSubsumedBy((record as any).folderPath, ip, resolvedPlatform)
                );
                if (matchesInactive && !Object.prototype.hasOwnProperty.call(nextGames, storedGameKey)) {
                    nextGames[storedGameKey] = record;
                    consumedSourceKeys.add(storedGameKey);
                }
            }
        }

        // Stage 3: Folder Pre-Indexing for Deduplication
        const existingFolderPaths = new Set(
            Object.values(nextGames).map((g: any) => normalizePathForPlatform(g.folderPath, resolvedPlatform))
        );

        // Stage 4: Active Paths Manual Game Retention Sweep
        const canonicalConfigRoots = authoritativeCanonicalRoots;
        for (const [storedKey, record] of Object.entries(latestStoredGames)) {
            if (!isSafeRecordKey(storedKey)) continue;
            if ((record as any)?.manual !== true) continue;

            // 1. Coordinate validation (FIRST)
            const isExeStr = typeof (record as any)?.exePath === 'string' && (record as any).exePath.trim().length > 0;
            const isFolderStr = typeof (record as any)?.folderPath === 'string' && (record as any).folderPath.trim().length > 0;
            const normRecordFolder = isFolderStr ? normalizePathForPlatform((record as any).folderPath, resolvedPlatform) : '';
            const normRecordExe = isExeStr ? normalizePathForPlatform((record as any).exePath, resolvedPlatform) : '';

            if (!isExeStr || !isFolderStr || !normRecordFolder || !normRecordExe) {
                console.warn('[LOADER][MANUAL_CORRUPT] Skipping corrupt stored manual game record with invalid filesystem coordinates:', {
                    gameKey: storedKey,
                    exePath: sanitizeUserPaths((record as any)?.exePath),
                    folderPath: sanitizeUserPaths((record as any)?.folderPath)
                });
                continue;
            }

            // 2. Deduplication check (SECOND)
            if (existingFolderPaths.has(normRecordFolder)) {
                continue;
            }

            // 3. Root containment check against canonicalConfigRoots (THIRD)
            const canonicalOwningLibPath = canonicalConfigRoots.find(root =>
                isSubsumedBy((record as any).folderPath, root, resolvedPlatform)
            );
            if (!canonicalOwningLibPath || normRecordFolder === normalizePathForPlatform(canonicalOwningLibPath, resolvedPlatform)) {
                console.info('[LOADER][MANUAL_PURGE] Purged stored manual game record failing library root containment:', {
                    gameKey: (record as any).gameKey || storedKey,
                    folderPath: sanitizeUserPaths((record as any).folderPath),
                    reason: !canonicalOwningLibPath ? 'outside-library-roots' : 'root-level-executable'
                });
                continue;
            }

            // 4. Folder boundary containment check (FOURTH)
            if (!isSubsumedBy(normRecordExe, normRecordFolder, resolvedPlatform) || normRecordExe === normRecordFolder) {
                console.info('[LOADER][MANUAL_PURGE] Purged stored manual game record failing folder containment:', {
                    gameKey: (record as any).gameKey || storedKey,
                    exePath: sanitizeUserPaths((record as any).exePath),
                    folderPath: sanitizeUserPaths((record as any).folderPath),
                    reason: normRecordExe === normRecordFolder ? 'executable-is-directory' : 'executable-escapes-folder'
                });
                continue;
            }

            // 5. Physical disk existence and regular file check (FIFTH)
            const folderExists = Boolean(context.fsSync?.existsSync?.((record as any).folderPath));
            const isExeFile = isRegularFileSafe(context.fsSync, (record as any).exePath);
            if (!folderExists || !isExeFile) {
                console.info('[LOADER][MANUAL_PURGE] Purged stored manual game record missing from physical disk or executable is not a regular file:', {
                    gameKey: (record as any).gameKey || storedKey,
                    exePath: sanitizeUserPaths((record as any).exePath),
                    folderPath: sanitizeUserPaths((record as any).folderPath),
                    folderExists,
                    isExeFile,
                    reason: !folderExists || !Boolean(context.fsSync?.existsSync?.((record as any).exePath)) ? 'missing-from-disk' : 'executable-is-directory'
                });
                continue;
            }

            // 6. Canonical key derivation and prototype guard (SIXTH)
            const canonicalGameKey = buildGameKey(canonicalOwningLibPath, (record as any).folderPath, resolvedPlatform);
            if (!isSafeRecordKey(canonicalGameKey) || !canonicalGameKey.trim()) {
                console.warn('[LOADER][UNSAFE_MANUAL_KEY] Skipping stored manual game with unsafe canonical game key:', {
                    gameKey: storedKey,
                    canonicalGameKey,
                    folderPath: sanitizeUserPaths((record as any).folderPath)
                });
                continue;
            }

            const manualRecord = { ...(record as any) };
            const normalizedManualAddons = normalizeGameAddons(manualRecord.addons);
            if (normalizedManualAddons) {
                manualRecord.addons = normalizedManualAddons;
            } else {
                delete manualRecord.addons;
            }
            manualRecord.gameKey = canonicalGameKey;
            manualRecord.relativePath = canonicalGameKey;
            nextGames[canonicalGameKey] = manualRecord;
            consumedSourceKeys.add(storedKey);
            consumedSourceKeys.add(canonicalGameKey);
            existingFolderPaths.add(normRecordFolder);
        }

        // Stage 4.5: I/O Error Retention Sweep (protect records under errored roots, unreadable dirs, or stat-failed paths)
        if (erroredRoots.length > 0 || unreadableDirs.length > 0 || statFailedFolderPaths.size > 0) {
            for (const [storedKey, record] of Object.entries(latestStoredGames)) {
                if (!isSafeRecordKey(storedKey) || !isPlainObject(record)) continue;
                if (consumedSourceKeys.has(storedKey) || Object.prototype.hasOwnProperty.call(nextGames, storedKey)) continue;
                if (typeof (record as any).folderPath !== 'string' || !(record as any).folderPath.trim()) continue;

                const recordFolder = (record as any).folderPath as string;
                const normRecordFolder = normalizePathForPlatform(recordFolder, resolvedPlatform);
                const underErroredRoot = erroredRoots.some((root) => isSubsumedBy(recordFolder, root, resolvedPlatform));
                const overlapsUnreadableDir = unreadableDirs.some((dir) =>
                    isSubsumedBy(recordFolder, dir, resolvedPlatform) || isSubsumedBy(dir, recordFolder, resolvedPlatform)
                );
                const isStatFailed = statFailedFolderPaths.has(normRecordFolder);

                if (underErroredRoot || overlapsUnreadableDir || isStatFailed) {
                    nextGames[storedKey] = record;
                    consumedSourceKeys.add(storedKey);
                    existingFolderPaths.add(normRecordFolder);
                }
            }
        }

        // Stage 5: Non-Destructive Soft-Archive for Missing Active Games
        let archivedCount = 0;
        let restoredCount = 0;
        const reasonCounts: Record<string, number> = {};

        for (const [storedKey, record] of Object.entries(latestStoredGames)) {
            if (!isSafeRecordKey(storedKey) || !isPlainObject(record)) continue;
            if (consumedSourceKeys.has(storedKey) || Object.prototype.hasOwnProperty.call(nextGames, storedKey)) continue;
            if (typeof (record as any).folderPath !== 'string' || !(record as any).folderPath.trim()) continue;

            const recordFolder = (record as any).folderPath as string;
            const normRecordFolder = normalizePathForPlatform(recordFolder, resolvedPlatform);
            if (existingFolderPaths.has(normRecordFolder)) continue;

            const underActiveRoot = activePaths.some((ap: string) => isSubsumedBy(recordFolder, ap, resolvedPlatform));
            if (!underActiveRoot) continue;

            const prevArchive = Object.prototype.hasOwnProperty.call(nextArchivedGames, storedKey)
                ? nextArchivedGames[storedKey]
                : undefined;
            const archiveReason: ArchivedGameReason = (record as any).manual === true ? 'manual-exe-missing' : 'missing-on-scan';
            const mergedRecord: ArchivedGameRecord = {
                ...prevArchive,
                ...(record as any),
                playtime: Math.max(Number((record as any).playtime) || 0, Number(prevArchive?.playtime) || 0),
                lastPlayed: Math.max(Number((record as any).lastPlayed) || 0, Number(prevArchive?.lastPlayed) || 0),
                customName: Boolean((record as any).customName || prevArchive?.customName),
                name: ((record as any).customName && (record as any).name)
                    ? (record as any).name
                    : ((prevArchive?.customName && prevArchive?.name) ? prevArchive.name : (record as any).name),
                favorite: Boolean((record as any).favorite || prevArchive?.favorite),
                ...(((record as any).runnerConfig ?? prevArchive?.runnerConfig) !== undefined
                    ? { runnerConfig: (record as any).runnerConfig ?? prevArchive?.runnerConfig }
                    : {}),
                ...(((record as any).es3Password ?? prevArchive?.es3Password) !== undefined
                    ? { es3Password: (record as any).es3Password ?? prevArchive?.es3Password }
                    : {}),
                ...(((record as any).saveFolderOverride ?? prevArchive?.saveFolderOverride) !== undefined
                    ? { saveFolderOverride: (record as any).saveFolderOverride ?? prevArchive?.saveFolderOverride }
                    : {}),
                archivedAt: Date.now(),
                archiveReason,
                archivedFromKey: storedKey
            };
            const activeRecordAddons = normalizeGameAddons((record as any).addons);
            if (activeRecordAddons) {
                mergedRecord.addons = activeRecordAddons;
            } else {
                delete mergedRecord.addons;
            }

            nextArchivedGames[storedKey] = mergedRecord;
            archivedCount++;
            reasonCounts[archiveReason] = (reasonCounts[archiveReason] || 0) + 1;
        }

        // Stage 6: Prune Restored & Active Duplicates from nextArchivedGames in O(M)
        for (const restoredKey of restoredArchiveKeys) {
            if (Object.prototype.hasOwnProperty.call(nextArchivedGames, restoredKey)) {
                delete nextArchivedGames[restoredKey];
                restoredCount++;
            }
        }
        for (const [archiveKey, archiveRec] of Object.entries(nextArchivedGames)) {
            if (
                Object.prototype.hasOwnProperty.call(nextGames, archiveKey) ||
                (typeof archiveRec?.folderPath === 'string' &&
                    existingFolderPaths.has(normalizePathForPlatform(archiveRec.folderPath, resolvedPlatform)))
            ) {
                delete nextArchivedGames[archiveKey];
            }
        }

        if (archivedCount > 0 || restoredCount > 0) {
            console.info('[LOADER][ARCHIVE_SYNC] Synchronized archived games:', {
                archivedCount,
                restoredCount,
                reasons: reasonCounts
            });
        }

        // Degraded check strictly prior to persistence:
        if (context.isDegraded?.() === true) {
            console.warn('[LOADER] Persistence aborted: database is in DEGRADED state.', { isDegraded: true });
            return nextGames;
        }

        const gamesSnapshot = latestDb.games;
        const configSnapshot = latestDb.config;
        const archivedGamesSnapshot = latestDb.archivedGames;

        const mergedConfig = normalizeLibraryConfigShape(latestDb.config || normalizedConfig, resolvedPlatform);
        mergedConfig.libraryPaths = authoritativeRoots;
        mergedConfig.libraryPath = authoritativeRoots[0] || '';

        latestDb.config = mergedConfig;
        latestDb.titleResolutionConfig = {
            titleDisplayMode: normalizedConfig.titleDisplayMode,
            displayProductCodes: normalizedConfig.displayProductCodes,
            preferredLocale: normalizedConfig.preferredLocale
        };
        latestDb.games = nextGames;
        latestDb.archivedGames = nextArchivedGames;

        try {
            await (context.persistDbDirectly || saveDB)(latestDb);
        } catch (err) {
            latestDb.games = gamesSnapshot;
            latestDb.config = configSnapshot;
            latestDb.archivedGames = archivedGamesSnapshot;
            console.error('[LOADER][PERSIST_FAIL] Failed to persist database in loader persistPhase:', {
                dbFilePath: sanitizeUserPaths(context.dbFilePath),
                errorChain: extractSanitizedCauseChain(err)
            });
            throw err;
        }

        return nextGames;
    };

    const finalGames = context.queue ? await context.queue(persistPhase) : await persistPhase();
    const normalizedGames = Object.entries(finalGames).map(([storedGameKey, record]) =>
        normalizeGameRecord(storedGameKey, record)
    );

    let categorySnapshot = { assignments: {} };
    if (categoryState?.isDegraded?.() === true) {
        console.warn('[LOADER][CATEGORY_DEGRADED] Category state is in degraded mode, skipping category metadata overlay in loader:', { isDegraded: true });
    } else if (categoryState && typeof categoryState.loadCategoryState === 'function') {
        try {
            categorySnapshot = (await categoryState.loadCategoryState()) || { assignments: {} };
        } catch (err) {
            console.warn('[LOADER][CATEGORY_LOAD_FAIL] Failed to load category state during library scan:', {
                errorChain: extractSanitizedCauseChain(err)
            });
        }
    }
    return buildLogicalGames(normalizedGames, categorySnapshot.assignments || {});
}
