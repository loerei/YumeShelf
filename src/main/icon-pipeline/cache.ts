import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import { isPlainObject, isSafeRecordKey } from '../../shared/object-guards';
import {
    resilientRename,
    type ResilientRenameFileHandle,
    type ResilientRenameFs
} from '../core/resilient-rename';

export const ICON_CACHE_VERSION = 2;

const SHA1_HEX_REGEX = /^[a-f0-9]{40}$/i;
const SHA1_PNG_REGEX = /^[a-f0-9]{40}\.png$/i;

export interface IconCacheEntry {
    fingerprint: string;
    fileName: string;
    size: number;
    mtimeMs: number;
    cachedAtMs: number;
}

export interface IconCacheState {
    version: number;
    entriesByPath: Record<string, IconCacheEntry>;
}

export interface CacheAppInterface {
    getPath(name: string): string;
}

export interface IconCacheFileHandle extends ResilientRenameFileHandle {
    writeFile(data: string | Uint8Array, encoding?: BufferEncoding): Promise<void>;
}

export interface IconCacheFs {
    mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined | void>;
    readFile(filePath: string, encoding?: BufferEncoding): Promise<string | Buffer>;
    readdir(dirPath: string): Promise<string[]>;
    stat(targetPath: string): Promise<{ size: number; mtimeMs: number; mode?: number }>;
    unlink(targetPath: string): Promise<void>;
    writeFile(targetPath: string, data: string | Uint8Array): Promise<void>;
    rename(oldPath: string, newPath: string): Promise<void>;
    open?(targetPath: string, flags: string): Promise<IconCacheFileHandle>;
    chmod?(targetPath: string, mode: number): Promise<void>;
    copyFile?(src: string, dest: string): Promise<void>;
}

export interface IconCacheStoreOptions {
    fs?: Partial<IconCacheFs>;
    resilientRename?: (src: string, dest: string) => Promise<void>;
}

export interface IconCacheStore {
    loadIconCacheState(app: CacheAppInterface): Promise<IconCacheState>;
    scheduleSaveIconCacheState(app: CacheAppInterface, state: IconCacheState, delayMs?: number): void;
    flush(app?: CacheAppInterface): Promise<void>;
    saveIconCacheState(app: CacheAppInterface, state: IconCacheState): Promise<void>;
    deleteIconCacheFileIfUnused(
        app: CacheAppInterface,
        state: IconCacheState,
        fileName: string | null | undefined,
        exceptPath: string
    ): Promise<void>;
    tryGetCachedIconBuffer(app: CacheAppInterface, targetPath: string): Promise<Buffer | null>;
    tryGetCachedIconDataUrl(app: CacheAppInterface, targetPath: string): Promise<string | null>;
    storeHighResIconInCache(
        app: CacheAppInterface,
        targetPath: string,
        bufferOrBase64: Buffer | string,
        meta?: unknown
    ): Promise<Buffer | null>;
    dispose(app?: CacheAppInterface): Promise<void>;
    _resetForTesting(): void;
}

const defaultIconCacheFs: IconCacheFs = {
    mkdir: (dirPath, opts) => fs.mkdir(dirPath, opts),
    readFile: (filePath, encoding) =>
        encoding !== undefined ? fs.readFile(filePath, encoding) : fs.readFile(filePath),
    readdir: (dirPath) => fs.readdir(dirPath),
    stat: (targetPath) => fs.stat(targetPath),
    unlink: (targetPath) => fs.unlink(targetPath),
    writeFile: (targetPath, data) => fs.writeFile(targetPath, data),
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    open: (targetPath, flags) => fs.open(targetPath, flags),
    chmod: (targetPath, mode) => fs.chmod(targetPath, mode),
    copyFile: (src, dest) => fs.copyFile(src, dest),
};

function createSha1(input: string): string {
    return crypto.createHash('sha1').update(input).digest('hex');
}

export function normalizeExecutablePath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
    if (targetPath.startsWith('/') && !targetPath.startsWith('//')) {
        return path.posix.normalize(targetPath);
    }
    if (platform === 'win32') {
        return path.win32.normalize(targetPath);
    }
    if (/^[a-zA-Z]:[/\\]/.test(targetPath)) {
        return path.win32.normalize(targetPath);
    }
    return path.normalize(targetPath);
}

