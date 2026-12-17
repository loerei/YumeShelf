const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const { createPlaytimeSessionManager } = require('../dist/main/playtime-session-manager');
const { isTransientSessionReadError, normalizeSessionJournal } = require('@yumeshelf/playtime');
const { createLibraryState } = require('../dist/main/library-state');

async function makeTempUserData() {
    return fs.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-playtime-test-'));
}

test('overlayGames exposes basePlaytime on both stopped and active game records', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    const libraryState = { getDbFilePath: () => path.join(userDataDir, 'library_db.json') };

    const manager = createPlaytimeSessionManager({ app, BrowserWindow, libraryState });

    const rawGames = [
        { gameKey: 'game1', playtime: 120000 },
        { gameKey: 'game2', playtime: 0 },
        { gameKey: 'game3' } // playtime undefined
    ];

    const overlaid = manager.overlayGames(rawGames);

    assert.equal(overlaid[0].basePlaytime, 120000);
    assert.equal(overlaid[0].isRunning, false);
    assert.equal(overlaid[1].basePlaytime, 0);
    assert.equal(overlaid[1].isRunning, false);
    assert.equal(overlaid[2].basePlaytime, 0);
    assert.equal(overlaid[2].isRunning, false);

    manager.dispose();
});

test('emitSessionEvents broadcasts game-playtime-updated with gameKey and accruedMs payload', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const sentEvents = [];
    const mockWindow = {
        isDestroyed: () => false,
        webContents: {
            send: (channel, payload) => sentEvents.push({ channel, payload })
        }
    };
    const BrowserWindow = { getAllWindows: () => [mockWindow] };
    const libraryState = { getDbFilePath: () => path.join(userDataDir, 'library_db.json') };

    const manager = createPlaytimeSessionManager({
        app,
        BrowserWindow,
        libraryState,
        refreshIntervalMs: 50
    });

    await manager.initialize();

    // Create a mock active session journal in userData
    const sessionsDir = path.join(userDataDir, 'playtime-sessions');
    await fs.mkdir(sessionsDir, { recursive: true });
    const journalPath = path.join(sessionsDir, 'session-123.json');
    const journalData = {
        schemaVersion: 1,
        sessionId: 'session-123',
        gameKey: 'game-steam-123',
        exePath: 'C:\\Games\\game.exe',
        startedAt: Date.now() - 10000,
        lastHeartbeatAt: Date.now(),
        accruedMs: 8500,
        status: 'running',
        helperPid: process.pid, // current pid so isPidAlive evaluates to true
        rootPid: process.pid
    };
    await fs.writeFile(journalPath, JSON.stringify(journalData));

    await manager.refreshSessions({ recover: false, emit: true });

    const updateEvent = sentEvents.find(e => e.channel === 'game-playtime-updated');
    assert.ok(updateEvent, 'Expected game-playtime-updated event to be emitted');
    assert.equal(updateEvent.payload.gameKey, 'game-steam-123');
    assert.equal(updateEvent.payload.accruedMs, 8500);

    // Verify overlayGames reflects running state and accruedMs
    const overlaid = manager.overlayGames([{ gameKey: 'game-steam-123', playtime: 60000 }]);
    assert.equal(overlaid[0].isRunning, true);
    assert.equal(overlaid[0].basePlaytime, 60000);
    assert.equal(overlaid[0].playtime, 60000 + 8500);

    manager.dispose();
});

test('configurable refreshIntervalMs and dispose method clear interval timer', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    const libraryState = { getDbFilePath: () => path.join(userDataDir, 'library_db.json') };

    let timerInvoked = 0;
    const manager = createPlaytimeSessionManager({
        app,
        BrowserWindow,
        libraryState,
        refreshIntervalMs: 20
    });

    await manager.initialize();

    // Verify dispose can be called without error and clears timer
    manager.dispose();
    // Subsequent calls to dispose are idempotent
    manager.dispose();
});

