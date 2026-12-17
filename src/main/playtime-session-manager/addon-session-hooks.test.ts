/// <reference types="node" />
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    createPlaytimeSessionManager,
    type PlaytimeSessionManager,
    type SessionLifecycleHook
} from '../playtime-session-manager';
import { writeSessionJournal, type SessionJournal } from '@yumeshelf/playtime';
import type { ResolvedLaunchParameters } from '../game-runner/types';

describe('PlaytimeSessionManager Lifecycle Hooks & Launch-Params Merge Seam (Ticket 01)', () => {
    const activeManagers: PlaytimeSessionManager[] = [];
    const tempUserDataDirs: string[] = [];

    async function createHarness(
        overrides: Partial<Parameters<typeof createPlaytimeSessionManager>[0]> = {}
    ) {
        const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-addon-hooks-'));
        tempUserDataDirs.push(userDataDir);

        const sentEvents: Array<{ channel: string; payload: any }> = [];
        const mockWindow = {
            isDestroyed: () => false,
            webContents: {
                send: (channel: string, payload: any) => sentEvents.push({ channel, payload })
            }
        };
        const app = { getPath: () => userDataDir };
        const BrowserWindow = { getAllWindows: () => [mockWindow] };
        const libraryState = {
            getDbFilePath: () => path.join(userDataDir, 'library_db.json'),
            finalizeTrackedSession: vi.fn(async () => ({
                committed: true,
                targetKey: 'game-1',
                targetBucket: 'games'
            }))
        };

        const manager = createPlaytimeSessionManager({
            app,
            BrowserWindow,
            libraryState,
            spawnHelper: () => process.pid,
            ...overrides
        });
        activeManagers.push(manager);

        return {
            userDataDir,
            sessionsDir: path.join(userDataDir, 'playtime-sessions'),
            sentEvents,
            libraryState,
            manager
        };
    }

    afterEach(async () => {
        while (activeManagers.length > 0) {
            const mgr = activeManagers.pop();
            try {
                mgr?.dispose();
            } catch {
                // ignore
            }
        }
        while (tempUserDataDirs.length > 0) {
            const dir = tempUserDataDirs.pop();
            if (dir) {
                try {
                    await fs.rm(dir, { recursive: true, force: true });
                } catch {
                    // ignore
                }
            }
        }
        vi.restoreAllMocks();
    });

    it('executes onBeforeLaunch FIFO, merges launchArgs/launchEnv with isSafeRecordKey filtering without mutating caller launchParams, and keeps isGameActive true continuously through refreshSessions commit', async () => {
        const activeObservations: Array<{ stage: string; active: boolean }> = [];
        const writtenJournals: SessionJournal[] = [];
        let managerRef!: PlaytimeSessionManager;

        const { manager } = await createHarness({
            spawnHelper: () => {
                activeObservations.push({
                    stage: 'spawnHelper',
                    active: managerRef.isGameActive('game-fifo')
                });
                return process.pid;
            },
            writeSessionJournal: async (filePath, journal) => {
                activeObservations.push({
                    stage: `writeJournal:${journal.helperPid}`,
                    active: managerRef.isGameActive('game-fifo')
                });
                writtenJournals.push(journal);
                return writeSessionJournal(filePath, journal);
            }
        });
        managerRef = manager;

        expect(manager.isGameActive('game-fifo')).toBe(false);

        const order: string[] = [];
        const callerLaunchParams: ResolvedLaunchParameters = {
            command: '/usr/bin/wine',
            args: ['D:/Games/Test/Game.exe', '--base'],
            cwd: 'D:/Games/Test',
            env: { BASE_ENV: '1', OVERRIDE_ME: 'caller' },
            runnerMode: 'wine',
            targetPlatform: 'windows'
        };

        manager.registerSessionLifecycleHook({
            onBeforeLaunch: async (ctx) => {
                order.push('hook-1');
                activeObservations.push({
                    stage: 'onBeforeLaunch:1',
                    active: manager.isGameActive(ctx.gameKey)
                });
                if (ctx.gameKey === 'game-fifo') {
                    expect(ctx.launchParams.args).toEqual(['D:/Games/Test/Game.exe', '--base']);
                } else {
                    expect(ctx.launchParams.args).toEqual([]);
                }
                const pollutedEnv = JSON.parse(
                    '{"__proto__":"evil","constructor":"bad","prototype":"bad","HOOK_1":"yes","OVERRIDE_ME":"hook1"}'
                );
                return {
                    launchArgs: ['--from-hook-1'],
                    launchEnv: pollutedEnv
                };
            }
        });

        manager.registerSessionLifecycleHook({
            onBeforeLaunch: async (ctx) => {
                order.push('hook-2');
                activeObservations.push({
                    stage: 'onBeforeLaunch:2',
                    active: manager.isGameActive(ctx.gameKey)
                });
                if (ctx.gameKey === 'game-fifo') {
                    expect(ctx.launchParams.args).toEqual([
                        'D:/Games/Test/Game.exe',
                        '--base',
                        '--from-hook-1'
                    ]);
                    expect(ctx.launchParams.env).toEqual({
                        BASE_ENV: '1',
                        OVERRIDE_ME: 'hook1',
                        HOOK_1: 'yes'
                    });
                } else {
                    expect(ctx.launchParams.args).toEqual(['--from-hook-1']);
                }
                return {
                    launchArgs: ['--from-hook-2'],
                    launchEnv: { OVERRIDE_ME: 'hook2', HOOK_2: 'true' }
                };
            }
        });

        const sessionId = await manager.launchTrackedGame(
            'game-fifo',
            'D:/Games/Test/Game.exe',
            callerLaunchParams
        );

        expect(sessionId).toBeTruthy();
        expect(order).toEqual(['hook-1', 'hook-2']);
        expect(manager.isGameActive('game-fifo')).toBe(true);
        expect(activeObservations.length).toBeGreaterThanOrEqual(4);
        for (const obs of activeObservations) {
            expect(obs.active).toBe(true);
        }

        // Caller's launchParams object must remain unmutated
        expect(callerLaunchParams.args).toEqual(['D:/Games/Test/Game.exe', '--base']);
        expect(callerLaunchParams.env).toEqual({ BASE_ENV: '1', OVERRIDE_ME: 'caller' });

        // Persisted journal must contain merged args & safe env keys only
        const finalJournal = writtenJournals[writtenJournals.length - 1];
        expect(finalJournal.runnerArgs).toEqual([
            'D:/Games/Test/Game.exe',
            '--base',
            '--from-hook-1',
            '--from-hook-2'
        ]);
        expect(finalJournal.env).toEqual({
            BASE_ENV: '1',
            OVERRIDE_ME: 'hook2',
            HOOK_1: 'yes',
            HOOK_2: 'true'
        });
        expect(Object.prototype.hasOwnProperty.call(finalJournal.env, '__proto__')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(finalJournal.env, 'constructor')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(finalJournal.env, 'prototype')).toBe(false);

        // Also verify omitted launchParams still merges hook args/env into initialJournal
        const sessionIdNoParams = await manager.launchTrackedGame(
            'game-default-params',
            'D:/Games/Default/Game.exe'
        );
        expect(sessionIdNoParams).toBeTruthy();
        const latestJournal = writtenJournals[writtenJournals.length - 1];
        expect(latestJournal.gameKey).toBe('game-default-params');
        expect(latestJournal.runnerArgs).toEqual(['--from-hook-1', '--from-hook-2']);
        expect(latestJournal.env).toEqual({
            OVERRIDE_ME: 'hook2',
            HOOK_1: 'yes',
            HOOK_2: 'true'
        });
    });

    it('rejects concurrent cold-start launchTrackedGame calls for the same gameKey immediately without invoking onBeforeLaunch twice or clearing launchingGameKeys prematurely', async () => {
        let releaseReaddir!: () => void;
        const readdirGate = new Promise<void>((resolve) => {
            releaseReaddir = resolve;
        });
        let gatedOnce = false;

        const { manager } = await createHarness({
            fs: {
                mkdir: fs.mkdir.bind(fs),
                rename: fs.rename.bind(fs),
                readdir: (async (dirPath: any, opts?: any) => {
                    if (!gatedOnce) {
                        gatedOnce = true;
                        await readdirGate;
                    }
                    return fs.readdir(dirPath, opts);
                }) as any
            }
        });

        let beforeLaunchCount = 0;
        manager.registerSessionLifecycleHook({
            onBeforeLaunch: async (ctx) => {
                beforeLaunchCount += 1;
                expect(manager.isGameActive(ctx.gameKey)).toBe(true);
            }
        });

        // Both calls fire synchronously on cold start before initialize() finishes!
        const firstLaunch = manager.launchTrackedGame('cold-game', 'D:/Games/Cold/Game.exe');
        const secondLaunch = manager.launchTrackedGame('cold-game', 'D:/Games/Cold/Game.exe');

        await expect(secondLaunch).rejects.toThrow('Launch already in progress for gameKey: cold-game');

        // launchingGameKeys MUST still keep 'cold-game' active while firstLaunch is paused in initialize()
        expect(manager.isGameActive('cold-game')).toBe(true);

        releaseReaddir();
        const sessionId = await firstLaunch;
        expect(sessionId).toBeTruthy();
        expect(beforeLaunchCount).toBe(1);
        expect(manager.isGameActive('cold-game')).toBe(true);
    });

    it('rolls back only completed prefix [0 .. i-1] in LIFO order when hook i or spawnHelper throws, isolating and logging sanitized rollback errors', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        let shouldFailSpawn = false;

        const { manager } = await createHarness({
            spawnHelper: () => {
                if (shouldFailSpawn) {
                    throw new Error('spawnHelper EACCES');
                }
                return process.pid;
            }
        });

        const events: string[] = [];
        let failAtHook2 = true;

        manager.registerSessionLifecycleHook({
            onBeforeLaunch: async () => {
                events.push('before:0');
            },
            onSessionTerminated: async () => {
                events.push('rollback:0');
            }
        });

        manager.registerSessionLifecycleHook({
            onBeforeLaunch: async () => {
                events.push('before:1');
            },
            onSessionTerminated: async () => {
                events.push('rollback:1');
                throw new Error('rollback boom at C:\\Users\\Alice\\AppData\\Roaming\\YumeShelf');
            }
        });

        manager.registerSessionLifecycleHook({
            onBeforeLaunch: async () => {
                events.push('before:2');
                if (failAtHook2) {
                    throw new Error('hook-2 prepare failed');
                }
            },
            onSessionTerminated: async () => {
                events.push('rollback:2');
            }
        });

        // Case A: Hook 2 throws -> only [1, 0] roll back in LIFO order; hook 1's rollback throw is isolated & logged sanitized
        const sensitiveGameKey = 'C:\\Users\\Alice\\Games\\SecretGame';
        await expect(
            manager.launchTrackedGame(sensitiveGameKey, 'C:\\Users\\Alice\\Games\\SecretGame\\Game.exe')
        ).rejects.toThrow('hook-2 prepare failed');

        expect(events).toEqual(['before:0', 'before:1', 'before:2', 'rollback:1', 'rollback:0']);
        expect(manager.isGameActive(sensitiveGameKey)).toBe(false);

        const rollbackErrCall = errorSpy.mock.calls.find(
            (call) =>
                call[0] === '[PLAYTIME][SESSIONS] onSessionTerminated hook failed:' &&
                call[1]?.phase === 'launch-rollback'
        );
        expect(rollbackErrCall).toBeDefined();
        expect(JSON.stringify(rollbackErrCall![1])).not.toContain('Alice');
        expect(rollbackErrCall![1].gameKey).toContain('<USER_DIR>');
        expect(Array.isArray(rollbackErrCall![1].errorChain)).toBe(true);

        // Case B: All hooks succeed, then spawnHelper throws -> [2, 1, 0] all roll back in LIFO order
        events.length = 0;
        failAtHook2 = false;
        shouldFailSpawn = true;

        await expect(
            manager.launchTrackedGame('game-spawn-fail', 'D:/Games/SpawnFail/Game.exe')
        ).rejects.toThrow('spawnHelper EACCES');

        expect(events).toEqual([
            'before:0',
            'before:1',
            'before:2',
            'rollback:2',
            'rollback:1',
            'rollback:0'
        ]);
        expect(manager.isGameActive('game-spawn-fail')).toBe(false);
    });

    it('awaits onSessionTerminated LIFO outside sessionQueue after committing currentGameState (non-deadlocking refreshSessions + isGameActive === false), isolates sanitized errors, and supports unsubscribe', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});

        const { manager, sessionsDir, sentEvents } = await createHarness();
        await manager.initialize();

        const terminationOrder: string[] = [];
        const observedActiveInsideHook: boolean[] = [];

        const hookA: SessionLifecycleHook = {
            onSessionTerminated: async ({ gameKey, sessionId }) => {
                terminationOrder.push(`A:${gameKey}:${sessionId}`);
                observedActiveInsideHook.push(manager.isGameActive(gameKey));
                // Calling refreshSessions() inside onSessionTerminated MUST NOT deadlock!
                const journals = await manager.refreshSessions({ recover: false, emit: false });
                expect(Array.isArray(journals)).toBe(true);
            }
        };

        const hookB: SessionLifecycleHook = {
            onSessionTerminated: async ({ gameKey, sessionId }) => {
                terminationOrder.push(`B:${gameKey}:${sessionId}`);
                observedActiveInsideHook.push(manager.isGameActive(gameKey));
                const cause = new Error('inner C:\\Users\\Bob\\Documents\\secret.txt');
                throw new Error('termination cleanup failed at C:\\Users\\Bob\\Games', { cause });
            }
        };

        const hookUnsubscribed: SessionLifecycleHook = {
            onBeforeLaunch: vi.fn(),
            onSessionTerminated: vi.fn(() => {
                terminationOrder.push('UNSUBSCRIBED');
            })
        };

        manager.registerSessionLifecycleHook(hookA);
        manager.registerSessionLifecycleHook(hookB);
        const unsubscribe = manager.registerSessionLifecycleHook(hookUnsubscribed);
        unsubscribe();
        // Idempotent second unsubscribe must not remove hookB!
        unsubscribe();

        const sensitiveKey = 'C:\\Users\\Bob\\Games\\RPG1';
        const journalPath = path.join(sessionsDir, 'sess-term-1.json');
        await fs.mkdir(sessionsDir, { recursive: true });
        await fs.writeFile(
            journalPath,
            JSON.stringify({
                schemaVersion: 1,
                sessionId: 'sess-term-1',
                gameKey: sensitiveKey,
                exePath: 'C:\\Users\\Bob\\Games\\RPG1\\Game.exe',
                startedAt: Date.now() - 5000,
                lastHeartbeatAt: Date.now(),
                accruedMs: 3000,
                status: 'running',
                helperPid: process.pid,
                rootPid: process.pid
            })
        );

        await manager.refreshSessions({ recover: false, emit: true });
        expect(manager.isGameActive(sensitiveKey)).toBe(true);

        // Transition session to pending_commit -> recovery commits & deletes journal, transitioning active -> inactive
        await fs.writeFile(
            journalPath,
            JSON.stringify({
                schemaVersion: 1,
                sessionId: 'sess-term-1',
                gameKey: sensitiveKey,
                exePath: 'C:\\Users\\Bob\\Games\\RPG1\\Game.exe',
                startedAt: Date.now() - 10000,
                lastHeartbeatAt: Date.now(),
                endedAt: Date.now(),
                accruedMs: 4500,
                status: 'pending_commit',
                helperPid: 0,
                rootPid: 0
            })
        );

        await manager.refreshSessions({ recover: true, emit: true });

        // Unsubscribed hook never ran; registered hooks ran in LIFO order (B then A)
        expect(hookUnsubscribed.onSessionTerminated).not.toHaveBeenCalled();
        expect(terminationOrder).toEqual([
            `B:${sensitiveKey}:sess-term-1`,
            `A:${sensitiveKey}:sess-term-1`
        ]);
        expect(observedActiveInsideHook).toEqual([false, false]);
        expect(sentEvents.some((e) => e.channel === 'game-stopped' && e.payload.gameKey === sensitiveKey)).toBe(true);

        // Error from hookB was logged sanitized with phase: 'session-terminated'
        const termErrCall = errorSpy.mock.calls.find(
            (call) =>
                call[0] === '[PLAYTIME][SESSIONS] onSessionTerminated hook failed:' &&
                call[1]?.phase === 'session-terminated'
        );
        expect(termErrCall).toBeDefined();
        expect(JSON.stringify(termErrCall![1])).not.toContain('Bob');
        expect(termErrCall![1].gameKey).toContain('<USER_DIR>');
        expect(termErrCall![1].errorChain.length).toBeGreaterThanOrEqual(2);

        // Also verify unsubscribed hook does not fire onBeforeLaunch
        await manager.launchTrackedGame('post-unsub-game', 'D:/Games/Post/Game.exe');
        expect(hookUnsubscribed.onBeforeLaunch).not.toHaveBeenCalled();
    });

    it('honors explicit sessionsDir and helperLogPath overrides distinct from app.getPath(userData)', async () => {
        const customRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-playtime-override-'));
        tempUserDataDirs.push(customRoot);
        const customSessionsDir = path.join(customRoot, 'custom-sessions');
        const customHelperLogPath = path.join(customRoot, 'custom-helper.log');

        const observedHelperLogPaths: string[] = [];
        const observedJournalPaths: string[] = [];

        const { manager, userDataDir } = await createHarness({
            sessionsDir: customSessionsDir,
            helperLogPath: customHelperLogPath,
            spawnHelper: (opts, _mode, journalPath) => {
                observedHelperLogPaths.push(opts.helperLogPath);
                observedJournalPaths.push(journalPath);
                return process.pid;
            }
        });

        await manager.launchTrackedGame('override-game', 'D:/Games/Override/Game.exe');

        expect(observedHelperLogPaths).toEqual([customHelperLogPath]);
        expect(observedJournalPaths).toHaveLength(1);
        expect(path.dirname(observedJournalPaths[0])).toBe(customSessionsDir);
        expect(observedJournalPaths[0].startsWith(userDataDir)).toBe(false);
    });
});