export function resolveCachePaths(app: CacheAppInterface): { cacheDir: string; indexFile: string } {
    const cacheDir = path.join(app.getPath('userData'), 'high-res-icon-cache');
    const indexFile = path.join(cacheDir, 'index.json');
    return { cacheDir, indexFile };
}

export function buildIconCacheFingerprint(normalizedPath: string, stats: { size: number; mtimeMs: number }): string {
    return createSha1(`${normalizedPath}|${stats.size}|${stats.mtimeMs}`);
}

export function createIconCacheStore(options?: IconCacheStoreOptions): IconCacheStore {
    const fsImpl: IconCacheFs = { ...defaultIconCacheFs, ...options?.fs };
    const openFn = options?.fs
        ? (typeof options.fs.open === 'function' ? options.fs.open : null)
        : (defaultIconCacheFs.open ?? null);

    const renameFs: ResilientRenameFs = {
        promises: {
            ...fsImpl,
            open: openFn ?? undefined,
            chmod: options?.fs
                ? (typeof options.fs.chmod === 'function' ? options.fs.chmod : undefined)
                : defaultIconCacheFs.chmod,
            copyFile: options?.fs
                ? (typeof options.fs.copyFile === 'function' ? options.fs.copyFile : undefined)
                : defaultIconCacheFs.copyFile,
        },
    };
    const renameImpl =
        options?.resilientRename ??
        ((src: string, dest: string) => resilientRename(src, dest, 5, 50, renameFs));

    let iconCacheState: IconCacheState | null = null;
    let iconCacheStatePromise: Promise<IconCacheState> | null = null;

    let saveTimer: NodeJS.Timeout | null = null;
    let pendingSaveApp: CacheAppInterface | null = null;
    let pendingSaveState: IconCacheState | null = null;
    let hasPendingSave = false;

    let activeWritePromise: Promise<void> | null = null;
    let pendingWriteTarget: { app: CacheAppInterface; state: IconCacheState } | null = null;

    const inFlightStores = new Set<Promise<unknown>>();
    const refCountByFileName = new Map<string, number>();

    let storeDisposed = false;
    let disposePromise: Promise<void> | null = null;

    function _resetForTesting(): void {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        iconCacheState = null;
        iconCacheStatePromise = null;
        pendingSaveApp = null;
        pendingSaveState = null;
        hasPendingSave = false;
        pendingWriteTarget = null;
        activeWritePromise = null;
        inFlightStores.clear();
        refCountByFileName.clear();
        storeDisposed = false;
        disposePromise = null;
    }

    async function sweepOrphanCacheFiles(cacheDir: string): Promise<void> {
        try {
            const files = await fsImpl.readdir(cacheDir);
            for (const file of files) {
                if (file !== 'index.json') {
                    try {
                        await fsImpl.unlink(path.join(cacheDir, file));
                    } catch {
                        // Continue sweeping remaining orphan cache files
                    }
                }
            }
        } catch {
            // Best-effort orphan cleanup
        }
    }

    function executeAtomicSave(app: CacheAppInterface, state: IconCacheState): Promise<void> {
        pendingWriteTarget = { app, state };
        if (activeWritePromise) {
            return activeWritePromise;
        }
        let runPromise: Promise<void> | null = null;
        runPromise = (async () => {
            try {
                await Promise.resolve();
                while (pendingWriteTarget) {
                    const { app: writeApp, state: writeState } = pendingWriteTarget;
                    pendingWriteTarget = null;
                    let indexFile: string | null = null;
                    let tempFile: string | null = null;
                    let handle: IconCacheFileHandle | null = null;
                    let createdTempFile = false;
                    try {
                        const resolved = resolveCachePaths(writeApp);
                        indexFile = resolved.indexFile;
                        tempFile = `${indexFile}.${Date.now()}.${crypto.randomUUID()}.tmp`;
                        if (pendingSaveState === null || pendingSaveState === writeState) {
                            hasPendingSave = false;
                        }
                        const serialized = JSON.stringify(writeState);
                        await fsImpl.mkdir(resolved.cacheDir, { recursive: true });
                        if (openFn) {
                            handle = await openFn(tempFile, 'wx');
                            createdTempFile = true;
                            await handle.writeFile(serialized, 'utf8');
                            await handle.sync();
                            const openHandle = handle;
                            handle = null;
                            await openHandle.close();
                        } else {
                            createdTempFile = true;
                            await fsImpl.writeFile(tempFile, serialized);
                        }
                        await renameImpl(tempFile, indexFile);
                    } catch (error: unknown) {
                        if (handle !== null) {
                            try {
                                await handle.close();
                            } catch {
                                // Preserve primary save failure and continue temp-file cleanup
                            }
                        }
                        if (createdTempFile && tempFile) {
                            try {
                                await fsImpl.unlink(tempFile);
                            } catch {
                                // Best-effort temp file cleanup
                            }
                        }
                        const errorCode =
                            error instanceof Error &&
                            'code' in error &&
                            typeof (error as NodeJS.ErrnoException).code === 'string'
                                ? (error as NodeJS.ErrnoException).code
                                : undefined;
                        console.error('[MAIN][CACHE] Failed to save icon cache index:', {
                            ...(indexFile ? { indexFile: sanitizeUserPaths(indexFile) } : {}),
                            ...(errorCode ? { code: errorCode } : {}),
                            errorChain: extractSanitizedCauseChain(error),
                        });
                    }
                }
            } finally {
                if (activeWritePromise === runPromise) {
                    activeWritePromise = null;
                }
            }
        })();
        activeWritePromise = runPromise;
        return runPromise;
    }

    function scheduleSaveIconCacheState(
        app: CacheAppInterface,
        state: IconCacheState,
        delayMs = 300
    ): void {
        pendingSaveApp = app;
        pendingSaveState = state;
        hasPendingSave = true;
        if (storeDisposed) {
            return;
        }
        if (saveTimer) {
            clearTimeout(saveTimer);
        }
        saveTimer = setTimeout(() => {
            saveTimer = null;
            const targetState = pendingSaveState ?? state;
            pendingSaveState = null;
            void executeAtomicSave(app, targetState);
        }, delayMs);
        saveTimer.unref?.();
    }

    async function loadIconCacheState(app: CacheAppInterface): Promise<IconCacheState> {
        if (iconCacheState) return iconCacheState;
        if (iconCacheStatePromise) return iconCacheStatePromise;

        let loadPromise: Promise<IconCacheState> | null = null;
        loadPromise = (async () => {
            try {
                await Promise.resolve();
                const { cacheDir, indexFile } = resolveCachePaths(app);
                await fsImpl.mkdir(cacheDir, { recursive: true });
                try {
                    const rawResult = await fsImpl.readFile(indexFile, 'utf8');
                    const raw = typeof rawResult === 'string' ? rawResult : rawResult.toString('utf8');
                    const parsed: unknown = JSON.parse(raw);
                    if (!isPlainObject(parsed) || parsed.version !== ICON_CACHE_VERSION) {
                        await sweepOrphanCacheFiles(cacheDir);
                        refCountByFileName.clear();
                        iconCacheState = { version: ICON_CACHE_VERSION, entriesByPath: {} };
                        scheduleSaveIconCacheState(app, iconCacheState);
                    } else {
                        const entriesByPath: Record<string, IconCacheEntry> = {};
                        refCountByFileName.clear();
                        if (isPlainObject(parsed.entriesByPath)) {
                            for (const entryPath of Object.keys(parsed.entriesByPath)) {
                                if (!isSafeRecordKey(entryPath)) {
                                    continue;
                                }
                                const entry = parsed.entriesByPath[entryPath];
                                if (
                                    isPlainObject(entry) &&
                                    typeof entry.fingerprint === 'string' &&
                                    SHA1_HEX_REGEX.test(entry.fingerprint) &&
                                    typeof entry.fileName === 'string' &&
                                    path.basename(entry.fileName) === entry.fileName &&
                                    SHA1_PNG_REGEX.test(entry.fileName) &&
                                    typeof entry.size === 'number' &&
                                    Number.isFinite(entry.size) &&
                                    entry.size >= 0 &&
                                    typeof entry.mtimeMs === 'number' &&
                                    Number.isFinite(entry.mtimeMs) &&
                                    typeof entry.cachedAtMs === 'number' &&
                                    Number.isFinite(entry.cachedAtMs)
                                ) {
                                    entriesByPath[entryPath] = {
                                        fingerprint: entry.fingerprint,
                                        fileName: entry.fileName,
                                        size: entry.size,
                                        mtimeMs: entry.mtimeMs,
                                        cachedAtMs: entry.cachedAtMs,
                                    };
                                    refCountByFileName.set(
                                        entry.fileName,
                                        (refCountByFileName.get(entry.fileName) ?? 0) + 1
                                    );
                                }
                            }
                        }
                        iconCacheState = {
                            version: ICON_CACHE_VERSION,
                            entriesByPath,
                        };
                    }
                } catch (error: unknown) {
                    if (error instanceof SyntaxError) {
                        await sweepOrphanCacheFiles(cacheDir);
                        refCountByFileName.clear();
                        iconCacheState = { version: ICON_CACHE_VERSION, entriesByPath: {} };
                        scheduleSaveIconCacheState(app, iconCacheState);
                        console.warn('[MAIN][CACHE] Corrupt icon cache index detected; resetting cache:', {
                            indexFile: sanitizeUserPaths(indexFile),
                            errorChain: extractSanitizedCauseChain(error),
                        });
                    } else {
                        refCountByFileName.clear();
                        iconCacheState = { version: ICON_CACHE_VERSION, entriesByPath: {} };
                        const errorCode = (error as NodeJS.ErrnoException | null)?.code;
                        if (errorCode !== 'ENOENT') {
                            console.warn('[MAIN][CACHE] Failed to read icon cache index; using empty in-memory cache:', {
                                indexFile: sanitizeUserPaths(indexFile),
                                ...(typeof errorCode === 'string' ? { code: errorCode } : {}),
                                errorChain: extractSanitizedCauseChain(error),
                            });
                        }
                    }
                }
                return iconCacheState;
            } finally {
                if (iconCacheStatePromise === loadPromise) {
                    iconCacheStatePromise = null;
                }
            }
        })();
        iconCacheStatePromise = loadPromise;
        return loadPromise;
    }

    async function flush(app?: CacheAppInterface): Promise<void> {
        while (inFlightStores.size > 0 || iconCacheStatePromise !== null) {
            const pending: Promise<unknown>[] = [...inFlightStores];
            if (iconCacheStatePromise) {
                pending.push(iconCacheStatePromise);
            }
            await Promise.allSettled(pending);
        }
        const hadScheduledTimer = saveTimer !== null;
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        const targetApp = app || pendingSaveApp;
        const targetState = pendingSaveState ?? iconCacheState;
        pendingSaveState = null;
        if ((hadScheduledTimer || hasPendingSave) && targetApp && targetState) {
            return executeAtomicSave(targetApp, targetState);
        }
        return activeWritePromise ?? Promise.resolve();
    }

    function dispose(app?: CacheAppInterface): Promise<void> {
        if (disposePromise) {
            return disposePromise;
        }
        storeDisposed = true;
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
            hasPendingSave = true;
        }
        disposePromise = flush(app);
        return disposePromise;
    }

    async function saveIconCacheState(app: CacheAppInterface, state: IconCacheState): Promise<void> {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        pendingSaveApp = app;
        pendingSaveState = state;
        hasPendingSave = true;
        await executeAtomicSave(app, state);
    }

    async function deleteIconCacheFileIfUnused(
        app: CacheAppInterface,
        state: IconCacheState,
        fileName: string | null | undefined,
        exceptPath: string
    ): Promise<void> {
        if (!fileName || typeof fileName !== 'string') return;

        // 1. Basename check: reject directory separators
        if (path.basename(fileName) !== fileName) return;

        // 2. Strict SHA-1 fingerprint filename format
        if (!SHA1_PNG_REGEX.test(fileName)) return;

        const { cacheDir } = resolveCachePaths(app);
        const resolvedPath = path.resolve(cacheDir, fileName);
        const resolvedCacheDir = path.resolve(cacheDir);
        const cacheDirPrefix = resolvedCacheDir.endsWith(path.sep) ? resolvedCacheDir : resolvedCacheDir + path.sep;

        // 3. Containment check within cacheDir
        if (!resolvedPath.startsWith(cacheDirPrefix)) return;

        const stillUsed = Object.entries(state.entriesByPath).some(([entryPath, entry]) => {
            if (exceptPath && entryPath === exceptPath) return false;
            return entry?.fileName === fileName;
        });
        if (stillUsed) return;

        try {
            await fsImpl.unlink(resolvedPath);
        } catch {
            // Best-effort orphan file cleanup
        }
    }

    async function tryGetCachedIconBuffer(app: CacheAppInterface, targetPath: string): Promise<Buffer | null> {
        const { cacheDir } = resolveCachePaths(app);
        const normalizedPath = normalizeExecutablePath(targetPath);
        if (!isSafeRecordKey(normalizedPath)) {
            return null;
        }
        let stats: { size: number; mtimeMs: number };
        try {
            stats = await fsImpl.stat(normalizedPath);
        } catch {
            return null;
        }

        const state = await loadIconCacheState(app);
        const fingerprint = buildIconCacheFingerprint(normalizedPath, stats);
        const entry = Object.prototype.hasOwnProperty.call(state.entriesByPath, normalizedPath)
            ? state.entriesByPath[normalizedPath]
            : undefined;

        if (entry?.fingerprint !== fingerprint) {
            return null;
        }

        if (!entry?.fileName || typeof entry.fileName !== 'string') return null;

        // 1. Basename check: reject directory separators
        if (path.basename(entry.fileName) !== entry.fileName) return null;

        // 2. Strict SHA-1 fingerprint filename format
        if (!SHA1_PNG_REGEX.test(entry.fileName)) return null;

        const resolvedPath = path.resolve(cacheDir, entry.fileName);
        const resolvedCacheDir = path.resolve(cacheDir);
        const cacheDirPrefix = resolvedCacheDir.endsWith(path.sep) ? resolvedCacheDir : resolvedCacheDir + path.sep;

        // 3. Containment check within cacheDir
        if (!resolvedPath.startsWith(cacheDirPrefix)) return null;

        try {
            const raw = await fsImpl.readFile(resolvedPath);
            return Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
        } catch {
            return null;
        }
    }

    async function tryGetCachedIconDataUrl(app: CacheAppInterface, targetPath: string): Promise<string | null> {
        const buffer = await tryGetCachedIconBuffer(app, targetPath);
        if (!buffer) return null;
        return `data:image/png;base64,${buffer.toString('base64')}`;
    }

    function storeHighResIconInCache(
        app: CacheAppInterface,
        targetPath: string,
        bufferOrBase64: Buffer | string,
        _meta?: unknown
    ): Promise<Buffer | null> {
        let runPromise: Promise<Buffer | null> | null = null;
        runPromise = (async () => {
            try {
                await Promise.resolve();
                const { cacheDir } = resolveCachePaths(app);
                const normalizedPath = normalizeExecutablePath(targetPath);
                if (!isSafeRecordKey(normalizedPath)) {
                    return null;
                }
                let stats: { size: number; mtimeMs: number };
                try {
                    stats = await fsImpl.stat(normalizedPath);
                } catch {
                    return null;
                }

                const state = await loadIconCacheState(app);
                const fingerprint = buildIconCacheFingerprint(normalizedPath, stats);
                const fileName = `${fingerprint}.png`;
                const cacheFilePath = path.join(cacheDir, fileName);
                const buffer = Buffer.isBuffer(bufferOrBase64)
                    ? bufferOrBase64
                    : Buffer.from(bufferOrBase64, 'base64');

                await fsImpl.mkdir(cacheDir, { recursive: true });
                await fsImpl.writeFile(cacheFilePath, buffer);

                const previousEntry = Object.prototype.hasOwnProperty.call(state.entriesByPath, normalizedPath)
                    ? state.entriesByPath[normalizedPath]
                    : null;

                state.entriesByPath[normalizedPath] = {
                    fingerprint,
                    fileName,
                    size: stats.size,
                    mtimeMs: stats.mtimeMs,
                    cachedAtMs: Date.now(),
                };
                scheduleSaveIconCacheState(app, state);

                let shouldEvictPrevious = false;
                if (previousEntry?.fileName !== fileName) {
                    refCountByFileName.set(fileName, (refCountByFileName.get(fileName) ?? 0) + 1);
                    if (previousEntry) {
                        const nextPrevCount = (refCountByFileName.get(previousEntry.fileName) ?? 0) - 1;
                        if (nextPrevCount <= 0) {
                            refCountByFileName.delete(previousEntry.fileName);
                            shouldEvictPrevious = true;
                        } else {
                            refCountByFileName.set(previousEntry.fileName, nextPrevCount);
                        }
                    }
                }

                if (
                    shouldEvictPrevious &&
                    previousEntry &&
                    typeof previousEntry.fileName === 'string' &&
                    path.basename(previousEntry.fileName) === previousEntry.fileName &&
                    SHA1_PNG_REGEX.test(previousEntry.fileName)
                ) {
                    const previousResolvedPath = path.resolve(cacheDir, previousEntry.fileName);
                    const resolvedCacheDir = path.resolve(cacheDir);
                    const cacheDirPrefix = resolvedCacheDir.endsWith(path.sep)
                        ? resolvedCacheDir
                        : resolvedCacheDir + path.sep;
                    if (previousResolvedPath.startsWith(cacheDirPrefix)) {
                        try {
                            await fsImpl.unlink(previousResolvedPath);
                        } catch {
                            // Best-effort old cache file eviction
                        }
                    }
                }

                return buffer;
            } finally {
                if (runPromise) {
                    inFlightStores.delete(runPromise);
                }
            }
        })();
        inFlightStores.add(runPromise);
        return runPromise;
    }

    return {
        loadIconCacheState,
        scheduleSaveIconCacheState,
        flush,
        saveIconCacheState,
        deleteIconCacheFileIfUnused,
        tryGetCachedIconBuffer,
        tryGetCachedIconDataUrl,
        storeHighResIconInCache,
        dispose,
        _resetForTesting,
    };
}