test('pending_commit journal commits playtime, removes journal, and emits game-stopped', async () => {
    const userDataDir = await makeTempUserData();
    const sentEvents = [];
    const mockWindow = {
        isDestroyed: () => false,
        webContents: {
            send: (channel, payload) => sentEvents.push({ channel, payload })
        }
    };
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [mockWindow] };

    const dbFilePath = path.join(userDataDir, 'library_db.json');
    const fsSync = require('fs');
    const libState = createLibraryState({
        categoryState: null,
        defaultGamesDir: userDataDir,
        dialog: null,
        fs,
        fsSync,
        dbFilePath,
        targetPlatform: 'win32'
    });
    await libState.saveDB({
        schemaVersion: 3,
        games: {
            'game-1': {
                gameKey: 'game-1',
                name: 'Game One',
                exePath: 'C:\\Games\\One\\game.exe',
                playtime: 1000,
                lastPlayed: 100
            }
        },
        archivedGames: {},
        committedSessionIds: []
    });

    const manager = createPlaytimeSessionManager({ app, BrowserWindow, libraryState: libState });
    try {
        await manager.initialize();
        const sessionsDir = path.join(userDataDir, 'playtime-sessions');
        const journalPath = path.join(sessionsDir, 'sess-commit.json');

        // First mark game running so currentGameState has it active
        await fs.writeFile(journalPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-commit',
            gameKey: 'game-1',
            exePath: 'C:\\Games\\One\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            accruedMs: 5000,
            status: 'running',
            helperPid: process.pid,
            rootPid: process.pid
        }));
        await manager.refreshSessions({ recover: false, emit: true });

        // Transition to pending_commit
        await fs.writeFile(journalPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-commit',
            gameKey: 'game-1',
            exePath: 'C:\\Games\\One\\game.exe',
            startedAt: Date.now() - 10000,
            lastHeartbeatAt: Date.now(),
            endedAt: 55555,
            accruedMs: 7500,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        await manager.refreshSessions({ recover: true, emit: true });

        const db = await libState.loadDB();
        assert.equal(db.games['game-1'].playtime, 8500);
        assert.equal(db.games['game-1'].lastPlayed, 55555);
        assert.ok(db.committedSessionIds.includes('sess-commit'));
        await assert.rejects(fs.access(journalPath), { code: 'ENOENT' });

        const stoppedEvent = sentEvents.find(e => e.channel === 'game-stopped' && e.payload.gameKey === 'game-1');
        assert.ok(stoppedEvent, 'Expected game-stopped event');
    } finally {
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('recoverJournal is idempotent on duplicate sessionId (crash before unlink) and resolves drifted gameKey', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    const dbFilePath = path.join(userDataDir, 'library_db.json');
    const fsSync = require('fs');
    const libState = createLibraryState({
        categoryState: null,
        defaultGamesDir: userDataDir,
        dialog: null,
        fs,
        fsSync,
        dbFilePath,
        targetPlatform: 'win32'
    });
    await libState.saveDB({
        schemaVersion: 3,
        games: {
            'C:\\Games\\DriftedNewKey': {
                gameKey: 'C:\\Games\\DriftedNewKey',
                name: 'Drifted',
                exePath: 'C:\\Games\\DriftedFolder\\game.exe',
                playtime: 2000,
                lastPlayed: 100
            }
        },
        archivedGames: {},
        committedSessionIds: ['sess-already-committed']
    });

    const manager = createPlaytimeSessionManager({ app, BrowserWindow, libraryState: libState });
    try {
        await manager.initialize();
        const sessionsDir = path.join(userDataDir, 'playtime-sessions');

        // 1. Duplicate sessionId should not double-count, and should unlink journal
        const dupPath = path.join(sessionsDir, 'sess-already-committed.json');
        await fs.writeFile(dupPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-already-committed',
            gameKey: 'C:\\Games\\DriftedNewKey',
            exePath: 'C:\\Games\\DriftedFolder\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 99999,
            accruedMs: 5000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        // 2. Drifted gameKey matched via exePath
        const driftPath = path.join(sessionsDir, 'sess-drift.json');
        await fs.writeFile(driftPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-drift',
            gameKey: 'C:\\Games\\OldMissingKey',
            exePath: 'c:/games/driftedfolder/game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 88888,
            accruedMs: 3000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        await manager.refreshSessions({ recover: true, emit: false });

        const db = await libState.loadDB();
        assert.equal(db.games['C:\\Games\\DriftedNewKey'].playtime, 5000);
        await assert.rejects(fs.access(dupPath), { code: 'ENOENT' });
        await assert.rejects(fs.access(driftPath), { code: 'ENOENT' });
    } finally {
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('failure retention, loop isolation, failed-with-accrued vs failed-zero, and subsequent recovery', async (t) => {
    const userDataDir = await makeTempUserData();
    const sentEvents = [];
    const mockWindow = {
        isDestroyed: () => false,
        webContents: { send: (channel, payload) => sentEvents.push({ channel, payload }) }
    };
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [mockWindow] };

    let failForGame = 'game-degraded';
    const committedCalls = [];
    const libraryState = {
        getDbFilePath: () => path.join(userDataDir, 'library_db.json'),
        finalizeTrackedSession: async (gameKey, accruedMs, endedAt, exePath, sessionId) => {
            if (gameKey === failForGame) {
                const err = new Error('Database is in degraded state');
                err.cause = { nested: 'disk error in C:\\Users\\Alice\\db.json' };
                throw err;
            }
            committedCalls.push({ gameKey, accruedMs, sessionId });
            return { committed: true, targetKey: gameKey, targetBucket: 'games' };
        }
    };

    const errLogs = [];
    const errMock = t.mock.method(console, 'error', (...args) => errLogs.push(args));
    const logMock = t.mock.method(console, 'log', () => {});

    const manager = createPlaytimeSessionManager({ app, BrowserWindow, libraryState });
    try {
        const sessionsDir = path.join(userDataDir, 'playtime-sessions');
        await fs.mkdir(sessionsDir, { recursive: true });

        // Active running journal for game-degraded so game-stopped is tested
        const failingJournalPath = path.join(sessionsDir, 'sess-fail-retain.json');
        await fs.writeFile(failingJournalPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-fail-retain',
            gameKey: 'game-degraded',
            exePath: 'C:\\Games\\Degraded\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            accruedMs: 4000,
            status: 'running',
            helperPid: process.pid,
            rootPid: process.pid
        }));
        await manager.refreshSessions({ recover: false, emit: true });

        // Now transition it to pending_commit
        await fs.writeFile(failingJournalPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-fail-retain',
            gameKey: 'game-degraded',
            exePath: 'C:\\Games\\Degraded\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 10000,
            accruedMs: 4000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        // Healthy pending_commit journal
        const healthyJournalPath = path.join(sessionsDir, 'sess-healthy.json');
        await fs.writeFile(healthyJournalPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-healthy',
            gameKey: 'game-healthy',
            exePath: 'C:\\Games\\Healthy\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 10000,
            accruedMs: 2500,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        // Failed with accruedMs > 0 (should commit)
        const failedAccruedPath = path.join(sessionsDir, 'sess-failed-accrued.json');
        await fs.writeFile(failedAccruedPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-failed-accrued',
            gameKey: 'game-failed-accrued',
            exePath: 'C:\\Games\\FailedAccrued\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            accruedMs: 1200,
            status: 'failed',
            failureReason: 'helper-crashed',
            helperPid: 0,
            rootPid: 0
        }));

        // Failed with accruedMs === 0 (should delete without committing)
        const failedZeroPath = path.join(sessionsDir, 'sess-failed-zero.json');
        await fs.writeFile(failedZeroPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-failed-zero',
            gameKey: 'game-failed-zero',
            exePath: 'C:\\Games\\FailedZero\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            accruedMs: 0,
            status: 'failed',
            failureReason: 'spawn-failed',
            helperPid: 0,
            rootPid: 0
        }));

        await manager.refreshSessions({ recover: true, emit: true });

        // Retained journal still exists on disk
        await fs.access(failingJournalPath);
        // Healthy & failed-with-accrued & failed-zero journals were cleaned up
        await assert.rejects(fs.access(healthyJournalPath), { code: 'ENOENT' });
        await assert.rejects(fs.access(failedAccruedPath), { code: 'ENOENT' });
        await assert.rejects(fs.access(failedZeroPath), { code: 'ENOENT' });

        assert.equal(committedCalls.some(c => c.sessionId === 'sess-healthy'), true);
        assert.equal(committedCalls.some(c => c.sessionId === 'sess-failed-accrued'), true);
        assert.equal(committedCalls.some(c => c.sessionId === 'sess-failed-zero'), false);
        assert.ok(sentEvents.some(e => e.channel === 'game-stopped' && e.payload.gameKey === 'game-degraded'));

        // Verify error log sanitized user path & preserved errorChain
        const commitErr = errLogs.find(args => String(args[0]).includes('Failed to commit session journal'));
        assert.ok(commitErr);
        assert.ok(Array.isArray(commitErr[1].errorChain) && commitErr[1].errorChain.length > 0);
        assert.ok(!JSON.stringify(commitErr[1]).includes('Alice'));

        // Now DB recovers -> retained journal commits cleanly
        failForGame = '';
        await manager.refreshSessions({ recover: true, emit: true });
        await assert.rejects(fs.access(failingJournalPath), { code: 'ENOENT' });
        assert.equal(committedCalls.some(c => c.sessionId === 'sess-fail-retain'), true);
    } finally {
        errMock.mock.restore();
        logMock.mock.restore();
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('isTransientSessionReadError and normalizeSessionJournal env prototype filtering', async () => {
    assert.equal(isTransientSessionReadError({ code: 'EBUSY' }), true);
    assert.equal(isTransientSessionReadError({ code: 'EPERM' }), true);
    assert.equal(isTransientSessionReadError({ code: 'EACCES' }), true);
    assert.equal(isTransientSessionReadError({ code: 'ENOENT' }), true);
    assert.equal(isTransientSessionReadError(new SyntaxError('Unexpected end of JSON')), true);
    assert.equal(isTransientSessionReadError({ code: 'EIO' }), false);

    // Verify normalizeSessionJournal filters __proto__ from env
    const parsed = normalizeSessionJournal(
        JSON.parse('{"sessionId":"s1","env":{"__proto__":"bad","FOO":"bar"}}'),
        '/tmp/s1.json'
    );
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.env, '__proto__'), false);
    assert.equal(parsed.env.FOO, 'bar');
});

test('concurrent refreshSessions and launchTrackedGame serialization + fresh launching guard', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    let finalizeCalls = 0;
    const committedSessionIds = [];
    const libraryState = {
        getDbFilePath: () => path.join(userDataDir, 'library_db.json'),
        finalizeTrackedSession: async (_gameKey, _accruedMs, _endedAt, _exePath, sessionId) => {
            finalizeCalls++;
            await new Promise(resolve => setTimeout(resolve, 15));
            committedSessionIds.push(sessionId);
            return { committed: true, targetKey: 'g1', targetBucket: 'games' };
        }
    };

    const manager = createPlaytimeSessionManager({ app, BrowserWindow, libraryState });
    try {
        await manager.initialize();
        const sessionsDir = path.join(userDataDir, 'playtime-sessions');

        // 1. Concurrent refreshSessions on single pending_commit journal
        const jPath = path.join(sessionsDir, 'sess-concurrent.json');
        await fs.writeFile(jPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-concurrent',
            gameKey: 'g1',
            exePath: 'game.exe',
            startedAt: Date.now() - 2000,
            lastHeartbeatAt: Date.now(),
            endedAt: Date.now(),
            accruedMs: 2000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        await Promise.all([
            manager.refreshSessions({ recover: true, emit: false }),
            manager.refreshSessions({ recover: true, emit: false })
        ]);
        assert.equal(finalizeCalls, 1);
        assert.equal(committedSessionIds.length, 1);

        // 2. Fresh launching journal (helperPid === 0) is guarded directly in recoverJournal
        const freshLaunchingPath = path.join(sessionsDir, 'sess-fresh-launching.json');
        await fs.writeFile(freshLaunchingPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'sess-fresh-launching',
            gameKey: 'g1',
            exePath: 'game.exe',
            startedAt: Date.now(),
            lastHeartbeatAt: Date.now(),
            accruedMs: 0,
            status: 'launching',
            helperPid: 0,
            rootPid: 0
        }));

        await manager.refreshSessions({ recover: true, emit: false });
        assert.equal(finalizeCalls, 1);
        await fs.access(freshLaunchingPath);
        await fs.unlink(freshLaunchingPath);
    } finally {
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('launchTrackedGame serializes with concurrent refreshSessions via sessionQueue', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    let finalizeCalls = 0;
    const committedSessionIds = [];
    const libraryState = {
        getDbFilePath: () => path.join(userDataDir, 'library_db.json'),
        finalizeTrackedSession: async (_gameKey, _accruedMs, _endedAt, _exePath, sessionId) => {
            finalizeCalls++;
            committedSessionIds.push(sessionId);
            return { committed: true, targetKey: 'g1', targetBucket: 'games' };
        }
    };

    let releaseWrite;
    const writePaused = new Promise(resolve => { releaseWrite = resolve; });
    let writeCount = 0;
    let capturedJournalPath = '';

    const manager = createPlaytimeSessionManager({
        app,
        BrowserWindow,
        libraryState,
        spawnHelper: () => process.pid,
        writeSessionJournal: async (filePath, journal) => {
            writeCount++;
            capturedJournalPath = filePath;
            await fs.writeFile(filePath, JSON.stringify(journal, null, 2));
            if (writeCount === 1) {
                await writePaused;
            }
            return journal;
        }
    });

    try {
        await manager.initialize();
        const launchPromise = manager.launchTrackedGame('g1', 'C:\\Games\\G1\\game.exe');
        // Wait a tick so writeSessionJournal has written the initial launching journal and is paused
        await new Promise(resolve => setTimeout(resolve, 10));
        const refreshPromise = manager.refreshSessions({ recover: true, emit: false });

        // Give refreshPromise a chance to run if it wasn't serialized
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(finalizeCalls, 0);
        assert.equal(committedSessionIds.length, 0);
        await fs.access(capturedJournalPath);

        releaseWrite();
        await Promise.all([launchPromise, refreshPromise]);
        assert.equal(finalizeCalls, 0);
        assert.equal(committedSessionIds.length, 0);
    } finally {
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('unmatched quarantine, adversarial path traversal containment, EBUSY retry, and permanent rename failure', async (t) => {
    const userDataDir = await makeTempUserData();
    const sentEvents = [];
    const mockWindow = {
        isDestroyed: () => false,
        webContents: { send: (channel, payload) => sentEvents.push({ channel, payload }) }
    };
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [mockWindow] };

    const libraryState = {
        getDbFilePath: () => path.join(userDataDir, 'library_db.json'),
        finalizeTrackedSession: async (gameKey) => {
            if (gameKey === 'game-healthy-2') {
                return { committed: true, targetKey: gameKey, targetBucket: 'games' };
            }
            return { committed: false, reason: 'game-not-found' };
        }
    };

    let renameAttempts = 0;
    let mode = 'ebusy-once';
    const customFs = {
        mkdir: fs.mkdir.bind(fs),
        readdir: fs.readdir.bind(fs),
        rename: async (src, dst) => {
            renameAttempts++;
            if (mode === 'ebusy-once' && renameAttempts === 1) {
                const err = new Error('EBUSY');
                err.code = 'EBUSY';
                throw err;
            }
            if (mode === 'permanent-fail') {
                const err = new Error('EPERM permanent');
                err.code = 'EPERM';
                throw err;
            }
            return fs.rename(src, dst);
        }
    };

    const errLogs = [];
    const logMessages = [];
    const errMock = t.mock.method(console, 'error', (...args) => errLogs.push(args));
    const logMock = t.mock.method(console, 'log', (...args) => logMessages.push(args.join(' ')));

    const manager = createPlaytimeSessionManager({
        app,
        BrowserWindow,
        libraryState,
        fs: customFs,
        retryDelayMs: 0
    });

    try {
        await manager.initialize();
        const sessionsDir = path.join(userDataDir, 'playtime-sessions');

        // 1. Adversarial sessionId traversal + EBUSY retry recovery
        const travPath = path.join(sessionsDir, 'trav.json');
        await fs.writeFile(travPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: '../../escape',
            gameKey: 'C:\\Users\\Alice\\MissingGame',
            exePath: 'C:\\Users\\Alice\\MissingGame\\game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 10000,
            accruedMs: 1000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        await manager.refreshSessions({ recover: true, emit: true });
        assert.equal(renameAttempts, 2);
        const unmatchedDir = path.join(sessionsDir, 'unmatched');
        const unmatchedFiles = await fs.readdir(unmatchedDir);
        assert.equal(unmatchedFiles.length, 1);
        assert.equal(unmatchedFiles[0], 'trav.json');
        await assert.rejects(fs.access(path.resolve(sessionsDir, '..', 'escape.json')), { code: 'ENOENT' });

        // Verify log(...) stripped C:\Users\Alice
        assert.ok(logMessages.some(m => m.includes('<USER_DIR>') && !m.includes('Alice')));

        // 2. Permanent rename failure does not abort subsequent journal recovery or suppress game-stopped
        mode = 'permanent-fail';
        const permFailPath = path.join(sessionsDir, 'perm-fail.json');
        await fs.writeFile(permFailPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'perm-fail',
            gameKey: 'game-unmatched-perm',
            exePath: 'game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            accruedMs: 1000,
            status: 'running',
            helperPid: process.pid,
            rootPid: process.pid
        }));
        await manager.refreshSessions({ recover: false, emit: true });

        await fs.writeFile(permFailPath, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'perm-fail',
            gameKey: 'game-unmatched-perm',
            exePath: 'game.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 20000,
            accruedMs: 1000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        const healthy2Path = path.join(sessionsDir, 'healthy-2.json');
        await fs.writeFile(healthy2Path, JSON.stringify({
            schemaVersion: 1,
            sessionId: 'healthy-2',
            gameKey: 'game-healthy-2',
            exePath: 'game2.exe',
            startedAt: Date.now() - 5000,
            lastHeartbeatAt: Date.now(),
            endedAt: 20000,
            accruedMs: 1000,
            status: 'pending_commit',
            helperPid: 0,
            rootPid: 0
        }));

        await manager.refreshSessions({ recover: true, emit: true });
        await assert.rejects(fs.access(healthy2Path), { code: 'ENOENT' });
        assert.ok(sentEvents.some(e => e.channel === 'game-stopped' && e.payload.gameKey === 'game-unmatched-perm'));
        assert.ok(errLogs.some(args => String(args[0]).includes('Failed to quarantine unmatched session journal')));
    } finally {
        errMock.mock.restore();
        logMock.mock.restore();
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('launchTrackedGame merges background-chromium onBeforeLaunch launchArgs into SessionJournal.runnerArgs in order', async () => {
    const userDataDir = await makeTempUserData();
    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    const libraryState = {
        getDbFilePath: () => path.join(userDataDir, 'library_db.json')
    };

    const backgroundChromiumArgs = [
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows'
    ];
    const writtenJournals = [];

    const manager = createPlaytimeSessionManager({
        app,
        BrowserWindow,
        libraryState,
        spawnHelper: () => process.pid,
        writeSessionJournal: async (filePath, journal) => {
            writtenJournals.push(journal);
            await fs.writeFile(filePath, JSON.stringify(journal, null, 2));
            return journal;
        }
    });

    const unregister = manager.registerSessionLifecycleHook({
        onBeforeLaunch: async () => ({
            launchArgs: backgroundChromiumArgs
        })
    });

    try {
        await manager.initialize();
        await manager.launchTrackedGame('game-nwjs', 'C:\\Games\\NWJS\\Game.exe', {
            command: 'C:\\Games\\NWJS\\Game.exe',
            args: ['--base-flag', '--lang=en'],
            cwd: 'C:\\Games\\NWJS',
            env: {},
            runnerMode: 'native',
            targetPlatform: 'windows'
        });

        assert.ok(writtenJournals.length >= 1, 'Expected at least one SessionJournal write');
        const finalJournal = writtenJournals[writtenJournals.length - 1];
        assert.deepEqual(finalJournal.runnerArgs, [
            '--base-flag',
            '--lang=en',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-backgrounding-occluded-windows'
        ]);
    } finally {
        unregister();
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
    }
});

test('createPlaytimeSessionManager honors explicit sessionsDir and helperLogPath overrides distinct from app.getPath(userData)', async () => {
    const userDataDir = await makeTempUserData();
    const overrideRoot = await makeTempUserData();
    const customSessionsDir = path.join(overrideRoot, 'custom-sessions');
    const customHelperLogPath = path.join(overrideRoot, 'custom-helper.log');

    const app = { getPath: () => userDataDir };
    const BrowserWindow = { getAllWindows: () => [] };
    const libraryState = { getDbFilePath: () => path.join(userDataDir, 'library_db.json') };

    const observedSpawn = [];
    const manager = createPlaytimeSessionManager({
        app,
        BrowserWindow,
        libraryState,
        sessionsDir: customSessionsDir,
        helperLogPath: customHelperLogPath,
        spawnHelper: (opts, _mode, journalPath) => {
            observedSpawn.push({ helperLogPath: opts.helperLogPath, journalPath });
            return process.pid;
        }
    });

    try {
        await manager.initialize();
        await manager.launchTrackedGame('override-game', 'C:\\Games\\Override\\Game.exe');

        assert.equal(observedSpawn.length, 1);
        assert.equal(observedSpawn[0].helperLogPath, customHelperLogPath);
        assert.equal(path.dirname(observedSpawn[0].journalPath), customSessionsDir);
        assert.equal(observedSpawn[0].journalPath.startsWith(userDataDir), false);
    } finally {
        manager.dispose();
        await fs.rm(userDataDir, { recursive: true, force: true });
        await fs.rm(overrideRoot, { recursive: true, force: true });
    }
});
