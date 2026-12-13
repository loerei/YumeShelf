import { 
    normalizePathForComparison, 
    getLeafFolderName, 
    isDescendantPath, 
    buildGameKey, 
    normalizeRelativeGameKey,
    isPlainObject,
    isSafeRecordKey
} from './scanner';
import type { ArchivedGameRecord } from './migrations';
import type { GameAddonConfig } from '@yumeshelf/addons';

export function normalizeGameAddons(raw: unknown): GameAddonConfig[] | undefined {
    if (!Array.isArray(raw)) {
        return undefined;
    }
    const normalized: GameAddonConfig[] = [];
    const seenAddonIds = new Set<string>();

    for (const entry of raw) {
        if (
            !isPlainObject(entry) ||
            typeof entry.addonId !== 'string' ||
            entry.addonId.trim().length === 0 ||
            !isSafeRecordKey(entry.addonId) ||
            !isSafeRecordKey(entry.addonId.trim()) ||
            typeof entry.enabled !== 'boolean'
        ) {
            continue;
        }
        if (seenAddonIds.has(entry.addonId)) {
            continue;
        }
        seenAddonIds.add(entry.addonId);

        if (isPlainObject(entry.settings)) {
            const cleanSettings: Record<string, string | number | boolean> = {};
            for (const [k, v] of Object.entries(entry.settings)) {
                if (!isSafeRecordKey(k) || !isSafeRecordKey(k.trim())) {
                    continue;
                }
                if (
                    typeof v === 'string' ||
                    typeof v === 'boolean' ||
                    (typeof v === 'number' && Number.isFinite(v))
                ) {
                    cleanSettings[k] = v;
                }
            }
            normalized.push({
                addonId: entry.addonId,
                enabled: entry.enabled,
                settings: cleanSettings
            });
        } else {
            normalized.push({
                addonId: entry.addonId,
                enabled: entry.enabled
            });
        }
    }

    return normalized.length > 0 ? normalized : undefined;
}

export function mergeGameAddons(...sources: unknown[]): GameAddonConfig[] | undefined {
    const combined: unknown[] = [];
    for (const src of sources) {
        if (Array.isArray(src)) {
            combined.push(...src);
        }
    }
    return combined.length > 0 ? normalizeGameAddons(combined) : undefined;
}

