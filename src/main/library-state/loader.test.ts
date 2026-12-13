/// <reference types="node" />
// @ts-ignore
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadGamesForConfig } from './loader';
import { normalizeComparableText, buildContinuitySignature, buildArchiveRestoreMap } from './continuity';
import * as titleResolver from './title-resolver';
import { YumeEngine } from '@yumeshelf/engine';

function makeConfig(libraryPaths: string[], libraryPath = libraryPaths[0] || ''): any {
    return {
        libraryPaths,
        libraryPath,
        maxDepth: 5,
        autoLaunch: false,
        minimizeToTray: false,
        folderAliases: {},
        titleDisplayMode: 'metadata',
        displayProductCodes: false
    };
}

function createVirtualFs(files: Record<string, { isDir?: boolean; content?: string; mtimeMs?: number; birthtimeMs?: number }>) {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

    const normalizedMap = new Map<string, { isDir?: boolean; content?: string; mtimeMs?: number; birthtimeMs?: number }>();
    for (const [k, v] of Object.entries(files)) {
        normalizedMap.set(norm(k), v);
    }

    const exists = (p: string) => {
        const np = norm(p);
        if (normalizedMap.has(np)) return true;
        for (const k of normalizedMap.keys()) {
            if (k.startsWith(np + '/')) return true;
        }
        return false;
    };

    const getEntry = (p: string) => {
        const np = norm(p);
        if (normalizedMap.has(np)) return normalizedMap.get(np)!;
        if (exists(np)) return { isDir: true, mtimeMs: 1000, birthtimeMs: 1000 };
        return null;
    };

    const fs: any = {
        stat: vi.fn(async (p: string) => {
            const entry = getEntry(p);
            if (!entry) {
                const err: any = new Error(`ENOENT: no such file or directory, stat '${p}'`);
                err.code = 'ENOENT';
                throw err;
            }
            return {
                isFile: () => !entry.isDir,
                isDirectory: () => !!entry.isDir,
                mtimeMs: entry.mtimeMs || 1000,
                birthtimeMs: entry.birthtimeMs || 1000,
                size: entry.content ? entry.content.length : 0
            };
        }),
        readdir: vi.fn(async (dir: string, opts?: any) => {
            const ndir = norm(dir);
            const prefix = ndir ? ndir + '/' : '';
            const names = new Set<string>();
            const dirents: any[] = [];

            for (const [k, v] of normalizedMap.entries()) {
                if (k.startsWith(prefix) && k !== ndir) {
                    const rest = k.slice(prefix.length);
                    const seg = rest.split('/')[0];
                    if (!names.has(seg)) {
                        names.add(seg);
                        const isDir = rest.includes('/') || !!v.isDir;
                        dirents.push({
                            name: seg,
                            isFile: () => !isDir,
                            isDirectory: () => isDir
                        });
                    }
                }
            }
            if (opts?.withFileTypes) return dirents;
            return Array.from(names);
        }),
        readFile: vi.fn(async (p: string) => {
            const entry = getEntry(p);
            if (!entry || entry.isDir) {
                const err: any = new Error(`ENOENT: no such file or directory, open '${p}'`);
                err.code = 'ENOENT';
                throw err;
            }
            return Buffer.from(entry.content || '');
        }),
        exists: vi.fn(async (p: string) => exists(p))
    };

    const fsSync: any = {
        existsSync: vi.fn((p: string) => exists(p)),
        statSync: vi.fn((p: string, opts?: any) => {
            const entry = getEntry(p);
            if (!entry) {
                if (opts?.throwIfNoEntry === false) return undefined;
                const err: any = new Error(`ENOENT: no such file or directory, stat '${p}'`);
                err.code = 'ENOENT';
                throw err;
            }
            return {
                isFile: () => !entry.isDir,
                isDirectory: () => !!entry.isDir,
                mtimeMs: entry.mtimeMs || 1000,
                birthtimeMs: entry.birthtimeMs || 1000,
                size: entry.content ? entry.content.length : 0
            };
        })
    };

    return { fs, fsSync };
}

