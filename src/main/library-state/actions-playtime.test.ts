/// <reference types="node" />
// @ts-ignore
import { describe, it, expect, vi } from 'vitest';
import { finalizeTrackedSession } from './actions';
import { MAX_COMMITTED_SESSION_IDS } from './migrations';
import { buildLogicalGameId } from './continuity';

function makeContext(db: Record<string, any>, overrides: Record<string, any> = {}) {
    return {
        targetPlatform: 'win32',
        loadDB: async () => db,
        saveDB: async () => {},
        persistDbDirectly: async () => {},
        isDegraded: () => false,
        ...overrides,
    };
}

describe('finalizeTrackedSession', () => {
    it('deduplicates committedSessionIds and enforces MAX_COMMITTED_SESSION_IDS FIFO ring-buffer eviction', async () => {
        const seededIds = Array.from({ length: MAX_COMMITTED_SESSION_IDS }, (_, i) => {
            const num = String(i + 1).padStart(3, '0');
            return `sess-${num}`;
        });
        const db: Record<string, any> = {
            schemaVersion: 3,
            games: {
                'game-1': {
                    gameKey: 'game-1',
                    name: 'Test Game',
                    exePath: 'C:\\Games\\Test\\game.exe',
                    playtime: 1000,
                    lastPlayed: 500,
                },
            },
            archivedGames: {},
            committedSessionIds: seededIds,
        };
        const ctx = makeContext(db);

        const first = await finalizeTrackedSession(ctx, 'game-1', 2500, 9000, 'C:\\Games\\Test\\game.exe', 'sess-201');
        expect(first).toEqual({ committed: true, targetKey: 'game-1', targetBucket: 'games' });
        expect(db.games['game-1'].playtime).toBe(3500);
        expect(db.games['game-1'].lastPlayed).toBe(9000);
        expect(db.committedSessionIds.length).toBe(MAX_COMMITTED_SESSION_IDS);
        expect(db.committedSessionIds[0]).toBe('sess-002');
        expect(db.committedSessionIds[MAX_COMMITTED_SESSION_IDS - 1]).toBe('sess-201');

        const dupNew = await finalizeTrackedSession(ctx, 'game-1', 2500, 9500, 'C:\\Games\\Test\\game.exe', 'sess-201');
        expect(dupNew).toEqual({ committed: false, alreadyCommitted: true });
        expect(db.games['game-1'].playtime).toBe(3500);

        const dupRetained = await finalizeTrackedSession(ctx, 'game-1', 2500, 9600, 'C:\\Games\\Test\\game.exe', 'sess-002');
        expect(dupRetained).toEqual({ committed: false, alreadyCommitted: true });
        expect(db.games['game-1'].playtime).toBe(3500);
    });

    it('sanitizes non-finite, zero, and negative durationMs and endedAt boundaries', async () => {
        const db: Record<string, any> = {
            schemaVersion: 3,
            games: {
                'game-1': {
                    gameKey: 'game-1',
                    name: 'Test Game',
                    exePath: 'C:\\Games\\Test\\game.exe',
                    playtime: 2000,
                    lastPlayed: 5000,
                },
            },
            archivedGames: {},
            committedSessionIds: [],
        };
        const ctx = makeContext(db);

        for (const badDuration of [0, -500, Number.POSITIVE_INFINITY, Number.NaN]) {
            const res = await finalizeTrackedSession(ctx, 'game-1', badDuration, 1000);
            expect(res.committed).toBe(true);
            expect(db.games['game-1'].playtime).toBe(2000);
            expect(db.games['game-1'].lastPlayed).toBe(5000);
        }

        for (const badEndedAt of [Number.NaN, Number.POSITIVE_INFINITY]) {
            db.games['game-1'].lastPlayed = 0;
            const res = await finalizeTrackedSession(ctx, 'game-1', 100, badEndedAt);
            expect(res.committed).toBe(true);
            expect(Number.isFinite(db.games['game-1'].lastPlayed)).toBe(true);
            expect(db.games['game-1'].lastPlayed).toBeGreaterThan(0);
        }
    });

    it('rejects DANGEROUS_KEYS in gameKey and ignores prototype-pollution keys in games/archivedGames', async () => {
        const games = JSON.parse('{"__proto__":{"playtime":100},"constructor":{"playtime":100},"prototype":{"playtime":100},"safe":{"name":"Safe","exePath":"C:\\\\Games\\\\Safe\\\\game.exe","playtime":500,"lastPlayed":100}}');
        const archivedGames = JSON.parse('{"__proto__":{"playtime":100},"constructor":{"playtime":100},"prototype":{"playtime":100}}');
        const db: Record<string, any> = {
            schemaVersion: 3,
            games,
            archivedGames,
            committedSessionIds: [],
        };
        const persistSpy = vi.fn(async () => {});
        const ctx = makeContext(db, { persistDbDirectly: persistSpy, saveDB: persistSpy });

        for (const dangerous of ['__proto__', 'constructor', 'prototype', '', '   ']) {
            const res = await finalizeTrackedSession(ctx, dangerous, 5000, 9999);
            expect(res).toEqual({ committed: false, reason: 'game-not-found' });
        }
        expect(persistSpy).not.toHaveBeenCalled();
        expect(Object.getPrototypeOf(db.games)).toBe(Object.prototype);
        expect((({} as any).polluted)).toBeUndefined();
    });

    it('rolls back playtime, lastPlayed, and committedSessionIds when persistence fails', async () => {
        const db: Record<string, any> = {
            schemaVersion: 3,
            games: {
                'game-1': {
                    gameKey: 'game-1',
                    name: 'Test Game',
                    exePath: 'C:\\Games\\Test\\game.exe',
                    playtime: 4000,
                    lastPlayed: 8000,
                },
            },
            archivedGames: {},
            committedSessionIds: ['sess-prev'],
        };
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const failingPersist = vi.fn(async () => {
            throw new Error('disk full');
        });
        const ctx = makeContext(db, { persistDbDirectly: failingPersist, saveDB: failingPersist });

        await expect(
            finalizeTrackedSession(ctx, 'game-1', 1500, 12000, 'C:\\Games\\Test\\game.exe', 'sess-fail')
        ).rejects.toThrow('disk full');

        expect(db.games['game-1'].playtime).toBe(4000);
        expect(db.games['game-1'].lastPlayed).toBe(8000);
        expect(db.committedSessionIds).toEqual(['sess-prev']);
        errSpy.mockRestore();
    });

    it('aborts with Database is in degraded state on both pre-loadDB and post-loadDB degraded checks', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const persistSpy = vi.fn(async () => {});
        const loadSpy = vi.fn(async () => ({
            schemaVersion: 3,
            games: { 'game-1': { playtime: 100, lastPlayed: 100 } },
            archivedGames: {},
            committedSessionIds: [],
        }));

        // Pre-loadDB degraded
        const preCtx = makeContext({}, {
            isDegraded: () => true,
            loadDB: loadSpy,
            persistDbDirectly: persistSpy,
            saveDB: persistSpy,
        });
        await expect(finalizeTrackedSession(preCtx, 'game-1', 1000, 2000)).rejects.toThrow('Database is in degraded state');
        expect(loadSpy).not.toHaveBeenCalled();
        expect(persistSpy).not.toHaveBeenCalled();

        // Post-loadDB degraded (loadDB flips degraded to true)
        let degraded = false;
        const dbAfterLoad = {
            schemaVersion: 3,
            games: { 'game-1': { playtime: 100, lastPlayed: 100 } },
            archivedGames: {},
            committedSessionIds: [],
        };
        const postCtx = makeContext(dbAfterLoad, {
            isDegraded: () => degraded,
            loadDB: async () => {
                degraded = true;
                return dbAfterLoad;
            },
            persistDbDirectly: persistSpy,
            saveDB: persistSpy,
        });
        await expect(finalizeTrackedSession(postCtx, 'game-1', 1000, 2000)).rejects.toThrow('Database is in degraded state');
        expect(persistSpy).not.toHaveBeenCalled();
        expect(dbAfterLoad.games['game-1'].playtime).toBe(100);
        warnSpy.mockRestore();
    });

    it('resolves targets across 4-tier priority order and db.archivedGames on win32 and linux', async () => {
        // Win32: case- and slash-insensitive key and exePath matching, plus archive fallback & logicalGameId
        const winLogicalRecordA = {
            gameKey: 'C:\\Games\\RJ999999_v1',
            name: 'RJ999999 Game',
            folderPath: 'C:\\Games\\RJ999999_v1',
            exePath: 'C:\\Games\\RJ999999_v1\\Game.exe',
            playtime: 100,
            lastPlayed: 10,
        };
        const winLogicalRecordB = {
            gameKey: 'C:\\Games\\RJ999999_v2',
            name: 'RJ999999 Game',
            folderPath: 'C:\\Games\\RJ999999_v2',
            exePath: 'C:\\Games\\RJ999999_v2\\Game.exe',
            playtime: 200,
            lastPlayed: 20,
        };
        const logicalId = buildLogicalGameId(winLogicalRecordB);

        const winDb: Record<string, any> = {
            schemaVersion: 3,
            games: {
                'C:\\Games\\ExactGame': {
                    gameKey: 'C:\\Games\\ExactGame',
                    exePath: 'C:\\Games\\ExactGame\\game.exe',
                    playtime: 0,
                    lastPlayed: 0,
                },
                'C:\\Games\\MovedKey': {
                    gameKey: 'C:\\Games\\MovedKey',
                    exePath: 'C:\\Games\\MovedTarget\\play.exe',
                    playtime: 0,
                    lastPlayed: 0,
                },
                [winLogicalRecordA.gameKey]: winLogicalRecordA,
                [winLogicalRecordB.gameKey]: winLogicalRecordB,
            },
            archivedGames: {
                'C:\\Games\\ArchivedOnly': {
                    gameKey: 'C:\\Games\\ArchivedOnly',
                    exePath: 'C:\\Games\\ArchivedOnly\\game.exe',
                    playtime: 500,
                    lastPlayed: 50,
                    archivedAt: 100,
                    archiveReason: 'missing-on-scan',
                    archivedFromKey: 'C:\\Games\\ArchivedOnly',
                },
            },
            committedSessionIds: [],
        };
        const winCtx = makeContext(winDb, { targetPlatform: 'win32' });

        // Tier 1: Exact own key
        expect(await finalizeTrackedSession(winCtx, 'C:\\Games\\ExactGame', 100, 1000)).toEqual({
            committed: true,
            targetKey: 'C:\\Games\\ExactGame',
            targetBucket: 'games',
        });

        // Tier 2: Normalized key (case/slash difference on win32)
        expect(await finalizeTrackedSession(winCtx, 'c:/games/exactgame', 200, 2000)).toEqual({
            committed: true,
            targetKey: 'C:\\Games\\ExactGame',
            targetBucket: 'games',
        });
        expect(winDb.games['C:\\Games\\ExactGame'].playtime).toBe(300);

        // Tier 3: Normalized exePath match
        expect(
            await finalizeTrackedSession(winCtx, 'C:\\Games\\OldKey', 400, 3000, 'c:/games/movedtarget/play.exe')
        ).toEqual({
            committed: true,
            targetKey: 'C:\\Games\\MovedKey',
            targetBucket: 'games',
        });
        expect(winDb.games['C:\\Games\\MovedKey'].playtime).toBe(400);

        // Tier 4: LogicalGameId match preferring exePath instance
        expect(
            await finalizeTrackedSession(winCtx, logicalId, 500, 4000, 'c:/games/rj999999_v2/game.exe')
        ).toEqual({
            committed: true,
            targetKey: 'C:\\Games\\RJ999999_v2',
            targetBucket: 'games',
        });
        expect(winDb.games['C:\\Games\\RJ999999_v2'].playtime).toBe(700);
        expect(winDb.games['C:\\Games\\RJ999999_v1'].playtime).toBe(100);

        // Priority 2 bucket: db.archivedGames fallback
        expect(await finalizeTrackedSession(winCtx, 'c:/games/archivedonly', 600, 5000)).toEqual({
            committed: true,
            targetKey: 'C:\\Games\\ArchivedOnly',
            targetBucket: 'archivedGames',
        });
        expect(winDb.archivedGames['C:\\Games\\ArchivedOnly'].playtime).toBe(1100);

        // Linux: case-sensitive key and exePath matching
        const linuxDb: Record<string, any> = {
            schemaVersion: 3,
            games: {
                '/home/user/Games/MyGame': {
                    gameKey: '/home/user/Games/MyGame',
                    exePath: '/home/user/Games/MyGame/game.sh',
                    playtime: 100,
                    lastPlayed: 10,
                },
            },
            archivedGames: {},
            committedSessionIds: [],
        };
        const linuxCtx = makeContext(linuxDb, { targetPlatform: 'linux' });

        expect(
            await finalizeTrackedSession(linuxCtx, '/home/user/Games/mygame', 500, 2000, '/home/user/Games/MyGame/Game.sh')
        ).toEqual({ committed: false, reason: 'game-not-found' });

        expect(
            await finalizeTrackedSession(linuxCtx, '/home/user/Games/MyGame/', 500, 2000)
        ).toEqual({
            committed: true,
            targetKey: '/home/user/Games/MyGame',
            targetBucket: 'games',
        });
        expect(linuxDb.games['/home/user/Games/MyGame'].playtime).toBe(600);
    });
});