const defaultIconCacheStore = createIconCacheStore();

/** @deprecated Use `createIconCacheStore()._resetForTesting()` instead. */
export function _resetIconCacheStateForTesting(): void {
    defaultIconCacheStore._resetForTesting();
}

/** @deprecated Use `createIconCacheStore().loadIconCacheState(app)` instead. */
export function loadIconCacheState(app: CacheAppInterface): Promise<IconCacheState> {
    return defaultIconCacheStore.loadIconCacheState(app);
}

/** @deprecated Use `createIconCacheStore().scheduleSaveIconCacheState(app, state, delayMs)` instead. */
export function scheduleSaveIconCacheState(
    app: CacheAppInterface,
    state: IconCacheState,
    delayMs = 300
): void {
    defaultIconCacheStore.scheduleSaveIconCacheState(app, state, delayMs);
}

/** @deprecated Use `createIconCacheStore().flush(app)` instead. */
export function flushPendingIconCacheState(app?: CacheAppInterface): Promise<void> {
    return defaultIconCacheStore.flush(app);
}

/** @deprecated Use `createIconCacheStore().saveIconCacheState(app, state)` instead. */
export function saveIconCacheState(app: CacheAppInterface, state: IconCacheState): Promise<void> {
    return defaultIconCacheStore.saveIconCacheState(app, state);
}

