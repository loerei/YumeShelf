/// <reference types="node" />
import { describe, it, expect, vi } from 'vitest';
import {
    createLibraryState,
    normalizeGameAddons,
    setGameAddonConfig,
    removeGameAddonConfig,
    pruneAddonFromAllGames,
    CURRENT_SCHEMA_VERSION
} from './index';
import { buildArchiveRestoreMap, buildLogicalGames, normalizeGameRecord } from './continuity';
import { normalizePathForComparison } from './scanner';
import { loadGamesForConfig } from './loader';

function makeVirtualFs(files: Record<string, { isDir?: boolean; content?: string }>) {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const entries = new Map<string, { isDir?: boolean; content?: string }>();
    for (const [k, v] of Object.entries(files)) {
        entries.set(norm(k), v);
    }
    const exists = (p: string) => {
        const np = norm(p);
        if (entries.has(np)) return true;
        for (const k of entries.keys()) {
            if (k.startsWith(`${np}/`)) return true;
        }
        return false;
    };
    const getEntry = (p: string) => {
        const np = norm(p);
        if (entries.has(np)) return entries.get(np)!;
        if (exists(np)) return { isDir: true };
        return null;
    };
    return {
        fs: {
            stat: vi.fn(async (p: string) => {
                const e = getEntry(p);
                if (!e) {
                    const err: any = new Error(`ENOENT: ${p}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                return {
                    isFile: () => !e.isDir,
                    isDirectory: () => Boolean(e.isDir),
                    mtimeMs: 1000,
                    birthtimeMs: 1000,
                    size: e.content ? e.content.length : 0
                };
            }),
            readdir: vi.fn(async (dir: string, opts?: any) => {
                const ndir = norm(dir);
                const prefix = `${ndir}/`;
                const names = new Set<string>();
                const dirents: any[] = [];
                for (const [k, v] of entries.entries()) {
                    if (k.startsWith(prefix) && k !== ndir) {
                        const rest = k.slice(prefix.length);
                        const seg = rest.split('/')[0];
                        if (!names.has(seg)) {
                            names.add(seg);
                            const isDir = rest.includes('/') || Boolean(v.isDir);
                            dirents.push({
                                name: seg,
                                isFile: () => !isDir,
                                isDirectory: () => isDir
                            });
                        }
                    }
                }
                return opts?.withFileTypes ? dirents : Array.from(names);
            }),
            readFile: vi.fn(async (p: string) => {
                const e = getEntry(p);
                if (!e || e.isDir) {
                    const err: any = new Error(`ENOENT: ${p}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                return Buffer.from(e.content || '');
            }),
            exists: vi.fn(async (p: string) => exists(p))
        },
        fsSync: {
            existsSync: vi.fn((p: string) => exists(p)),
            statSync: vi.fn((p: string, opts?: any) => {
                const e = getEntry(p);
                if (!e) {
                    if (opts?.throwIfNoEntry === false) return undefined;
                    const err: any = new Error(`ENOENT: ${p}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                return {
                    isFile: () => !e.isDir,
                    isDirectory: () => Boolean(e.isDir),
                    mtimeMs: 1000,
                    birthtimeMs: 1000,
                    size: e.content ? e.content.length : 0
                };
            })
        }
    };
}

describe('game.addons persistence, normalization & uninstall pruning (Ticket 01)', () => {
    describe('normalizeGameAddons', () => {
        it('drops non-arrays, empty results, whitespace-only/polluted addonIds, non-plain-object settings, and non-finite numbers while preserving 0/-1/finite floats', () => {
            expect(normalizeGameAddons(undefined)).toBeUndefined();
            expect(normalizeGameAddons(null)).toBeUndefined();
            expect(normalizeGameAddons({})).toBeUndefined();
            expect(normalizeGameAddons([])).toBeUndefined();

            const pollutedSettings = JSON.parse(
                '{"__proto__":"evil","constructor":"bad","prototype":"bad","zero":0,"neg":-1,"flt":1.5,"label":"ok","flag":false,"nested":{"a":1},"arr":[1]}'
            );
            pollutedSettings.nanVal = Number.NaN;
            pollutedSettings.infVal = Number.POSITIVE_INFINITY;
            pollutedSettings.negInfVal = Number.NEGATIVE_INFINITY;

            const raw = [
                null,
                'not-an-object',
                { addonId: '', enabled: true },
                { addonId: '   ', enabled: true },
                { addonId: '__proto__', enabled: true },
                { addonId: 'constructor', enabled: true },
                { addonId: 'prototype', enabled: true },
                { addonId: 'missing-enabled' },
                { addonId: 'addon-alpha', enabled: true, settings: pollutedSettings },
                // Duplicate addonId should be ignored in favor of first entry
                { addonId: 'addon-alpha', enabled: false, settings: { zero: 99 } },
                // Non-plain-object settings should be dropped without dropping the valid entry
                { addonId: 'addon-array-settings', enabled: false, settings: ['a'] },
                { addonId: 'addon-null-settings', enabled: true, settings: null }
            ];

            const normalized = normalizeGameAddons(raw);
            expect(normalized).toEqual([
                {
                    addonId: 'addon-alpha',
                    enabled: true,
                    settings: {
                        zero: 0,
                        neg: -1,
                        flt: 1.5,
                        label: 'ok',
                        flag: false
                    }
                },
                {
                    addonId: 'addon-array-settings',
                    enabled: false
                },
                {
                    addonId: 'addon-null-settings',
                    enabled: true
                }
            ]);
            expect(({} as any).polluted).toBeUndefined();
        });

        it('normalizes and deduplicates addons across normalizeGameRecord and buildLogicalGames without leaking invalid entries', () => {
            const rec1 = normalizeGameRecord('FolderA/RJ123456', {
                folderPath: 'D:/Games/FolderA/RJ123456',
                exePath: 'D:/Games/FolderA/RJ123456/Game.exe',
                lastPlayed: 5000,
                addons: [
                    { addonId: 'xunity', enabled: false, settings: { lang: 'en', bad: Number.NaN } },
                    { addonId: '   ', enabled: true }
                ]
            });
            const rec2 = normalizeGameRecord('FolderB/RJ123456', {
                folderPath: 'D:/Games/FolderB/RJ123456',
                exePath: 'D:/Games/FolderB/RJ123456/Game.exe',
                lastPlayed: 1000,
                addons: [
                    { addonId: 'xunity', enabled: true, settings: { lang: 'ja' } },
                    { addonId: 'bg-hook', enabled: true }
                ]
            });

            const logical = buildLogicalGames([rec2, rec1]);
            expect(logical).toHaveLength(1);
            // Primary record (rec1, higher lastPlayed) wins for 'xunity', while 'bg-hook' from sibling is retained
            expect(logical[0].addons).toEqual([
                { addonId: 'xunity', enabled: false, settings: { lang: 'en' } },
                { addonId: 'bg-hook', enabled: true }
            ]);
        });
    });

    describe('createLibraryState addon actions, serialization & rollback', () => {
        it('persists setGameAddonConfig and removeGameAddonConfig across logical groups, returns updated GameAddonConfig[], deletes addons property on last removal, and preserves autoTranslate/runInBackground', async () => {
            const dbState: any = {
                schemaVersion: CURRENT_SCHEMA_VERSION,
                config: { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games', maxDepth: 5, autoLaunch: false, minimizeToTray: false },
                games: {
                    'DupA/RJ999888': {
                        folderPath: 'D:/Games/DupA/RJ999888',
                        exePath: 'D:/Games/DupA/RJ999888/Game.exe',
                        autoTranslate: true,
                        runInBackground: true
                    },
                    'DupB/RJ999888': {
                        folderPath: 'D:/Games/DupB/RJ999888',
                        exePath: 'D:/Games/DupB/RJ999888/Game.exe',
                        autoTranslate: true,
                        runInBackground: true
                    }
                },
                archivedGames: {},
                committedSessionIds: []
            };

            const saveDB = vi.fn(async () => {});
            const state = createLibraryState({
                categoryState: null,
                defaultGamesDir: 'D:/Games',
                dialog: null,
                fs: {},
                fsSync: {},
                dbFilePath: '',
                targetPlatform: 'win32',
                loadDB: async () => dbState,
                saveDB
            });

            const res1 = await state.setGameAddonConfig('DupA/RJ999888', {
                addonId: 'bepinex-shim',
                enabled: true,
                settings: { targetFps: 60, overlay: false, tag: 'stable' }
            });
            expect(res1).toEqual([
                {
                    addonId: 'bepinex-shim',
                    enabled: true,
                    settings: { targetFps: 60, overlay: false, tag: 'stable' }
                }
            ]);
            expect(dbState.games['DupA/RJ999888'].addons).toEqual(res1);
            expect(dbState.games['DupB/RJ999888'].addons).toEqual(res1);

            // Concurrent serialized mutations through createLibraryState serializedQueue
            const [res2, res3] = await Promise.all([
                state.setGameAddonConfig('game:id:RJ999888', {
                    addonId: 'companion-ocr',
                    enabled: true
                }),
                state.setGameAddonConfig('DupB/RJ999888', {
                    addonId: 'bepinex-shim',
                    enabled: false,
                    settings: { targetFps: 120 }
                })
            ]);

            expect(res2).toHaveLength(2);
            expect(res3).toEqual([
                {
                    addonId: 'bepinex-shim',
                    enabled: false,
                    settings: { targetFps: 120 }
                },
                {
                    addonId: 'companion-ocr',
                    enabled: true
                }
            ]);

            const afterFirstRemove = await state.removeGameAddonConfig('DupA/RJ999888', 'bepinex-shim');
            expect(afterFirstRemove).toEqual([{ addonId: 'companion-ocr', enabled: true }]);

            const afterLastRemove = await state.removeGameAddonConfig('DupA/RJ999888', 'companion-ocr');
            expect(afterLastRemove).toEqual([]);
            expect('addons' in dbState.games['DupA/RJ999888']).toBe(false);
            expect('addons' in dbState.games['DupB/RJ999888']).toBe(false);

            // Legacy flags must remain strictly untouched
            expect(dbState.games['DupA/RJ999888'].autoTranslate).toBe(true);
            expect(dbState.games['DupA/RJ999888'].runInBackground).toBe(true);
            expect(dbState.games['DupB/RJ999888'].autoTranslate).toBe(true);
            expect(dbState.games['DupB/RJ999888'].runInBackground).toBe(true);
        });

        it('rejects polluted keys, whitespace-only addonIds, array settings, and NaN/Infinity write payloads without invoking persistFn', async () => {
            const dbState: any = {
                schemaVersion: CURRENT_SCHEMA_VERSION,
                config: { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games', maxDepth: 5, autoLaunch: false, minimizeToTray: false },
                games: {
                    Game1: {
                        folderPath: 'D:/Games/Game1',
                        exePath: 'D:/Games/Game1/Game.exe'
                    }
                },
                archivedGames: {},
                committedSessionIds: []
            };

            const persistFn = vi.fn(async () => {});
            const state = createLibraryState({
                categoryState: null,
                defaultGamesDir: 'D:/Games',
                dialog: null,
                fs: {},
                fsSync: {},
                dbFilePath: '',
                targetPlatform: 'win32',
                loadDB: async () => dbState,
                saveDB: persistFn
            });

            const pollutedSettingsProto = JSON.parse('{"__proto__":"polluted"}');
            const invalidSetCalls: Array<[string, any]> = [
                ['__proto__', { addonId: 'valid-addon', enabled: true }],
                ['constructor', { addonId: 'valid-addon', enabled: true }],
                ['prototype', { addonId: 'valid-addon', enabled: true }],
                ['Game1', { addonId: '__proto__', enabled: true }],
                ['Game1', { addonId: 'constructor', enabled: true }],
                ['Game1', { addonId: 'prototype', enabled: true }],
                ['Game1', { addonId: '   ', enabled: true }],
                ['Game1', { addonId: 'valid-addon', enabled: 'yes' }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: ['a'] }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: null }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: pollutedSettingsProto }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: { constructor: 'bad' } }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: { prototype: 'bad' } }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: { badNan: Number.NaN } }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: { badInf: Number.POSITIVE_INFINITY } }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: { badNegInf: Number.NEGATIVE_INFINITY } }],
                ['Game1', { addonId: 'valid-addon', enabled: true, settings: { nested: { a: 1 } } }]
            ];

            for (const [gameKey, payload] of invalidSetCalls) {
                await expect(state.setGameAddonConfig(gameKey, payload)).rejects.toThrow();
            }

            await expect(state.removeGameAddonConfig('Game1', '__proto__')).rejects.toThrow();
            await expect(state.removeGameAddonConfig('Game1', '   ')).rejects.toThrow();
            await expect(state.removeGameAddonConfig('__proto__', 'valid-addon')).rejects.toThrow();

            await expect(state.pruneAddonFromAllGames('__proto__')).rejects.toThrow();
            await expect(state.pruneAddonFromAllGames('constructor')).rejects.toThrow();
            await expect(state.pruneAddonFromAllGames('prototype')).rejects.toThrow();
            await expect(state.pruneAddonFromAllGames('   ')).rejects.toThrow();

            expect(persistFn).not.toHaveBeenCalled();
            expect('addons' in dbState.games.Game1).toBe(false);
        });

        it('rolls back in-memory db.games and db.archivedGames mutations when persistFn throws', async () => {
            const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const dbState: any = {
                    schemaVersion: CURRENT_SCHEMA_VERSION,
                    config: { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games', maxDepth: 5, autoLaunch: false, minimizeToTray: false },
                    games: {
                        GameA: {
                            folderPath: 'D:/Games/GameA',
                            exePath: 'D:/Games/GameA/Game.exe',
                            addons: [{ addonId: 'existing-addon', enabled: true, settings: { retries: 2 } }]
                        },
                        GameNoAddons: {
                            folderPath: 'D:/Games/GameNoAddons',
                            exePath: 'D:/Games/GameNoAddons/Game.exe'
                        }
                    },
                    archivedGames: {
                        ArchivedA: {
                            folderPath: 'D:/Games/ArchivedA',
                            exePath: 'D:/Games/ArchivedA/Game.exe',
                            archivedAt: 100,
                            archiveReason: 'missing-on-scan',
                            archivedFromKey: 'ArchivedA',
                            addons: [{ addonId: 'existing-addon', enabled: false }]
                        }
                    },
                    committedSessionIds: []
                };

                const context = {
                    loadDB: async () => dbState,
                    persistDbDirectly: async () => {
                        throw new Error('ENOSPC: disk full');
                    },
                    isDegraded: () => false
                };

                await expect(
                    setGameAddonConfig(context, 'GameNoAddons', { addonId: 'new-addon', enabled: true })
                ).rejects.toThrow('ENOSPC');
                expect('addons' in dbState.games.GameNoAddons).toBe(false);

                await expect(
                    setGameAddonConfig(context, 'GameA', { addonId: 'existing-addon', enabled: false, settings: { retries: 9 } })
                ).rejects.toThrow('ENOSPC');
                expect(dbState.games.GameA.addons).toEqual([
                    { addonId: 'existing-addon', enabled: true, settings: { retries: 2 } }
                ]);

                await expect(removeGameAddonConfig(context, 'GameA', 'existing-addon')).rejects.toThrow('ENOSPC');
                expect(dbState.games.GameA.addons).toEqual([
                    { addonId: 'existing-addon', enabled: true, settings: { retries: 2 } }
                ]);

                await expect(pruneAddonFromAllGames(context, 'existing-addon')).rejects.toThrow('ENOSPC');
                expect(dbState.games.GameA.addons).toEqual([
                    { addonId: 'existing-addon', enabled: true, settings: { retries: 2 } }
                ]);
                expect(dbState.archivedGames.ArchivedA.addons).toEqual([
                    { addonId: 'existing-addon', enabled: false }
                ]);
            } finally {
                consoleErrorSpy.mockRestore();
            }
        });

        it('prunes uninstalled addonId across db.games and db.archivedGames, skips persistFn when prunedCount === 0, enforces assertNotDegraded, and prevents buildArchiveRestoreMap resurrection', async () => {
            const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const dbState: any = {
                    schemaVersion: CURRENT_SCHEMA_VERSION,
                    config: { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games', maxDepth: 5, autoLaunch: false, minimizeToTray: false },
                    games: {
                        GameSingle: {
                            folderPath: 'D:/Games/GameSingle',
                            exePath: 'D:/Games/GameSingle/Game.exe',
                            autoTranslate: true,
                            runInBackground: false,
                            addons: [{ addonId: 'uninstalled-addon', enabled: true }]
                        },
                        GameMulti: {
                            folderPath: 'D:/Games/GameMulti',
                            exePath: 'D:/Games/GameMulti/Game.exe',
                            addons: [
                                { addonId: 'uninstalled-addon', enabled: true },
                                { addonId: 'kept-addon', enabled: true, settings: { mode: 'fast' } }
                            ]
                        }
                    },
                    archivedGames: {
                        ArchivedSingle: {
                            folderPath: 'D:/Games/RJ555666',
                            exePath: 'D:/Games/RJ555666/Game.exe',
                            folderName: 'RJ555666',
                            archivedAt: 1000,
                            archiveReason: 'missing-on-scan',
                            archivedFromKey: 'ArchivedSingle',
                            autoTranslate: true,
                            addons: [{ addonId: 'uninstalled-addon', enabled: true }]
                        }
                    },
                    committedSessionIds: []
                };

                let degraded = false;
                const persistFn = vi.fn(async () => {});
                const state = createLibraryState({
                    categoryState: null,
                    defaultGamesDir: 'D:/Games',
                    dialog: null,
                    fs: {},
                    fsSync: {},
                    dbFilePath: '',
                    targetPlatform: 'win32',
                    loadDB: async () => dbState,
                    saveDB: persistFn
                });

                // Skipping persistFn when prunedCount === 0
                await state.pruneAddonFromAllGames('never-used-addon');
                expect(persistFn).not.toHaveBeenCalled();

                // Pruning across db.games and db.archivedGames
                await state.pruneAddonFromAllGames('uninstalled-addon');
                expect(persistFn).toHaveBeenCalledTimes(1);
                expect('addons' in dbState.games.GameSingle).toBe(false);
                expect(dbState.games.GameSingle.autoTranslate).toBe(true);
                expect(dbState.games.GameMulti.addons).toEqual([
                    { addonId: 'kept-addon', enabled: true, settings: { mode: 'fast' } }
                ]);
                expect('addons' in dbState.archivedGames.ArchivedSingle).toBe(false);

                // Verify buildArchiveRestoreMap and future rescan do NOT resurrect pruned addon
                const restoreMap = buildArchiveRestoreMap({
                    candidates: [{ folderPath: 'D:/Games/Moved_RJ555666', exePath: 'D:/Games/Moved_RJ555666/Game.exe' }],
                    archivedGames: dbState.archivedGames,
                    targetPlatform: 'win32'
                });
                const restoredEntry = restoreMap.get(normalizePathForComparison('D:/Games/Moved_RJ555666', 'win32'));
                expect(restoredEntry).toBeDefined();
                expect('addons' in restoredEntry!.record).toBe(false);

                const { fs, fsSync } = makeVirtualFs({
                    'D:/Games': { isDir: true },
                    'D:/Games/RJ555666': { isDir: true },
                    'D:/Games/RJ555666/Game.exe': { content: 'exe' }
                });
                const scannedGames = await loadGamesForConfig(
                    {
                        fs,
                        fsSync,
                        targetPlatform: 'win32',
                        loadDB: async () => dbState,
                        saveDB: persistFn,
                        categoryState: { loadCategoryState: async () => ({ assignments: {} }) }
                    },
                    dbState.config,
                    'win32'
                );
                const restoredLogical = scannedGames.find((g) => g.gameKey === 'RJ555666');
                expect(restoredLogical).toBeDefined();
                expect(restoredLogical.addons).toBeUndefined();
                expect('addons' in dbState.games.RJ555666).toBe(false);

                // Degraded state guard
                degraded = true;
                await expect(
                    pruneAddonFromAllGames(
                        {
                            loadDB: async () => dbState,
                            saveDB: persistFn,
                            isDegraded: () => degraded
                        },
                        'kept-addon'
                    )
                ).rejects.toThrow('Database is in degraded state');
            } finally {
                consoleWarnSpy.mockRestore();
            }
        });

        it('preserves normalized addons when addManualGameCore updates an existing game record', async () => {
            const { fs, fsSync } = makeVirtualFs({
                'D:/Games': { isDir: true },
                'D:/Games/ManualGame': { isDir: true },
                'D:/Games/ManualGame/CustomLauncher.exe': { content: 'MZ-stub' }
            });
            const dbState: any = {
                schemaVersion: CURRENT_SCHEMA_VERSION,
                config: { libraryPaths: ['D:/Games'], libraryPath: 'D:/Games', maxDepth: 5, autoLaunch: false, minimizeToTray: false },
                games: {
                    ManualGame: {
                        folderPath: 'D:/Games/ManualGame',
                        exePath: 'D:/Games/ManualGame/Old.exe',
                        addons: [
                            { addonId: 'preserved-addon', enabled: true, settings: { fps: 144, bad: Number.NaN } },
                            { addonId: '   ', enabled: true }
                        ]
                    }
                },
                archivedGames: {},
                committedSessionIds: []
            };

            const state = createLibraryState({
                categoryState: null,
                defaultGamesDir: 'D:/Games',
                dialog: null,
                fs,
                fsSync,
                dbFilePath: '',
                targetPlatform: 'win32',
                loadDB: async () => dbState,
                saveDB: async () => {}
            });

            const res = await state.addManualGameCore('D:/Games/ManualGame/CustomLauncher.exe', {
                targetPlatform: 'win32'
            });
            expect(res.ok).toBe(true);
            expect(dbState.games.ManualGame.addons).toEqual([
                { addonId: 'preserved-addon', enabled: true, settings: { fps: 144 } }
            ]);
            expect(res.game?.addons).toEqual([
                { addonId: 'preserved-addon', enabled: true, settings: { fps: 144 } }
            ]);
        });
    });
});
