// @ts-ignore
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    renameGame,
    toggleRunInBackground,
    toggleAutoTranslate,
    setSaveFolderOverride,
    addPlaytime
} from './actions';
import { buildLogicalGames, normalizeGameRecord } from './continuity';
import { createLibraryState } from './index';

describe('LibraryState Actions - Logical Group Parity, Degraded Guards & Rollback', () => {
    let mockDb: any;
    let mockContext: any;
    let warnSpy: any;
    let errorSpy: any;

    beforeEach(() => {
        mockDb = {
            schemaVersion: 3,
            config: { libraryPaths: ['/lib1', '/lib2'] },
            games: {
                'inst-a': {
                    gameKey: 'inst-a',
                    name: 'Original Title',
                    customName: false,
                    folderPath: '/lib1/RJ123456_Game',
                    folderName: 'RJ123456_Game',
                    exePath: '/lib1/RJ123456_Game/Game.exe',
                    lastPlayed: 1000,
                    playtime: 5000,
                    runInBackground: false,
                    autoTranslate: false
                },
                'inst-b': {
                    gameKey: 'inst-b',
                    name: 'Original Title',
                    customName: false,
                    folderPath: '/lib2/RJ123456_Game_v2',
                    folderName: 'RJ123456_Game_v2',
                    exePath: '/lib2/RJ123456_Game_v2/Game.exe',
                    lastPlayed: 500,
                    playtime: 1000,
                    runInBackground: false,
                    autoTranslate: false
                }
            },
            archivedGames: {},
            committedSessionIds: []
        };

        mockContext = {
            isDegraded: vi.fn(() => false),
            loadDB: vi.fn(async () => mockDb),
            saveDB: vi.fn(async (db: any) => {
                mockDb = db;
            }),
            persistDbDirectly: vi.fn(async (db: any) => {
                mockDb = db;
            })
        };

        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete (Object.prototype as any).name;
        delete (Object.prototype as any).customName;
        delete (Object.prototype as any).runInBackground;
        delete (Object.prototype as any).autoTranslate;
        delete (Object.prototype as any).saveFolderOverride;
        delete (Object.prototype as any).playtime;
    });

    describe('Multi-instance logical group propagation', () => {
        it('renameGame updates all instances in logical group so launching sibling preserves custom name', async () => {
            const ok = await renameGame(mockContext, 'inst-a', 'Custom Title');
            expect(ok).toBe(true);
            expect(mockDb.games['inst-a'].name).toBe('Custom Title');
            expect(mockDb.games['inst-a'].customName).toBe(true);
            expect(mockDb.games['inst-b'].name).toBe('Custom Title');
            expect(mockDb.games['inst-b'].customName).toBe(true);

            // Simulate launching Instance B so its lastPlayed becomes newer than Instance A
            mockDb.games['inst-b'].lastPlayed = 2000;
            const normalized = Object.entries(mockDb.games).map(([k, r]) => normalizeGameRecord(k, r));
            const logical = buildLogicalGames(normalized);
            expect(logical).toHaveLength(1);
            expect(logical[0].gameKey).toBe('inst-b');
            expect(logical[0].name).toBe('Custom Title');
            expect(logical[0].customName).toBe(true);
        });

        it('toggleRunInBackground propagates across all instances of a logical group', async () => {
            const res1 = await toggleRunInBackground(mockContext, 'inst-a');
            expect(res1).toBe(true);
            expect(mockDb.games['inst-a'].runInBackground).toBe(true);
            expect(mockDb.games['inst-b'].runInBackground).toBe(true);

            // Mixed state (group aggregate true -> toggles to false)
            mockDb.games['inst-b'].runInBackground = false;
            const res2 = await toggleRunInBackground(mockContext, 'game:id:RJ123456');
            expect(res2).toBe(false);
            expect(mockDb.games['inst-a'].runInBackground).toBe(false);
            expect(mockDb.games['inst-b'].runInBackground).toBe(false);
        });

        it('toggleAutoTranslate propagates across all instances of a logical group', async () => {
            const res1 = await toggleAutoTranslate(mockContext, 'inst-b');
            expect(res1).toBe(true);
            expect(mockDb.games['inst-a'].autoTranslate).toBe(true);
            expect(mockDb.games['inst-b'].autoTranslate).toBe(true);

            const res2 = await toggleAutoTranslate(mockContext, 'game:id:RJ123456');
            expect(res2).toBe(false);
            expect(mockDb.games['inst-a'].autoTranslate).toBe(false);
            expect(mockDb.games['inst-b'].autoTranslate).toBe(false);
        });
    });

    describe('Degraded state guards', () => {
        it('rejects all mutators pre-loadDB when isDegraded() is true', async () => {
            mockContext.isDegraded.mockReturnValue(true);

            await expect(renameGame(mockContext, 'inst-a', 'X')).rejects.toThrow('Database is in degraded state');
            await expect(toggleRunInBackground(mockContext, 'inst-a')).rejects.toThrow('Database is in degraded state');
            await expect(toggleAutoTranslate(mockContext, 'inst-a')).rejects.toThrow('Database is in degraded state');
            await expect(setSaveFolderOverride(mockContext, 'inst-a', '/saves')).rejects.toThrow('Database is in degraded state');
            await expect(addPlaytime(mockContext, 'inst-a', 1000)).rejects.toThrow('Database is in degraded state');

            expect(mockContext.loadDB).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledTimes(5);
        });

        it('rejects all mutators post-loadDB when loadDB triggers degraded state', async () => {
            let loaded = false;
            mockContext.loadDB.mockImplementation(async () => {
                loaded = true;
                return mockDb;
            });
            mockContext.isDegraded.mockImplementation(() => loaded);

            await expect(renameGame(mockContext, 'inst-a', 'X')).rejects.toThrow('Database is in degraded state');
            loaded = false;
            await expect(toggleRunInBackground(mockContext, 'inst-a')).rejects.toThrow('Database is in degraded state');
            loaded = false;
            await expect(toggleAutoTranslate(mockContext, 'inst-a')).rejects.toThrow('Database is in degraded state');
            loaded = false;
            await expect(setSaveFolderOverride(mockContext, 'inst-a', '/saves')).rejects.toThrow('Database is in degraded state');
            loaded = false;
            await expect(addPlaytime(mockContext, 'inst-a', 1000)).rejects.toThrow('Database is in degraded state');

            expect(mockContext.persistDbDirectly).not.toHaveBeenCalled();
        });
    });

    describe('Prototype & missing key contracts', () => {
        it('blocks prototype, empty, and missing keys with exact return contracts', async () => {
            for (const badKey of ['__proto__', 'constructor', 'prototype', '', '   ', 'missing-key']) {
                expect(await renameGame(mockContext, badKey, 'X')).toBe(false);
                expect(await toggleRunInBackground(mockContext, badKey)).toBe(false);
                expect(await toggleAutoTranslate(mockContext, badKey)).toBe(false);
                expect(await setSaveFolderOverride(mockContext, badKey, '/saves')).toBeNull();
                expect(await addPlaytime(mockContext, badKey, 1000)).toBeUndefined();
            }

            expect((Object.prototype as any).name).toBeUndefined();
            expect((Object.prototype as any).runInBackground).toBeUndefined();
            expect((Object.prototype as any).autoTranslate).toBeUndefined();
            expect((Object.prototype as any).saveFolderOverride).toBeUndefined();
            expect((Object.prototype as any).playtime).toBeUndefined();
            expect(mockContext.persistDbDirectly).not.toHaveBeenCalled();
        });
    });

    describe('addPlaytime numeric sanitization', () => {
        it('sanitizes Infinity, NaN, and negative durationMs so playtime remains finite and unchanged', async () => {
            await addPlaytime(mockContext, 'inst-a', Infinity);
            expect(mockDb.games['inst-a'].playtime).toBe(5000);

            await addPlaytime(mockContext, 'inst-a', Number.NaN);
            expect(mockDb.games['inst-a'].playtime).toBe(5000);

            await addPlaytime(mockContext, 'inst-a', -2500);
            expect(mockDb.games['inst-a'].playtime).toBe(5000);

            mockDb.games['inst-a'].playtime = Number.NaN;
            await addPlaytime(mockContext, 'inst-a', 250);
            expect(mockDb.games['inst-a'].playtime).toBe(250);
        });
    });

    describe('Persistence failure rollback & sanitized logging', () => {
        it('rolls back renameGame across all siblings on persistence failure', async () => {
            mockContext.persistDbDirectly.mockRejectedValueOnce(new Error('Disk full'));
            await expect(renameGame(mockContext, 'inst-a', 'Failed Rename')).rejects.toThrow('Disk full');

            expect(mockDb.games['inst-a'].name).toBe('Original Title');
            expect(mockDb.games['inst-a'].customName).toBe(false);
            expect(mockDb.games['inst-b'].name).toBe('Original Title');
            expect(mockDb.games['inst-b'].customName).toBe(false);
            expect(errorSpy).toHaveBeenCalledWith(
                '[LIBRARY_STATE][RENAME_GAME] Failed to persist mutation:',
                expect.objectContaining({
                    gameKey: 'inst-a',
                    errorChain: expect.arrayContaining([expect.objectContaining({ message: 'Disk full' })])
                })
            );
        });

        it('rolls back toggleRunInBackground and toggleAutoTranslate across all siblings on persistence failure', async () => {
            mockContext.persistDbDirectly.mockRejectedValueOnce(new Error('Disk full'));
            await expect(toggleRunInBackground(mockContext, 'inst-a')).rejects.toThrow('Disk full');
            expect(mockDb.games['inst-a'].runInBackground).toBe(false);
            expect(mockDb.games['inst-b'].runInBackground).toBe(false);

            mockContext.persistDbDirectly.mockRejectedValueOnce(new Error('Disk full'));
            await expect(toggleAutoTranslate(mockContext, 'inst-a')).rejects.toThrow('Disk full');
            expect(mockDb.games['inst-a'].autoTranslate).toBe(false);
            expect(mockDb.games['inst-b'].autoTranslate).toBe(false);
        });

        it('rolls back setSaveFolderOverride and addPlaytime on persistence failure and sanitizes folderPath', async () => {
            mockContext.persistDbDirectly.mockRejectedValueOnce(new Error('Disk full'));
            await expect(
                setSaveFolderOverride(mockContext, 'inst-a', 'C:\\Users\\Alice\\Saves')
            ).rejects.toThrow('Disk full');
            expect(Object.prototype.hasOwnProperty.call(mockDb.games['inst-a'], 'saveFolderOverride')).toBe(false);
            expect(errorSpy).toHaveBeenCalledWith(
                '[LIBRARY_STATE][SET_SAVE_FOLDER_OVERRIDE] Failed to persist mutation:',
                expect.objectContaining({
                    gameKey: 'inst-a',
                    folderPath: '<USER_DIR>\\Saves',
                    errorChain: expect.arrayContaining([expect.objectContaining({ message: 'Disk full' })])
                })
            );

            mockContext.persistDbDirectly.mockRejectedValueOnce(new Error('Disk full'));
            await expect(addPlaytime(mockContext, 'inst-a', 1200)).rejects.toThrow('Disk full');
            expect(mockDb.games['inst-a'].playtime).toBe(5000);
        });
    });

    describe('createLibraryState serializedQueue integration', () => {
        it('serializes toggleAutoTranslate through serializedQueue with concurrent mutations', async () => {
            let activeWrites = 0;
            let maxConcurrentWrites = 0;
            const state = createLibraryState({
                categoryState: null,
                defaultGamesDir: '/lib1',
                dialog: null,
                fs: null,
                fsSync: null,
                dbFilePath: '',
                loadDB: vi.fn(async () => mockDb),
                saveDB: vi.fn(async (db: any) => {
                    activeWrites++;
                    maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
                    await new Promise((r) => setTimeout(r, 10));
                    mockDb = db;
                    activeWrites--;
                })
            });

            await Promise.all([
                state.toggleAutoTranslate('inst-a'),
                state.renameGame('inst-a', 'Queued Name'),
                state.toggleRunInBackground('inst-a')
            ]);

            expect(maxConcurrentWrites).toBe(1);
            expect(mockDb.games['inst-a'].autoTranslate).toBe(true);
            expect(mockDb.games['inst-b'].autoTranslate).toBe(true);
            expect(mockDb.games['inst-a'].name).toBe('Queued Name');
            expect(mockDb.games['inst-b'].name).toBe('Queued Name');
            expect(mockDb.games['inst-a'].runInBackground).toBe(true);
            expect(mockDb.games['inst-b'].runInBackground).toBe(true);
        });
    });
});