/** @deprecated Use `createIconCacheStore().deleteIconCacheFileIfUnused(app, state, fileName, exceptPath)` instead. */
export function deleteIconCacheFileIfUnused(
    app: CacheAppInterface,
    state: IconCacheState,
    fileName: string | null | undefined,
    exceptPath: string
): Promise<void> {
    return defaultIconCacheStore.deleteIconCacheFileIfUnused(app, state, fileName, exceptPath);
}

/** @deprecated Use `createIconCacheStore().tryGetCachedIconBuffer(app, targetPath)` instead. */
export function tryGetCachedIconBuffer(app: CacheAppInterface, targetPath: string): Promise<Buffer | null> {
    return defaultIconCacheStore.tryGetCachedIconBuffer(app, targetPath);
}

/** @deprecated Use `createIconCacheStore().tryGetCachedIconDataUrl(app, targetPath)` instead. */
export function tryGetCachedIconDataUrl(app: CacheAppInterface, targetPath: string): Promise<string | null> {
    return defaultIconCacheStore.tryGetCachedIconDataUrl(app, targetPath);
}

/** @deprecated Use `createIconCacheStore().storeHighResIconInCache(app, targetPath, bufferOrBase64, meta)` instead. */
export function storeHighResIconInCache(
    app: CacheAppInterface,
    targetPath: string,
    bufferOrBase64: Buffer | string,
    meta?: unknown
): Promise<Buffer | null> {
    return defaultIconCacheStore.storeHighResIconInCache(app, targetPath, bufferOrBase64, meta);
}