describe('loader.ts - Canonical Loader Subsumption Reconciliation & Continuity (Ticket 01.4.3.2)', () => {
    let warnSpy: any;
    let infoSpy: any;
    let errorSpy: any;

    beforeEach(() => {
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
        infoSpy.mockRestore();
        errorSpy.mockRestore();
        vi.restoreAllMocks();
    });

    // 1. Verifies owningLibPath and gameKey derivation resolves to topmost ancestor root via subsumeLibraryPaths
    it('1. resolves owningLibPath and gameKey to topmost ancestor root via subsumeLibraryPaths', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Nested': { isDir: true },
            'D:/Games/Nested/GameOne': { isDir: true },
            'D:/Games/Nested/GameOne/Game.exe': { isDir: false, content: 'exe' }
        });

        let savedDb: any = null;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => ({ schemaVersion: 1, config: { libraryPaths: ['D:/Games', 'D:/Games/Nested'] }, games: {} })),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games', 'D:/Games/Nested']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].gameKey).toBe('Nested/GameOne');
        expect(result[0].relativePath).toBe('Nested/GameOne');
        expect(savedDb.games['Nested/GameOne']).toBeDefined();
    });

    // 2. Verifies stored manual game records (record.manual === true) are retained during library scans when executable and folder exist on disk
    it('2. retains stored manual game records when executable and folder exist on physical disk', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/CustomManual': { isDir: true },
            'D:/Games/CustomManual/launcher.bin': { isDir: false, content: 'bin' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'CustomManual': {
                    manual: true,
                    folderPath: 'D:/Games/CustomManual',
                    exePath: 'D:/Games/CustomManual/launcher.bin',
                    name: 'Custom Manual Title',
                    engine: 'CustomEngine',
                    platform: 'windows'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].manual).toBe(true);
        expect(result[0].gameKey).toBe('CustomManual');
        expect(result[0].exePath).toBe('D:/Games/CustomManual/launcher.bin');
        expect(savedDb.games['CustomManual'].manual).toBe(true);
    });

    // 3. Verifies deduplication of manual game records via O(N + M) set lookups
    it('3. deduplicates manual game records against freshly scanned games and duplicate entries', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/GameA': { isDir: true },
            'D:/Games/GameA/Game.exe': { isDir: false, content: 'exe' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'GameA': {
                    manual: true,
                    folderPath: 'D:/Games/GameA',
                    exePath: 'D:/Games/GameA/Game.exe',
                    name: 'Manual Game A'
                },
                'OldGameA': {
                    manual: true,
                    folderPath: 'D:/Games/GameA',
                    exePath: 'D:/Games/GameA/Game.exe',
                    name: 'Duplicate Folder Manual'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].gameKey).toBe('GameA');
        expect(Object.keys(savedDb.games).length).toBe(1);
    });

    // 4. Verifies manual game records residing on inactive library paths (inactivePaths) are unconditionally preserved without disk checks
    it('4. preserves records on inactive library paths unconditionally without physical disk checks', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Active': { isDir: true },
            'D:/Active/ActiveGame': { isDir: true },
            'D:/Active/ActiveGame/Game.exe': { isDir: false, content: 'exe' }
            // 'E:/Offline' is NOT present in virtual filesystem
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Active', 'E:/Offline'] },
            games: {
                'ActiveGame': {
                    folderPath: 'D:/Active/ActiveGame',
                    exePath: 'D:/Active/ActiveGame/Game.exe',
                    name: 'Active Game'
                },
                'OfflineGameKey': {
                    manual: true,
                    folderPath: 'E:/Offline/OfflineGame',
                    exePath: 'E:/Offline/OfflineGame/Launcher.exe',
                    name: 'Offline Preserved Game'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Active', 'E:/Offline'], 'D:/Active'), 'win32');

        expect(result.length).toBe(2);
        expect(savedDb.games['OfflineGameKey']).toBeDefined();
        expect(savedDb.games['OfflineGameKey'].name).toBe('Offline Preserved Game');
    });

    // 5. Verifies manual game records whose paths no longer exist on active mounted library roots are purged
    it('5. purges active-path manual games when missing from physical disk', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true }
            // CustomManual folder is missing from disk
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'DeletedGame': {
                    manual: true,
                    folderPath: 'D:/Games/DeletedGame',
                    exePath: 'D:/Games/DeletedGame/Game.exe',
                    name: 'Deleted Game'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(0);
        expect(savedDb.games['DeletedGame']).toBeUndefined();
        expect(infoSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_PURGE]'),
            expect.objectContaining({ reason: 'missing-from-disk' })
        );
    });

    // 6. Verifies manual game records whose parent library path has been removed from config.libraryPaths are purged
    it('6. purges manual games whose parent library path has been removed from authoritative libraryPaths', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Active': { isDir: true },
            'D:/RemovedRoot/OldManual': { isDir: true },
            'D:/RemovedRoot/OldManual/Game.exe': { isDir: false, content: 'exe' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Active'] }, // D:/RemovedRoot was removed!
            games: {
                'OldManual': {
                    manual: true,
                    folderPath: 'D:/RemovedRoot/OldManual',
                    exePath: 'D:/RemovedRoot/OldManual/Game.exe',
                    name: 'Orphan Manual'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Active']), 'win32');

        expect(result.length).toBe(0);
        expect(savedDb.games['OldManual']).toBeUndefined();
        expect(infoSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_PURGE]'),
            expect.objectContaining({ reason: 'outside-library-roots' })
        );
    });

    // 7. Verifies user-selected manual game exePath and engine are preserved during rescan overlays when binary exists on disk
    it('7. preserves user-selected manual exePath, engine, and platform during rescan overlays', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/default.exe': { isDir: false, content: 'default' },
            'D:/Games/Game1/custom_launcher.exe': { isDir: false, content: 'custom' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'Game1': {
                    manual: true,
                    folderPath: 'D:/Games/Game1',
                    exePath: 'D:/Games/Game1/custom_launcher.exe',
                    engine: 'CustomEngine',
                    platform: 'windows',
                    favorite: true
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].manual).toBe(true);
        expect(result[0].exePath).toBe('D:/Games/Game1/custom_launcher.exe');
        expect(result[0].engine).toBe('CustomEngine');
        expect(result[0].favorite).toBe(true);
    });

    // 8. Verifies cross-platform inactive path evaluation using isSubsumedBy and full resolvedPlatform propagation
    it('8. propagates resolvedPlatform symmetrically across loader and continuity helpers', async () => {
        const { fs, fsSync } = createVirtualFs({
            '/mnt/games': { isDir: true },
            '/mnt/games/linux_game': { isDir: true },
            '/mnt/games/linux_game/game.x86_64': { isDir: false, content: 'elf' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['/mnt/games', '/mnt/offline'] },
            games: {
                'offline_key': {
                    folderPath: '/mnt/offline/sub/game',
                    exePath: '/mnt/offline/sub/game/start.sh',
                    name: 'Offline Linux'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'linux',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['/mnt/games', '/mnt/offline'], '/mnt/games'), 'linux');

        expect(result.length).toBe(2);
        expect(savedDb.games['offline_key']).toBeDefined();
        expect(savedDb.games['linux_game']).toBeDefined();
    });

    // 9. Verifies regular scanned games reconcile cleanly alongside preserved manual games
    it('9. reconciles regular scanned games and preserved manual games in the same scan', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/ScannedGame': { isDir: true },
            'D:/Games/ScannedGame/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/ManualGame': { isDir: true },
            'D:/Games/ManualGame/binary.bin': { isDir: false, content: 'bin' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'ManualGame': {
                    manual: true,
                    folderPath: 'D:/Games/ManualGame',
                    exePath: 'D:/Games/ManualGame/binary.bin',
                    name: 'Manual Game'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(2);
        const keys = result.map((g: any) => g.gameKey).sort();
        expect(keys).toEqual(['ManualGame', 'ScannedGame']);
    });

    // 10. Verifies persistPhase respects latestDb.config.libraryPaths preventing path resurrection
    it('10. respects latestDb.config.libraryPaths preventing resurrection of concurrently deleted paths', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/Game.exe': { isDir: false, content: 'exe' },
            'D:/ConcurrentlyRemoved': { isDir: true },
            'D:/ConcurrentlyRemoved/StaleGame': { isDir: true },
            'D:/ConcurrentlyRemoved/StaleGame/Game.exe': { isDir: false, content: 'exe' }
        });

        let savedDb: any = null;
        // In loadDB call inside persistPhase, the config has had D:/ConcurrentlyRemoved removed!
        let loadCount = 0;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => {
                loadCount++;
                if (loadCount === 1) {
                    return {
                        schemaVersion: 1,
                        config: { libraryPaths: ['D:/Games', 'D:/ConcurrentlyRemoved'] },
                        games: {}
                    };
                }
                // Concurrently updated DB under lock
                return {
                    schemaVersion: 1,
                    config: { libraryPaths: ['D:/Games'] },
                    games: {}
                };
            }),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games', 'D:/ConcurrentlyRemoved']), 'win32');

        expect(savedDb.config.libraryPaths).toEqual(['D:/Games']);
        expect(savedDb.games['StaleGame']).toBeUndefined();
        expect(result.length).toBe(1);
        expect(result[0].gameKey).toBe('Game1');
    });

    // 11. Verifies single atomic persistence of games.json in persistPhase with zero runtime sniffing
    it('11. performs a single atomic persistence call in persistPhase without legacy envelope mutations', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/Game.exe': { isDir: false, content: 'exe' }
        });

        const saveFn = vi.fn(async (_db: any) => {});
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => ({ schemaVersion: 2, config: { libraryPaths: ['D:/Games'] }, games: {} })),
            saveDB: saveFn,
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(saveFn).toHaveBeenCalledTimes(1);
        const persistedPayload = saveFn.mock.calls[0][0];
        expect(persistedPayload.schemaVersion).toBe(2);
        expect(persistedPayload.games).toBeDefined();
    });

    // 12. Verifies Stage 1 stale manual executable fallback
    it('12. falls back to scanned candidate with warning [LOADER][MANUAL_EXE_FALLBACK] when stored manual executable is missing, invalid, or directory', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/scanned.exe': { isDir: false, content: 'scanned' },
            'D:/Games/Game1/SubDir': { isDir: true } // directory, not file!
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'Game1': {
                    manual: true,
                    folderPath: 'D:/Games/Game1',
                    exePath: 'D:/Games/Game1/missing.exe',
                    engine: 'OldEngine',
                    platform: 'linux',
                    favorite: true,
                    playtime: 1500
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].exePath.replace(/\\/g, '/')).toBe('D:/Games/Game1/scanned.exe');
        expect(result[0].manual).toBe(false);
        expect(result[0].favorite).toBe(true);
        expect(result[0].playtime).toBe(1500);

        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_EXE_FALLBACK]'),
            expect.objectContaining({
                gameKey: 'Game1',
                missingExe: 'D:/Games/Game1/missing.exe',
                fallbackExe: expect.stringMatching(/[\\/]scanned\.exe$/)
            })
        );
    });

    // 13. Verifies Stage 2 inactive sweeps prototype pollution defense, string validation, and collision defense
    it('13. guards Stage 2 inactive sweep against prototype pollution, malformed keys, and collisions', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Active': { isDir: true },
            'D:/Active/Game1': { isDir: true },
            'D:/Active/Game1/Game.exe': { isDir: false, content: 'exe' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Active', 'E:/Offline'] },
            games: {
                '__proto__': { folderPath: 'E:/Offline/Pollution' },
                'constructor': { folderPath: 'E:/Offline/Constructor' },
                'bad1': { folderPath: '   ' },
                'bad2': { folderPath: null },
                'Game1': { folderPath: 'E:/Offline/CollidingGame' }, // collides with Stage 1 Game1
                'ValidOffline': { folderPath: 'E:/Offline/ValidGame', name: 'Valid Offline' }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Active', 'E:/Offline'], 'D:/Active'), 'win32');

        expect(savedDb.games['ValidOffline']).toBeDefined();
        // Collision defense: Game1 in nextGames is the scanned game under D:/Active, not E:/Offline!
        expect(savedDb.games['Game1'].folderPath.replace(/\\/g, '/')).toBe('D:/Active/Game1');
        // Unsafe keys are skipped
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][UNSAFE_INACTIVE_KEY]'),
            expect.anything()
        );
    });

    // 14. Verifies total-offline library roots (normalizedConfig.libraryPaths.length > 0 and activePaths.length === 0)
    it('14. preserves offline games via Stage 2 when all library paths are offline (activePaths.length === 0)', async () => {
        const { fs, fsSync } = createVirtualFs({}); // empty host fs, activePaths is []

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['E:/OfflineDrive/Games'] },
            games: {
                'OfflineGame': {
                    folderPath: 'E:/OfflineDrive/Games/GameA',
                    exePath: 'E:/OfflineDrive/Games/GameA/Game.exe',
                    name: 'Offline Game A'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['E:/OfflineDrive/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].name).toBe('Offline Game A');
        expect(savedDb.games['OfflineGame']).toBeDefined();
    });

    // 15. Verifies Stage 4 coordinate validation ordering: corrupt manual game records emit [LOADER][MANUAL_CORRUPT]
    it('15. verifies Stage 4 coordinate validation precedes deduplication and root containment checks', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'CorruptManual1': {
                    manual: true,
                    folderPath: '',
                    exePath: 'D:/Games/Game/Game.exe'
                },
                'CorruptManual2': {
                    manual: true,
                    folderPath: 'D:/Games/Game',
                    exePath: ''
                },
                'CorruptManual3': {
                    manual: true,
                    folderPath: 'D:/Games/\0nullbyte',
                    exePath: 'D:/Games/Game/Game.exe'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_CORRUPT]'),
            expect.objectContaining({ gameKey: 'CorruptManual1' })
        );
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_CORRUPT]'),
            expect.objectContaining({ gameKey: 'CorruptManual2' })
        );
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_CORRUPT]'),
            expect.objectContaining({ gameKey: 'CorruptManual3' })
        );
        // Did not reach MANUAL_PURGE
        expect(infoSpy).not.toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_PURGE]'),
            expect.objectContaining({ gameKey: 'CorruptManual1' })
        );
    });

    // 16. Verifies Stage 1 user-renamed title preservation
    it('16. preserves customName and curated title across rescans', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/GameFolder': { isDir: true },
            'D:/Games/GameFolder/Game.exe': { isDir: false, content: 'exe' }
        });

        let savedDb: any = null;
        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'GameFolder': {
                    name: 'My Curated Title',
                    customName: true
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].name).toBe('My Curated Title');
        expect(result[0].customName).toBe(true);
        expect(savedDb.games['GameFolder'].name).toBe('My Curated Title');
        expect(savedDb.games['GameFolder'].customName).toBe(true);
    });

    // 17. Verifies context.isDegraded?.() === true in loadGamesForConfig
    it('17. bypasses filesystem candidate scanning and persistence when database is degraded at entry', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/GameFolder': { isDir: true },
            'D:/Games/GameFolder/Game.exe': { isDir: false, content: 'exe' }
        });

        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'DegradedCachedGame': {
                    folderPath: 'D:/Games/DegradedCachedGame',
                    name: 'Degraded Cached Game'
                }
            }
        };

        const saveFn = vi.fn(async (_db: any) => {});
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            isDegraded: () => true,
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: saveFn,
            categoryState: { loadCategoryState: vi.fn(async () => ({ assignments: {} })) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].gameKey).toBe('DegradedCachedGame');
        expect(saveFn).not.toHaveBeenCalled();
        expect(fs.readdir).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER] Library database is in DEGRADED state, skipping scan and persistence:'),
            expect.objectContaining({ isDegraded: true })
        );
    });

    // 18. Verifies context.isDegraded?.() === true in persistPhase
    it('18. executes Stages 1-4 but aborts persistence when database enters degraded state prior to persistence', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/Game.exe': { isDir: false, content: 'exe' }
        });

        let degraded = false;
        const saveFn = vi.fn(async (_db: any) => {});
        let loadCount = 0;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            isDegraded: () => degraded,
            loadDB: vi.fn(async () => {
                loadCount++;
                if (loadCount === 2) {
                    degraded = true; // trips degraded state right before persistence
                }
                return {
                    schemaVersion: 1,
                    config: { libraryPaths: ['D:/Games'] },
                    games: {}
                };
            }),
            persistDbDirectly: saveFn,
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(1);
        expect(result[0].gameKey).toBe('Game1');
        expect(saveFn).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER] Persistence aborted: database is in DEGRADED state.'),
            expect.objectContaining({ isDegraded: true })
        );
    });

    // 19. Verifies in-memory virtual filesystem provider adaptFileSystem(fs) is threaded into YumeEngine
    it('19. threads adaptFileSystem into YumeEngine executable inspection and directory size calculation', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/Game.exe': { isDir: false, content: 'exe' }
        });

        const inspectSpy = vi.spyOn(YumeEngine, 'inspectExecutable').mockResolvedValue({
            engine: 'RPGMaker',
            architecture: 'x64'
        } as any);

        const sizeSpy = vi.spyOn(YumeEngine, 'calculateDirectorySize').mockResolvedValue({
            sizeBytes: 12345,
            mtimeMs: 2000,
            fileCount: 1
        });

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => ({ schemaVersion: 1, config: { libraryPaths: ['D:/Games'] }, games: {} })),
            saveDB: vi.fn(async () => {}),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(inspectSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ stat: expect.any(Function), readdir: expect.any(Function) })
        );
        expect(sizeSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ stat: expect.any(Function), readdir: expect.any(Function) })
        );
    });

    // Additional coverage: Snapshot-and-Rollback contract
    it('enforces Snapshot-and-Rollback contract restoring latestDb.games and latestDb.config upon persistence rejection', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/Game1': { isDir: true },
            'D:/Games/Game1/Game.exe': { isDir: false, content: 'exe' }
        });

        const originalGames = { 'Old': { name: 'Old' } };
        const originalConfig = { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games' };
        const dbInstance = {
            schemaVersion: 1,
            config: originalConfig,
            games: originalGames
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            dbFilePath: 'D:/games.json',
            loadDB: vi.fn(async () => dbInstance),
            persistDbDirectly: vi.fn(async () => {
                throw new Error('EACCES: permission denied, write');
            }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await expect(loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32')).rejects.toThrow('EACCES');

        expect(dbInstance.games).toBe(originalGames);
        expect(dbInstance.config).toBe(originalConfig);
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][PERSIST_FAIL]'),
            expect.objectContaining({ dbFilePath: 'D:/games.json' })
        );
    });

    // Additional coverage: Darwin .app bundle directory rejection
    it('rejects .app bundle directories as exePath on Darwin in both Stage 1 and Stage 4', async () => {
        const { fs, fsSync } = createVirtualFs({
            '/Applications/Games': { isDir: true },
            '/Applications/Games/Game1': { isDir: true },
            '/Applications/Games/Game1/Game.app': { isDir: true }, // directory!
            '/Applications/Games/Game1/fallback.sh': { isDir: false, content: 'sh' }
        });

        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['/Applications/Games'] },
            games: {
                'Game1': {
                    manual: true,
                    folderPath: '/Applications/Games/Game1',
                    exePath: '/Applications/Games/Game1/Game.app', // directory!
                    name: 'Directory Exe Game'
                },
                'ManualDirectoryGame': {
                    manual: true,
                    folderPath: '/Applications/Games/Game1',
                    exePath: '/Applications/Games/Game1/Game.app',
                    name: 'Directory Exe Manual'
                }
            }
        };

        let savedDb: any = null;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'darwin',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['/Applications/Games']), 'darwin');

        // Stage 1 falls back to fallback.sh and reverts manual to false
        expect(result[0].manual).toBe(false);
        expect(result[0].exePath.replace(/\\/g, '/')).toBe('/Applications/Games/Game1/fallback.sh');
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_EXE_FALLBACK]'),
            expect.anything()
        );
    });

    // Additional coverage: Stage 4 folder containment purge (escaping executable)
    it('purges manual games whose executable escapes folder boundary with reason executable-escapes-folder', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/FolderA': { isDir: true },
            'C:/Other/Escaped.exe': { isDir: false, content: 'exe' }
        });

        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'EscapedManual': {
                    manual: true,
                    folderPath: 'D:/Games/FolderA',
                    exePath: 'C:/Other/Escaped.exe',
                    name: 'Escaped Manual'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async () => {}),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(0);
        expect(infoSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_PURGE]'),
            expect.objectContaining({ reason: 'executable-escapes-folder' })
        );
    });

    // Additional coverage: Stage 4 root-level executable purge
    it('purges manual games located at library root level with reason root-level-executable', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/RootGame.exe': { isDir: false, content: 'exe' }
        });

        const initialDb = {
            schemaVersion: 1,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'RootManual': {
                    manual: true,
                    folderPath: 'D:/Games',
                    exePath: 'D:/Games/RootGame.exe',
                    name: 'Root Manual'
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async () => {}),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const result = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(result.length).toBe(0);
        expect(infoSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][MANUAL_PURGE]'),
            expect.objectContaining({ reason: 'root-level-executable' })
        );
    });

    it('24. preserves es3Password across standard rescans and moved-folder (moveMigrationMap) rescans while omitting es3Password from GameEntry', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/MovedGroup': { isDir: true },
            'D:/Games/MovedGroup/UnityGame': { isDir: true },
            'D:/Games/MovedGroup/UnityGame/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/ExistingFolder': { isDir: true },
            'D:/Games/ExistingFolder/Existing.exe': { isDir: false, content: 'exe' },
        });

        const initialDb = {
            schemaVersion: 2,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'OldGroup/UnityGame': {
                    folderPath: 'D:/Games/OldGroup/UnityGame',
                    exePath: 'D:/Games/OldGroup/UnityGame/Game.exe',
                    folderName: 'UnityGame',
                    name: 'Moved Game',
                    gameKey: 'OldGroup/UnityGame',
                    relativePath: 'OldGroup/UnityGame',
                    es3Password: '  secret  ',
                },
                'ExistingFolder': {
                    folderPath: 'D:/Games/ExistingFolder',
                    exePath: 'D:/Games/ExistingFolder/Existing.exe',
                    folderName: 'ExistingFolder',
                    name: 'Existing Game',
                    gameKey: 'ExistingFolder',
                    relativePath: 'ExistingFolder',
                    es3Password: 'existing-secret',
                },
            },
        };

        const saveFn = vi.fn(async (_db: any) => {});
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: saveFn,
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) },
        };

        const games = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(saveFn).toHaveBeenCalledTimes(1);
        const persistedPayload = saveFn.mock.calls[0][0];
        expect(persistedPayload.games['MovedGroup/UnityGame'].es3Password).toBe('secret');
        expect(persistedPayload.games['ExistingFolder'].es3Password).toBe('existing-secret');

        for (const entry of games) {
            expect('es3Password' in entry).toBe(false);
            expect(entry.es3Password).toBeUndefined();
            if (entry.primaryInstance) {
                expect('es3Password' in entry.primaryInstance).toBe(false);
            }
            if (Array.isArray(entry.instances)) {
                for (const inst of entry.instances) {
                    expect('es3Password' in inst).toBe(false);
                }
            }
        }
    });

    it('25. retains all stored games untouched when active root readdir fails with EACCES/EBUSY/EIO', async () => {
        for (const code of ['EACCES', 'EBUSY', 'EIO']) {
            const { fs, fsSync } = createVirtualFs({
                'C:/Users/Alice/Games': { isDir: true },
            });
            fs.readdir = vi.fn(async () => {
                throw Object.assign(new Error(`${code}: root unreadable`), { code });
            });

            const initialDb = {
                schemaVersion: 3,
                config: { libraryPaths: ['C:/Users/Alice/Games'] },
                games: {
                    'GameA': {
                        folderPath: 'C:/Users/Alice/Games/GameA',
                        exePath: 'C:/Users/Alice/Games/GameA/Game.exe',
                        folderName: 'GameA',
                        name: 'Game A',
                        playtime: 1200,
                        lastPlayed: 5000,
                        favorite: true,
                        gameKey: 'GameA',
                        relativePath: 'GameA',
                    }
                },
                archivedGames: {}
            };

            let savedDb: any = null;
            const context = {
                fs,
                fsSync,
                targetPlatform: 'win32',
                loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
                saveDB: vi.fn(async (db: any) => { savedDb = db; }),
                categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
            };

            const games = await loadGamesForConfig(context, makeConfig(['C:/Users/Alice/Games']), 'win32');
            expect(games).toHaveLength(1);
            expect(games[0].playtime).toBe(1200);
            expect(savedDb.games['GameA']).toBeDefined();
            expect(Object.keys(savedDb.archivedGames)).toHaveLength(0);
            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining('[LOADER][SCAN_IO_ERROR]'),
                expect.objectContaining({
                    libraryPath: '<USER_DIR>/Games',
                    hadRootError: true,
                    unreadableDirs: ['<USER_DIR>/Games']
                })
            );
        }
    });

    it('26. retains games under unreadable nested wrapper subdir (Game/bin EACCES) and stat-failed candidates, sanitizing warning logs', async () => {
        const { fs, fsSync } = createVirtualFs({
            'C:/Users/Bob/Games': { isDir: true },
            'C:/Users/Bob/Games/WrappedGame': { isDir: true },
            'C:/Users/Bob/Games/WrappedGame/bin': { isDir: true },
            'C:/Users/Bob/Games/StatFailGame': { isDir: true },
            'C:/Users/Bob/Games/StatFailGame/Game.exe': { isDir: false, content: 'exe' },
        });

        const origReaddir = fs.readdir;
        fs.readdir = vi.fn(async (dir: string, opts?: any) => {
            if (dir.replace(/\\/g, '/').endsWith('/WrappedGame/bin')) {
                throw Object.assign(new Error('EACCES: C:/Users/Bob/Games/WrappedGame/bin'), { code: 'EACCES' });
            }
            return origReaddir(dir, opts);
        });

        const origStat = fs.stat;
        fs.stat = vi.fn(async (p: string) => {
            if (p.replace(/\\/g, '/').endsWith('/StatFailGame')) {
                throw Object.assign(new Error('EIO: C:/Users/Bob/Games/StatFailGame'), { code: 'EIO' });
            }
            return origStat(p);
        });

        const initialDb = {
            schemaVersion: 3,
            config: { libraryPaths: ['C:/Users/Bob/Games'] },
            games: {
                'WrappedGame': {
                    folderPath: 'C:/Users/Bob/Games/WrappedGame',
                    exePath: 'C:/Users/Bob/Games/WrappedGame/bin/Game.exe',
                    folderName: 'WrappedGame',
                    name: 'Wrapped Game',
                    playtime: 300,
                    gameKey: 'WrappedGame',
                    relativePath: 'WrappedGame',
                },
                'StatFailGame': {
                    folderPath: 'C:/Users/Bob/Games/StatFailGame',
                    exePath: 'C:/Users/Bob/Games/StatFailGame/Game.exe',
                    folderName: 'StatFailGame',
                    name: 'Stat Fail Game',
                    playtime: 400,
                    gameKey: 'StatFailGame',
                    relativePath: 'StatFailGame',
                }
            },
            archivedGames: {}
        };

        let savedDb: any = null;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => JSON.parse(JSON.stringify(initialDb))),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const games = await loadGamesForConfig(context, makeConfig(['C:/Users/Bob/Games']), 'win32');
        expect(games).toHaveLength(2);
        expect(savedDb.games['WrappedGame']).toBeDefined();
        expect(savedDb.games['StatFailGame']).toBeDefined();
        expect(Object.keys(savedDb.archivedGames)).toHaveLength(0);
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][STAT_FAIL]'),
            expect.objectContaining({
                folderPath: expect.stringMatching(/^<USER_DIR>[\\/]Games[\\/]StatFailGame$/),
                errorChain: expect.arrayContaining([
                    expect.objectContaining({
                        message: expect.stringContaining('<USER_DIR>/Games/StatFailGame')
                    })
                ])
            })
        );
    });

    it('27. sanitizes <USER_DIR> and emits errorChain in CATEGORY_LOAD_FAIL, TITLE_RESOLVE, ENGINE_INSPECT, and DIR_SIZE warnings', async () => {
        const { fs, fsSync } = createVirtualFs({
            'C:/Users/Charlie/Games': { isDir: true },
            'C:/Users/Charlie/Games/MyGame': { isDir: true },
            'C:/Users/Charlie/Games/MyGame/Game.exe': { isDir: false, content: 'exe' },
        });

        vi.spyOn(titleResolver, 'resolveGameTitle').mockRejectedValueOnce(new Error('title fail C:/Users/Charlie/Games/MyGame'));
        vi.spyOn(YumeEngine, 'inspectExecutable').mockRejectedValueOnce(new Error('inspect fail C:/Users/Charlie/Games/MyGame/Game.exe'));
        vi.spyOn(YumeEngine, 'calculateDirectorySize').mockRejectedValueOnce(new Error('size fail C:/Users/Charlie/Games/MyGame'));

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => ({ schemaVersion: 3, config: { libraryPaths: ['C:/Users/Charlie/Games'] }, games: {}, archivedGames: {} })),
            saveDB: vi.fn(async () => {}),
            categoryState: {
                loadCategoryState: vi.fn(async () => {
                    throw new Error('cat fail C:/Users/Charlie/AppData/cat.json');
                })
            }
        };

        await loadGamesForConfig(context, makeConfig(['C:/Users/Charlie/Games']), 'win32');

        const findWarn = (tag: string) => warnSpy.mock.calls.find((c: any[]) => String(c[0]).includes(tag))?.[1];

        const catWarn = findWarn('[LOADER][CATEGORY_LOAD_FAIL]');
        expect(catWarn.errorChain[0].message).toContain('<USER_DIR>');
        expect(catWarn.error).toBeUndefined();

        const titleWarn = findWarn('[LOADER][TITLE_RESOLVE]');
        expect(titleWarn.exePath).toContain('<USER_DIR>');
        expect(titleWarn.folderPath).toContain('<USER_DIR>');
        expect(titleWarn.errorChain[0].message).toContain('<USER_DIR>');
        expect(titleWarn.error).toBeUndefined();

        const inspectWarn = findWarn('[LOADER][ENGINE_INSPECT]');
        expect(inspectWarn.exePath).toContain('<USER_DIR>');
        expect(inspectWarn.errorChain[0].message).toContain('<USER_DIR>');
        expect(inspectWarn.error).toBeUndefined();

        const dirSizeWarn = findWarn('[LOADER][DIR_SIZE]');
        expect(dirSizeWarn.folderPath).toContain('<USER_DIR>');
        expect(dirSizeWarn.errorChain[0].message).toContain('<USER_DIR>');
        expect(dirSizeWarn.error).toBeUndefined();
    });

    it('28. soft-archives missing games (quarantined exe / lowered maxDepth) and restores full metadata including runnerConfig when they reappear', async () => {
        const files: Record<string, any> = {
            'D:/Games': { isDir: true },
            'D:/Games/Sub': { isDir: true },
            'D:/Games/Sub/Alpha': { isDir: true },
            'D:/Games/Sub/Alpha/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/CopyA': { isDir: true },
            'D:/Games/CopyA/TwinGame.exe': { isDir: false, content: 'exe' },
        };

        let exePresent = true;
        const { fs, fsSync } = createVirtualFs(files);
        const origReaddir = fs.readdir;
        fs.readdir = vi.fn(async (dir: string, opts?: any) => {
            const list = await origReaddir(dir, opts);
            if (!exePresent && dir.replace(/\\/g, '/').endsWith('/Sub/Alpha')) {
                return (list as any[]).filter((e: any) => (typeof e === 'string' ? e : e.name) !== 'Game.exe');
            }
            return list;
        });

        let dbState: any = {
            schemaVersion: 3,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'Sub/Alpha': {
                    folderPath: 'D:/Games/Sub/Alpha',
                    exePath: 'D:/Games/Sub/Alpha/Game.exe',
                    folderName: 'Alpha',
                    name: 'Custom Alpha',
                    customName: true,
                    favorite: true,
                    playtime: 7200,
                    lastPlayed: 99999,
                    es3Password: 'pw-123',
                    saveFolderOverride: 'D:/Saves/Alpha',
                    runnerConfig: { localeEmulator: true, profile: 'ja-JP' },
                    gameKey: 'Sub/Alpha',
                    relativePath: 'Sub/Alpha',
                },
                'CopyA': {
                    folderPath: 'D:/Games/CopyA',
                    exePath: 'D:/Games/CopyA/TwinGame.exe',
                    folderName: 'TwinGame v1.0',
                    name: 'Copy A',
                    gameKey: 'CopyA',
                    relativePath: 'CopyA',
                }
            },
            archivedGames: {
                'ArchivedCopyB': {
                    folderPath: 'D:/Games/OldTwinFolder',
                    exePath: 'D:/Games/OldTwinFolder/TwinGame.exe',
                    folderName: 'TwinGame v1.0',
                    name: 'Copy B Custom',
                    customName: true,
                    playtime: 500,
                    lastPlayed: 12345,
                    runnerConfig: { customArg: '--copy-b' },
                    archivedAt: 1000,
                    archiveReason: 'missing-on-scan',
                    archivedFromKey: 'ArchivedCopyB',
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => dbState),
            saveDB: vi.fn(async (db: any) => { dbState = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        // Scan 1: Alpha's exe quarantined -> archived, hidden from active grid
        exePresent = false;
        const activeAfterMissing = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');
        expect(activeAfterMissing.some((g: any) => g.gameKey === 'Sub/Alpha')).toBe(false);
        expect(dbState.games['Sub/Alpha']).toBeUndefined();
        expect(dbState.archivedGames['Sub/Alpha']).toBeDefined();
        expect(dbState.archivedGames['Sub/Alpha'].archiveReason).toBe('missing-on-scan');
        expect(dbState.archivedGames['Sub/Alpha'].runnerConfig).toEqual({ localeEmulator: true, profile: 'ja-JP' });

        // Scan 2: Alpha's exe restored AND Copy B reappears at renamed path while Copy A is active
        exePresent = true;
        files['D:/Games/TwinGame v1.0'] = { isDir: true };
        files['D:/Games/TwinGame v1.0/TwinGame.exe'] = { isDir: false, content: 'exe' };
        const { fs: fs2, fsSync: fsSync2 } = createVirtualFs(files);
        context.fs = fs2;
        context.fsSync = fsSync2;

        const activeAfterRestore = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');
        const restoredAlpha = activeAfterRestore.find((g: any) => g.gameKey === 'Sub/Alpha');
        expect(restoredAlpha).toBeDefined();
        expect(restoredAlpha.name).toBe('Custom Alpha');
        expect(restoredAlpha.playtime).toBe(7200);
        expect(restoredAlpha.lastPlayed).toBe(99999);
        expect(restoredAlpha.favorite).toBe(true);
        expect(dbState.games['Sub/Alpha'].es3Password).toBe('pw-123');
        expect(dbState.games['Sub/Alpha'].saveFolderOverride).toBe('D:/Saves/Alpha');
        expect(dbState.games['Sub/Alpha'].runnerConfig).toEqual({ localeEmulator: true, profile: 'ja-JP' });
        expect(dbState.games['Sub/Alpha'].archivedAt).toBeUndefined();
        expect(dbState.games['Sub/Alpha'].archiveReason).toBeUndefined();
        expect(dbState.games['Sub/Alpha'].archivedFromKey).toBeUndefined();
        expect(dbState.archivedGames['Sub/Alpha']).toBeUndefined();

        // Copy B restored from archive despite Copy A being active with same continuity signature
        expect(dbState.games['TwinGame v1.0']).toBeDefined();
        expect(dbState.games['TwinGame v1.0'].playtime).toBe(500);
        expect(dbState.games['TwinGame v1.0'].runnerConfig).toEqual({ customArg: '--copy-b' });
        expect(dbState.archivedGames['ArchivedCopyB']).toBeUndefined();
    });

    it('29. matches Japanese, Vietnamese, and Chinese folder renames/versions without RJ codes (single scan & archive/restore) plus NFD/NFC & length bounds', async () => {
        // NFD vs NFC and length boundaries unit checks
        expect(normalizeComparableText('Trò Chơi Việt'.normalize('NFD'))).toBe(normalizeComparableText('Trò Chơi Việt'.normalize('NFC')));
        expect(normalizeComparableText('ゲーム'.normalize('NFD'))).toBe(normalizeComparableText('ゲーム'.normalize('NFC')));

        expect(buildContinuitySignature({ folderName: '魔法', exePath: 'D:/Games/魔法/game.exe' })).toBe('folder:魔法|exe:game');
        expect(buildContinuitySignature({ folderName: '魔', exePath: 'D:/Games/魔/game.exe' })).toBeNull();
        expect(buildContinuitySignature({ folderName: 'Abc', exePath: 'D:/Games/Abc/game.exe' })).toBeNull();

        // Negative ambiguity: two archivedGames with identical signature should not false-match
        const ambiguousMap = buildArchiveRestoreMap({
            candidates: [{ folderPath: 'D:/Games/魔法少女 v1.2', exePath: 'D:/Games/魔法少女 v1.2/Game.exe' }],
            archivedGames: {
                'A1': { folderPath: 'D:/Games/魔法少女 v1.0', exePath: 'D:/Games/魔法少女 v1.0/Game.exe', folderName: '魔法少女 v1.0', archivedAt: 1, archiveReason: 'missing-on-scan', archivedFromKey: 'A1' } as any,
                'A2': { folderPath: 'D:/Games/魔法少女 v1.1', exePath: 'D:/Games/魔法少女 v1.1/Game.exe', folderName: '魔法少女 v1.1', archivedAt: 2, archiveReason: 'missing-on-scan', archivedFromKey: 'A2' } as any,
            },
            targetPlatform: 'win32'
        });
        expect(ambiguousMap.size).toBe(0);

        // Single-scan moveMigrationMap + Archive/restore across scans for JP/VN/CJK
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/魔法少女 v1.1': { isDir: true },
            'D:/Games/魔法少女 v1.1/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/Trò Chơi Việt v2.0': { isDir: true },
            'D:/Games/Trò Chơi Việt v2.0/Viet.exe': { isDir: false, content: 'exe' },
            'D:/Games/魔法': { isDir: true },
            'D:/Games/魔法/Magic.exe': { isDir: false, content: 'exe' },
        });

        let dbState: any = {
            schemaVersion: 3,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                '魔法少女 v1.0': {
                    folderPath: 'D:/Games/魔法少女 v1.0',
                    exePath: 'D:/Games/魔法少女 v1.0/Game.exe',
                    folderName: '魔法少女 v1.0',
                    name: 'Mahou Shoujo',
                    customName: true,
                    playtime: 900,
                    gameKey: '魔法少女 v1.0',
                    relativePath: '魔法少女 v1.0',
                }
            },
            archivedGames: {
                'Trò Chơi Việt v1.0': {
                    folderPath: 'D:/Games/Trò Chơi Việt v1.0',
                    exePath: 'D:/Games/Trò Chơi Việt v1.0/Viet.exe',
                    folderName: 'Trò Chơi Việt v1.0'.normalize('NFD'),
                    name: 'VN Game',
                    customName: true,
                    playtime: 1500,
                    archivedAt: 1000,
                    archiveReason: 'missing-on-scan',
                    archivedFromKey: 'Trò Chơi Việt v1.0',
                },
                '魔法_old': {
                    folderPath: 'D:/Games/魔法_old',
                    exePath: 'D:/Games/魔法_old/Magic.exe',
                    folderName: '魔法',
                    name: '2-Char CJK',
                    customName: true,
                    playtime: 250,
                    archivedAt: 1000,
                    archiveReason: 'missing-on-scan',
                    archivedFromKey: '魔法_old',
                }
            }
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => dbState),
            saveDB: vi.fn(async (db: any) => { dbState = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');
        expect(dbState.games['魔法少女 v1.1'].playtime).toBe(900);
        expect(dbState.games['Trò Chơi Việt v2.0'].playtime).toBe(1500);
        expect(dbState.games['魔法'].playtime).toBe(250);
        expect(Object.keys(dbState.archivedGames)).toHaveLength(0);
    });

    it('30. defends against prototype-pollution keys, handles toString folder safely, and retains re-keyed manual games without false archival', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/toString': { isDir: true },
            'D:/Games/toString/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/ManualDir': { isDir: true },
            'D:/Games/ManualDir/Custom.exe': { isDir: false, content: 'exe' },
        });

        const pollutedGames = JSON.parse('{"__proto__":{"polluted":true,"folderPath":"D:/Games/Evil"},"constructor":{"folderPath":"D:/Games/Evil2"},"prototype":{"folderPath":"D:/Games/Evil3"}}');
        pollutedGames['legacy-manual-key'] = {
            manual: true,
            folderPath: 'D:/Games/ManualDir',
            exePath: 'D:/Games/ManualDir/Custom.exe',
            folderName: 'ManualDir',
            name: 'Manual Game',
            playtime: 600,
            gameKey: 'legacy-manual-key',
            relativePath: 'legacy-manual-key',
        };
        const pollutedArchived = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"folderPath":"D:/Games/Evil2"}}');
        pollutedArchived['toString'] = {
            folderPath: 'D:/Games/toString',
            exePath: 'D:/Games/toString/Game.exe',
            folderName: 'toString',
            name: 'ToString Restored',
            customName: true,
            playtime: 888,
            archivedAt: 1000,
            archiveReason: 'missing-on-scan',
            archivedFromKey: 'toString',
        };

        let dbState: any = {
            schemaVersion: 3,
            config: { libraryPaths: ['D:/Games'] },
            games: pollutedGames,
            archivedGames: pollutedArchived
        };

        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => dbState),
            saveDB: vi.fn(async (db: any) => { dbState = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        expect(Object.getPrototypeOf(dbState.games)).toBe(Object.prototype);
        expect(({} as any).polluted).toBeUndefined();
        expect(dbState.games['toString'].playtime).toBe(888);
        expect(dbState.games['ManualDir'].playtime).toBe(600);
        expect(dbState.archivedGames['legacy-manual-key']).toBeUndefined();
        expect(Object.keys(dbState.archivedGames)).toHaveLength(0);
    });

    it('31. merges concurrent in-flight mutations via sourceGameKey and preserves archivedGames playtime/rollback on persist failure', async () => {
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/GroupB': { isDir: true },
            'D:/Games/GroupB/MyGame': { isDir: true },
            'D:/Games/GroupB/MyGame/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/RestoredFromArchive': { isDir: true },
            'D:/Games/RestoredFromArchive/Arc.exe': { isDir: false, content: 'exe' },
        });

        let loadCount = 0;
        const initialDb = {
            schemaVersion: 3,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                'GroupA/MyGame': {
                    folderPath: 'D:/Games/GroupA/MyGame',
                    exePath: 'D:/Games/GroupA/MyGame/Game.exe',
                    folderName: 'MyGame',
                    name: 'Old Name',
                    playtime: 100,
                    gameKey: 'GroupA/MyGame',
                    relativePath: 'GroupA/MyGame',
                }
            },
            archivedGames: {
                'RestoredFromArchive': {
                    folderPath: 'D:/Games/RestoredFromArchive',
                    exePath: 'D:/Games/RestoredFromArchive/Arc.exe',
                    folderName: 'RestoredFromArchive',
                    name: 'Archived Name',
                    playtime: 200,
                    lastPlayed: 1000,
                    archivedAt: 500,
                    archiveReason: 'missing-on-scan',
                    archivedFromKey: 'RestoredFromArchive',
                }
            }
        };

        const concurrentDb = JSON.parse(JSON.stringify(initialDb));
        concurrentDb.games['GroupA/MyGame'].name = 'Concurrent Rename';
        concurrentDb.games['GroupA/MyGame'].customName = true;
        concurrentDb.games['GroupA/MyGame'].playtime = 350;
        concurrentDb.archivedGames['RestoredFromArchive'].playtime = 950;
        concurrentDb.archivedGames['RestoredFromArchive'].lastPlayed = 7777;

        let savedDb: any = null;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => {
                loadCount++;
                return loadCount === 1 ? JSON.parse(JSON.stringify(initialDb)) : concurrentDb;
            }),
            saveDB: vi.fn(async (db: any) => { savedDb = db; }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');
        expect(savedDb.games['GroupB/MyGame'].name).toBe('Concurrent Rename');
        expect(savedDb.games['GroupB/MyGame'].playtime).toBe(350);
        expect(savedDb.games['RestoredFromArchive'].playtime).toBe(950);
        expect(savedDb.games['RestoredFromArchive'].lastPlayed).toBe(7777);
        expect(savedDb.games['RestoredFromArchive'].archivedAt).toBeUndefined();

        // Snapshot-and-Rollback for archivedGames when persistDbDirectly throws
        const originalGames = { 'MissingGame': { folderPath: 'D:/Games/MissingGame', exePath: 'D:/Games/MissingGame/M.exe', name: 'Missing' } };
        const originalConfig = { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games' };
        const originalArchived = { 'PreExisting': { name: 'PreExisting' } };
        const rollbackDb = {
            schemaVersion: 3,
            config: originalConfig,
            games: originalGames,
            archivedGames: originalArchived
        };
        const rollbackContext = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            dbFilePath: 'C:/Users/Alice/games.json',
            loadDB: vi.fn(async () => rollbackDb),
            persistDbDirectly: vi.fn(async () => {
                throw new Error('EACCES: C:/Users/Alice/games.json');
            }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        await expect(loadGamesForConfig(rollbackContext, makeConfig(['D:/Games']), 'win32')).rejects.toThrow('EACCES');
        expect(rollbackDb.games).toBe(originalGames);
        expect(rollbackDb.config).toBe(originalConfig);
        expect(rollbackDb.archivedGames).toBe(originalArchived);
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('[LOADER][PERSIST_FAIL]'),
            expect.objectContaining({
                dbFilePath: '<USER_DIR>/games.json',
                errorChain: expect.any(Array)
            })
        );
    });

    it('preserves normalized addons on rescan, does not resurrect addons pruned while scan is in flight, and does not leak prevArchive.addons on Stage 5 soft-archive', async () => {
        // (a) Concurrent prune during scan must NOT resurrect scannedRecord.addons in Stage 1 persistPhase
        const { fs, fsSync } = createVirtualFs({
            'D:/Games': { isDir: true },
            'D:/Games/PrunedInFlight': { isDir: true },
            'D:/Games/PrunedInFlight/Game.exe': { isDir: false, content: 'exe' },
            'D:/Games/KeptAddonGame': { isDir: true },
            'D:/Games/KeptAddonGame/Game.exe': { isDir: false, content: 'exe' }
        });

        const preScanDb = {
            schemaVersion: 3,
            config: { libraryPaths: ['D:/Games'] },
            games: {
                PrunedInFlight: {
                    folderPath: 'D:/Games/PrunedInFlight',
                    exePath: 'D:/Games/PrunedInFlight/Game.exe',
                    name: 'Pruned In Flight',
                    addons: [{ addonId: 'xunity-translator', enabled: true }]
                },
                KeptAddonGame: {
                    folderPath: 'D:/Games/KeptAddonGame',
                    exePath: 'D:/Games/KeptAddonGame/Game.exe',
                    name: 'Kept Addon Game',
                    addons: [
                        { addonId: 'bg-focus', enabled: true, settings: { fps: 60, bad: Number.NaN } },
                        { addonId: '   ', enabled: true }
                    ]
                },
                MissingActiveGame: {
                    folderPath: 'D:/Games/MissingActiveGame',
                    exePath: 'D:/Games/MissingActiveGame/Missing.exe',
                    name: 'Missing Active Game'
                    // Note: 'addons' intentionally omitted (last add-on was removed)
                }
            },
            archivedGames: {
                MissingActiveGame: {
                    folderPath: 'D:/Games/MissingActiveGame',
                    exePath: 'D:/Games/MissingActiveGame/Missing.exe',
                    name: 'Missing Active Game',
                    archivedAt: 500,
                    archiveReason: 'missing-on-scan',
                    archivedFromKey: 'MissingActiveGame',
                    addons: [{ addonId: 'stale-archived-addon', enabled: true }]
                }
            }
        };

        // While scan is in flight, PrunedInFlight has its addons property deleted in latestDb
        const postPruneDb: any = JSON.parse(JSON.stringify(preScanDb));
        delete postPruneDb.games.PrunedInFlight.addons;
        // Restore NaN on KeptAddonGame to verify Stage 1 latest normalization too
        postPruneDb.games.KeptAddonGame.addons = [
            { addonId: 'bg-focus', enabled: true, settings: { fps: 60, bad: Number.NaN } },
            { addonId: '   ', enabled: true }
        ];

        let loadCalls = 0;
        let savedDb: any = null;
        const context = {
            fs,
            fsSync,
            targetPlatform: 'win32',
            loadDB: vi.fn(async () => {
                loadCalls++;
                return loadCalls === 1 ? preScanDb : postPruneDb;
            }),
            saveDB: vi.fn(async (db: any) => {
                savedDb = db;
            }),
            categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
        };

        const logicalGames = await loadGamesForConfig(context, makeConfig(['D:/Games']), 'win32');

        // (a) Stage 1: PrunedInFlight must NOT resurrect addons
        expect('addons' in savedDb.games.PrunedInFlight).toBe(false);
        const prunedLogical = logicalGames.find((g) => g.gameKey === 'PrunedInFlight');
        expect(prunedLogical?.addons).toBeUndefined();

        // KeptAddonGame preserves normalized addons
        expect(savedDb.games.KeptAddonGame.addons).toEqual([
            { addonId: 'bg-focus', enabled: true, settings: { fps: 60 } }
        ]);
        const keptLogical = logicalGames.find((g) => g.gameKey === 'KeptAddonGame');
        expect(keptLogical?.addons).toEqual([
            { addonId: 'bg-focus', enabled: true, settings: { fps: 60 } }
        ]);

        // (b) Stage 5: MissingActiveGame soft-archived over prevArchive with stale addons must NOT resurrect prevArchive.addons
        expect(savedDb.archivedGames.MissingActiveGame).toBeDefined();
        expect('addons' in savedDb.archivedGames.MissingActiveGame).toBe(false);
    });
});