export function normalizeComparableText(value: any): string {
    return String(value || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\b(rj\d{6,8}|\d{6,8})\b/gi, ' ')
        .replace(/\bv?\d+(?:\.\d+)+(?:\s*[a-z]+)?\b/gi, ' ')
        .replace(/[_-]+/g, ' ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

export function getExecutableStem(exePath: string): string {
    const normalized = String(exePath || '').replace(/[\\/]+/g, '/');
    const baseName = normalized.split('/').pop() || '';
    return baseName.replace(/\.(exe|x86_64|x86|appimage|sh)$/i, '');
}

export function buildContinuitySignature(record: any): string | null {
    if (!record) return null;
    const signatureSource = `${record.folderName || getLeafFolderName(record.folderPath)} ${record.exePath || ''}`;
    const idMatch = /(RJ\d{6,8}|\b\d{6,8}\b)/i.exec(signatureSource);
    if (idMatch) {
        return `id:${idMatch[0].toUpperCase()}`;
    }

    const normalizedFolderName = normalizeComparableText(record.folderName || getLeafFolderName(record.folderPath));
    const normalizedExeStem = normalizeComparableText(getExecutableStem(record.exePath));
    const minFolderLength = /\P{ASCII}/u.test(normalizedFolderName) ? 2 : 4;
    const minExeLength = /\P{ASCII}/u.test(normalizedExeStem) ? 2 : 3;
    if (!normalizedFolderName || normalizedFolderName.length < minFolderLength || !normalizedExeStem || normalizedExeStem.length < minExeLength) {
        return null;
    }

    return `folder:${normalizedFolderName}|exe:${normalizedExeStem}`;
}

export function buildLegacyMigrationMap(candidates: any[], legacyGames: any[]): Map<string, any> {
    const migrationMap = new Map<string, any>();
    for (const legacyGame of legacyGames) {
        const exactMatches = candidates.filter((candidate) => normalizePathForComparison(candidate.folderPath) === normalizePathForComparison(legacyGame.folderPath));
        if (exactMatches.length === 1) {
            migrationMap.set(normalizePathForComparison(exactMatches[0].folderPath), legacyGame);
            continue;
        }

        const descendantMatches = candidates.filter((candidate) => isDescendantPath(legacyGame.folderPath, candidate.folderPath));
        if (descendantMatches.length === 1) {
            migrationMap.set(normalizePathForComparison(descendantMatches[0].folderPath), legacyGame);
        }
    }
    return migrationMap;
}

export function mapStoredGamesByFolderPath(storedGames: Record<string, any>, targetPlatform: NodeJS.Platform = process.platform): Map<string, any> {
    const result = new Map<string, any>();
    for (const [gameKey, record] of Object.entries(storedGames)) {
        if (!record || typeof record.folderPath !== 'string') continue;
        result.set(normalizePathForComparison(record.folderPath, targetPlatform), { gameKey, ...record });
    }
    return result;
}

export interface MoveMigrationOptions {
    candidates: any[];
    libraryPath: string;
    storedGames: Record<string, any>;
    targetPlatform?: NodeJS.Platform;
}

export function buildMoveMigrationMap({ candidates, libraryPath, storedGames, targetPlatform = process.platform }: MoveMigrationOptions): Map<string, any> {
    const candidateGameKeys = new Set(candidates.map((candidate) => buildGameKey(libraryPath, candidate.folderPath, targetPlatform as any)));
    const candidateFolderPaths = new Set(candidates.map((candidate) => normalizePathForComparison(candidate.folderPath, targetPlatform)));
    const orphanedRecordsBySignature = new Map<string, any[]>();
    const unmatchedCandidatesBySignature = new Map<string, any[]>();

    for (const [gameKey, record] of Object.entries(storedGames)) {
        if (!record || typeof record.folderPath !== 'string' || typeof record.exePath !== 'string') continue;
        if (candidateGameKeys.has(gameKey)) continue;
        if (candidateFolderPaths.has(normalizePathForComparison(record.folderPath, targetPlatform))) continue;

        const signature = buildContinuitySignature({ gameKey, ...record });
        if (!signature) continue;
        const nextGroup = orphanedRecordsBySignature.get(signature) || [];
        nextGroup.push({ gameKey, ...record });
        orphanedRecordsBySignature.set(signature, nextGroup);
    }

    for (const candidate of candidates) {
        const candidateRecord = {
            exePath: candidate.exePath,
            folderName: getLeafFolderName(candidate.folderPath),
            folderPath: candidate.folderPath
        };
        const signature = buildContinuitySignature(candidateRecord);
        if (!signature) continue;
        const nextGroup = unmatchedCandidatesBySignature.get(signature) || [];
        nextGroup.push(candidate);
        unmatchedCandidatesBySignature.set(signature, nextGroup);
    }

    const migrationMap = new Map<string, any>();
    for (const [signature, records] of orphanedRecordsBySignature.entries()) {
        const candidatesForSignature = unmatchedCandidatesBySignature.get(signature) || [];
        if (records.length !== 1 || candidatesForSignature.length !== 1) continue;
        migrationMap.set(normalizePathForComparison(candidatesForSignature[0].folderPath, targetPlatform), records[0]);
    }

    return migrationMap;
}

export interface ArchiveRestoreOptions {
    candidates: any[];
    archivedGames: Record<string, ArchivedGameRecord> | undefined | null;
    targetPlatform?: NodeJS.Platform;
}

export function buildArchiveRestoreMap({
    candidates,
    archivedGames,
    targetPlatform = process.platform
}: ArchiveRestoreOptions): Map<string, { archiveKey: string; record: ArchivedGameRecord }> {
    if (!isPlainObject(archivedGames) || !Array.isArray(candidates) || candidates.length === 0) {
        return new Map();
    }

    const archivedByFolderPath = new Map<string, { archiveKey: string; record: ArchivedGameRecord }>();
    const archivedBySignature = new Map<string, Array<{ archiveKey: string; record: ArchivedGameRecord }>>();

    for (const [archiveKey, record] of Object.entries(archivedGames as Record<string, ArchivedGameRecord>)) {
        if (!isSafeRecordKey(archiveKey) || !isPlainObject(record)) continue;
        const entry = { archiveKey, record };
        if (typeof record.folderPath === 'string' && record.folderPath.trim()) {
            archivedByFolderPath.set(normalizePathForComparison(record.folderPath, targetPlatform), entry);
        }
        const signature = buildContinuitySignature({ gameKey: archiveKey, ...record });
        if (signature) {
            const group = archivedBySignature.get(signature) || [];
            group.push(entry);
            archivedBySignature.set(signature, group);
        }
    }

    const restoreMap = new Map<string, { archiveKey: string; record: ArchivedGameRecord }>();
    const matchedArchiveKeys = new Set<string>();
    const unmatchedCandidatesBySignature = new Map<string, Array<{ normFolder: string; candidate: any }>>();

    for (const candidate of candidates) {
        if (!candidate || typeof candidate.folderPath !== 'string') continue;
        const normFolder = normalizePathForComparison(candidate.folderPath, targetPlatform);
        const exactFolderMatch = archivedByFolderPath.get(normFolder);
        if (exactFolderMatch) {
            restoreMap.set(normFolder, exactFolderMatch);
            matchedArchiveKeys.add(exactFolderMatch.archiveKey);
            continue;
        }

        const signature = buildContinuitySignature({
            exePath: candidate.exePath,
            folderName: getLeafFolderName(candidate.folderPath),
            folderPath: candidate.folderPath
        });
        if (!signature) continue;
        const group = unmatchedCandidatesBySignature.get(signature) || [];
        group.push({ normFolder, candidate });
        unmatchedCandidatesBySignature.set(signature, group);
    }

    for (const [signature, candidateGroup] of unmatchedCandidatesBySignature.entries()) {
        if (candidateGroup.length !== 1) continue;
        const archiveGroup = (archivedBySignature.get(signature) || []).filter(
            (item) => !matchedArchiveKeys.has(item.archiveKey)
        );
        if (archiveGroup.length !== 1) continue;
        restoreMap.set(candidateGroup[0].normFolder, archiveGroup[0]);
    }

    return restoreMap;
}

export function normalizeGameRecord(gameKey: string, record: any): any {
    const { es3Password: _omitEs3Password, addons: rawAddons, ...safeRecord } = record ?? {};
    const normalizedAddons = normalizeGameAddons(rawAddons);
    return {
        ...safeRecord,
        ...(normalizedAddons ? { addons: normalizedAddons } : {}),
        engine: typeof record.engine === 'string' ? record.engine : (record.engine === null ? null : undefined),
        folderName: record.folderName || getLeafFolderName(record.folderPath),
        gameKey,
        relativePath: record.relativePath || gameKey,
        sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : undefined,
        sizeMtime: typeof record.sizeMtime === 'number' ? record.sizeMtime : undefined
    };
}

export function buildLogicalGameId(record: any): string {
    const signature = buildContinuitySignature(record);
    if (signature) {
        return `game:${signature}`;
    }
    const relativePath = normalizeRelativeGameKey(record?.relativePath || record?.gameKey || record?.folderName);
    return `path:${relativePath}`;
}

export function buildInstanceId(record: any): string {
    return `inst:${normalizeRelativeGameKey(record?.gameKey || record?.relativePath || record?.folderName)}`;
}

export function compareLogicalRecordDepth(a: any, b: any): number {
    const depthA = String(a.relativePath || '').split(/[\\/]+/).filter(Boolean).length;
    const depthB = String(b.relativePath || '').split(/[\\/]+/).filter(Boolean).length;
    if (depthA !== depthB) return depthA - depthB;
    return String(a.relativePath || '').localeCompare(String(b.relativePath || ''));
}

export function choosePrimaryRecord(records: any[]): any {
    const recents = records
        .filter((record) => (record.lastPlayed || 0) > 0)
        .sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
    if (recents.length > 0) {
        return recents[0];
    }
    return [...records].sort(compareLogicalRecordDepth)[0];
}

export function buildLogicalGames(records: any[], assignments: Record<string, string[]> = {}): any[] {
    const grouped = new Map<string, any[]>();

    for (const record of records) {
        const gameId = buildLogicalGameId(record);
        const nextGroup = grouped.get(gameId) || [];
        nextGroup.push(record);
        grouped.set(gameId, nextGroup);
    }

    return [...grouped.entries()].map(([gameId, groupRecords]) => {
        const orderedRecords = [...groupRecords].sort(compareLogicalRecordDepth);
        const primaryRecord = choosePrimaryRecord(orderedRecords);
        const continuitySignature = buildContinuitySignature(primaryRecord);
        const duplicateSignature = orderedRecords.length > 1 && continuitySignature ? continuitySignature : null;
        const categoryIds = Array.isArray(assignments[gameId]) ? [...assignments[gameId]] : [];
        const instances = orderedRecords.map((record) => {
            const { addons: rawInstanceAddons, ...restInstance } = record ?? {};
            const normalizedInstanceAddons = normalizeGameAddons(rawInstanceAddons);
            return {
                ...restInstance,
                ...(normalizedInstanceAddons ? { addons: normalizedInstanceAddons } : {}),
                categoryIds,
                gameId,
                instanceId: buildInstanceId(record)
            };
        });
        const primaryInstance = instances.find((instance) => instance.gameKey === primaryRecord.gameKey) || instances[0];
        const { addons: _omitPrimaryAddons, ...restPrimaryRecord } = primaryRecord ?? {};
        const mergedAddons = mergeGameAddons(
            primaryRecord?.addons,
            ...orderedRecords.map((record) => record?.addons)
        );

        return {
            ...restPrimaryRecord,
            ...(mergedAddons ? { addons: mergedAddons } : {}),
            categoryIds,
            dateAdded: orderedRecords.reduce((min, record) => Math.min(min, record.dateAdded || min), primaryRecord.dateAdded || Date.now()),
            duplicateCount: orderedRecords.length > 1 ? orderedRecords.length : 0,
            duplicateSignature,
            engine: typeof primaryRecord.engine === 'string' ? primaryRecord.engine : (primaryRecord.engine === null ? null : undefined),
            exePath: primaryRecord.exePath,
            favorite: orderedRecords.some((record) => !!record.favorite),
            runInBackground: primaryRecord.runInBackground || false,
            autoTranslate: primaryRecord.autoTranslate || false,
            folderName: primaryRecord.folderName,
            folderPath: primaryRecord.folderPath,
            gameId,
            gameKey: primaryRecord.gameKey,
            instances,
            lastPlayed: orderedRecords.reduce((max, record) => Math.max(max, record.lastPlayed || 0), 0),
            name: primaryRecord.name,
            playtime: orderedRecords.reduce((sum, record) => sum + (record.playtime || 0), 0),
            primaryInstance,
            relativePath: primaryRecord.relativePath,
            sizeBytes: typeof primaryRecord.sizeBytes === 'number' ? primaryRecord.sizeBytes : undefined,
            sizeMtime: typeof primaryRecord.sizeMtime === 'number' ? primaryRecord.sizeMtime : undefined
        };
    });
}

export type LogicalGame = ReturnType<typeof buildLogicalGames>[number];
