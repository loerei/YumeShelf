const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const {
    writeAtomicJson,
    writeAtomicJsonWithBackup,
    quarantineCorruptFile,
    readJsonWithBackupRecovery,
    readJsonWithRetry,
    readJsonFile,
    createSerializedQueue
} = require('../dist/main/core/shared-io');

async function makeTempDir() {
    return fs.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-shared-io-test-'));
}

test('writeAtomicJson writes data atomically and handles nested dirs', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'nested', 'subdir', 'data.json');
    const data = { hello: 'world', count: 42 };

    await writeAtomicJson(targetFile, data);

    const content = await fs.readFile(targetFile, 'utf8');
    assert.deepEqual(JSON.parse(content), data);
});

test('writeAtomicJson falls back to direct writeFile when rename is not implemented', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'mock.json');
    const calls = [];

    const mockFs = {
        async writeFile(p, d) {
            calls.push({ type: 'writeFile', p, d });
        },
        async mkdir(p, opts) {
            calls.push({ type: 'mkdir', p, opts });
        }
    };

    await writeAtomicJson(targetFile, { test: 123 }, { fs: mockFs });

    assert.equal(calls.some(c => c.type === 'writeFile' && c.p === targetFile), true);
    assert.equal(calls.some(c => c.type === 'rename'), false);
});

test('writeAtomicJson retries on transient file locks (EBUSY/EPERM)', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'locked.json');
    let attempts = 0;

    const realRename = fs.rename;
    const mockFs = {
        writeFile: (p, d) => fs.writeFile(p, d),
        mkdir: (p, opts) => fs.mkdir(p, opts),
        unlink: (p) => fs.unlink(p),
        async rename(oldPath, newPath) {
            attempts++;
            if (attempts < 3) {
                const err = new Error('resource busy or locked');
                err.code = 'EBUSY';
                throw err;
            }
            return realRename(oldPath, newPath);
        }
    };

    await writeAtomicJson(targetFile, { locked: false }, {
        fs: mockFs,
        retryCount: 4,
        retryDelayMs: 10
    });

    assert.equal(attempts, 3);
    const content = await fs.readFile(targetFile, 'utf8');
    assert.deepEqual(JSON.parse(content), { locked: false });
});

test('writeAtomicJson cleans up temporary file on unrecoverable failure', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'fail.json');
    let createdTmpPath = null;
    let unlinkedTmpPath = null;

    const mockFs = {
        async writeFile(p, d) {
            createdTmpPath = p;
            await fs.writeFile(p, d);
        },
        async mkdir(p, opts) {
            await fs.mkdir(p, opts);
        },
        async unlink(p) {
            unlinkedTmpPath = p;
            await fs.unlink(p);
        },
        async rename() {
            const err = new Error('permanent failure');
            err.code = 'EIO';
            throw err;
        }
    };

    await assert.rejects(
        () => writeAtomicJson(targetFile, { will: 'fail' }, { fs: mockFs, retryCount: 1, retryDelayMs: 5 }),
        /permanent failure/
    );

    assert.ok(createdTmpPath);
    assert.equal(unlinkedTmpPath, createdTmpPath);
    await assert.rejects(() => fs.stat(createdTmpPath), { code: 'ENOENT' });
});

test('readJsonWithRetry fast-fails on ENOENT without retrying', async () => {
    const nonExistent = path.join(await makeTempDir(), 'missing.json');
    const start = Date.now();

    await assert.rejects(
        () => readJsonWithRetry(nonExistent, { retryCount: 5, retryDelayMs: 50 }),
        { code: 'ENOENT' }
    );

    const elapsed = Date.now() - start;
    // If it entered the 5 x 50ms retry loop, elapsed would be >= 250ms
    assert.ok(elapsed < 200, `Expected fast fail on ENOENT, took ${elapsed}ms`);
});

test('readJsonWithRetry retries on transient read error or truncated file', async () => {
    let attempts = 0;
    const mockFs = {
        async readFile() {
            attempts++;
            if (attempts === 1) {
                return ''; // empty string (truncated read race)
            }
            if (attempts === 2) {
                return '{"partial": '; // invalid json parse error
            }
            return JSON.stringify({ success: true });
        }
    };

    const res = await readJsonWithRetry('test.json', {
        fs: mockFs,
        retryCount: 3,
        retryDelayMs: 10
    });

    assert.equal(attempts, 3);
    assert.deepEqual(res, { success: true });
});

test('createSerializedQueue executes tasks in strict FIFO order and isolates errors', async () => {
    const queue = createSerializedQueue();
    const executionOrder = [];

    const task1 = queue(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        executionOrder.push('task1');
        return 1;
    });

    const task2 = queue(async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        executionOrder.push('task2-error');
        throw new Error('task2 exploded');
    });

    const task3 = queue(async () => {
        executionOrder.push('task3');
        return 3;
    });

    const r1 = await task1;
    assert.equal(r1, 1);

    await assert.rejects(() => task2, /task2 exploded/);

    const r3 = await task3;
    assert.equal(r3, 3);

    assert.deepEqual(executionOrder, ['task1', 'task2-error', 'task3']);
});

test('writeAtomicJson calls handle.sync() and handle.close() before rename', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'fsync-order.json');
    const order = [];

    const mockFs = {
        async mkdir(p, opts) {
            await fs.mkdir(p, opts);
        },
        async writeFile() {
            throw new Error('Should use open() handle instead of writeFile()');
        },
        async open(p, flags) {
            order.push(`open:${flags}`);
            const realHandle = await fs.open(p, flags);
            return {
                async writeFile(data, encoding) {
                    order.push('handle.writeFile');
                    await realHandle.writeFile(data, encoding);
                },
                async sync() {
                    order.push('handle.sync');
                    await realHandle.sync();
                },
                async close() {
                    order.push('handle.close');
                    await realHandle.close();
                }
            };
        },
        async rename(oldP, newP) {
            order.push('rename');
            await fs.rename(oldP, newP);
        },
        async unlink(p) {
            order.push('unlink');
            await fs.unlink(p);
        }
    };

    await writeAtomicJson(targetFile, { synced: true }, { fs: mockFs });

    assert.deepEqual(order, [
        'open:w',
        'handle.writeFile',
        'handle.sync',
        'handle.close',
        'rename'
    ]);
    assert.deepEqual(JSON.parse(await fs.readFile(targetFile, 'utf8')), { synced: true });
});

test('writeAtomicJson closes handle and unlinks tmpPath when sync() throws', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'sync-fail.json');
    const events = [];
    let createdTmpPath = null;

    const mockFs = {
        async mkdir(p, opts) {
            await fs.mkdir(p, opts);
        },
        async writeFile() {},
        async open(p, flags) {
            createdTmpPath = p;
            events.push('open');
            const realHandle = await fs.open(p, flags);
            return {
                async writeFile(data, encoding) {
                    events.push('handle.writeFile');
                    await realHandle.writeFile(data, encoding);
                },
                async sync() {
                    events.push('handle.sync-throw');
                    const err = new Error('disk full during sync');
                    err.code = 'ENOSPC';
                    throw err;
                },
                async close() {
                    events.push('handle.close');
                    await realHandle.close();
                }
            };
        },
        async rename() {
            events.push('rename');
        },
        async unlink(p) {
            events.push('unlink');
            await fs.unlink(p);
        }
    };

    await assert.rejects(
        () => writeAtomicJson(targetFile, { a: 1 }, { fs: mockFs }),
        /disk full during sync/
    );

    assert.deepEqual(events, [
        'open',
        'handle.writeFile',
        'handle.sync-throw',
        'handle.close',
        'unlink'
    ]);
    assert.ok(createdTmpPath);
    await assert.rejects(() => fs.stat(createdTmpPath), { code: 'ENOENT' });
});

test('writeAtomicJsonWithBackup maintains .bak and logs sanitized warning without failing primary write on backup failure', async (t) => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'state.json');

    await writeAtomicJsonWithBackup(targetFile, { v: 1 });
    assert.deepEqual(JSON.parse(await fs.readFile(targetFile, 'utf8')), { v: 1 });
    assert.deepEqual(JSON.parse(await fs.readFile(`${targetFile}.bak`, 'utf8')), { v: 1 });

    const warnings = [];
    t.mock.method(console, 'warn', (...args) => {
        warnings.push(args);
    });

    const userPathTarget = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\state.json';
    const mockFs = {
        async mkdir() {},
        async writeFile() {},
        async unlink() {},
        async rename(_oldP, newP) {
            if (newP.endsWith('.bak')) {
                const err = new Error('Backup disk error at C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\state.json.bak');
                err.code = 'EIO';
                throw err;
            }
        }
    };

    await writeAtomicJsonWithBackup(userPathTarget, { v: 2 }, { fs: mockFs, retryCount: 0 });

    const backupWarn = warnings.find(w => w[0] === '[SHARED_IO][BACKUP_WRITE_FAIL] Failed to update rolling .bak snapshot:');
    assert.ok(backupWarn, 'Expected [SHARED_IO][BACKUP_WRITE_FAIL] warning');
    assert.equal(backupWarn[1].filePath, '<USER_DIR>\\AppData\\Roaming\\YumeShelf\\state.json');
    assert.ok(Array.isArray(backupWarn[1].errorChain) && backupWarn[1].errorChain.length > 0);
    assert.equal(backupWarn[1].errorChain[0].message.includes('alice'), false);
});

test('quarantineCorruptFile renames corrupt file and logs sanitized warning without throwing on failure', async (t) => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'corrupt.json');
    await fs.writeFile(targetFile, '{bad');

    const quarantinedPath = await quarantineCorruptFile(targetFile);
    assert.ok(quarantinedPath && quarantinedPath.startsWith(`${targetFile}.corrupt.`));
    assert.equal(await fs.readFile(quarantinedPath, 'utf8'), '{bad');
    await assert.rejects(() => fs.stat(targetFile), { code: 'ENOENT' });

    // Same-millisecond quarantines must produce distinct paths instead of overwriting each other
    t.mock.method(Date, 'now', () => 1700000000000);
    await fs.writeFile(targetFile, '{bad-1');
    const sameMsFirst = await quarantineCorruptFile(targetFile);
    await fs.writeFile(targetFile, '{bad-2');
    const sameMsSecond = await quarantineCorruptFile(targetFile);
    assert.ok(sameMsFirst && sameMsSecond && sameMsFirst !== sameMsSecond);
    assert.equal(await fs.readFile(sameMsFirst, 'utf8'), '{bad-1');
    assert.equal(await fs.readFile(sameMsSecond, 'utf8'), '{bad-2');

    const warnings = [];
    t.mock.method(console, 'warn', (...args) => {
        warnings.push(args);
    });

    const userPathTarget = 'C:\\Users\\bob\\Documents\\corrupt.json';
    const failFs = {
        async writeFile() {},
        async rename() {
            const err = new Error('Permission denied on C:\\Users\\bob\\Documents\\corrupt.json');
            err.code = 'EPERM';
            throw err;
        }
    };

    const res = await quarantineCorruptFile(userPathTarget, { fs: failFs });
    assert.equal(res, null);

    const qWarn = warnings.find(w => w[0] === '[SHARED_IO][QUARANTINE_FAIL] Failed to quarantine corrupt file:');
    assert.ok(qWarn, 'Expected [SHARED_IO][QUARANTINE_FAIL] warning');
    assert.equal(qWarn[1].filePath, '<USER_DIR>\\Documents\\corrupt.json');
    assert.ok(Array.isArray(qWarn[1].errorChain) && qWarn[1].errorChain.length > 0);
    assert.equal(qWarn[1].errorChain[0].message.includes('bob'), false);
});

test('readJsonWithBackupRecovery handles cold-start, ENOENT with .bak, corrupt .bak, and corrupt primary quarantine', async () => {
    const isPlainObject = (raw) => raw !== null && typeof raw === 'object' && !Array.isArray(raw);
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'db.json');

    // 1. Both primary and .bak missing -> cold-start
    const coldRes = await readJsonWithBackupRecovery(targetFile, {
        hasLoadedBefore: false,
        validate: isPlainObject
    });
    assert.deepEqual(coldRes, { status: 'cold-start' });

    // 2. Primary missing (ENOENT) with hasLoadedBefore: false, but .bak exists -> restored
    await fs.writeFile(`${targetFile}.bak`, JSON.stringify({ ok: 1 }));
    const restoredOnColdEnoent = await readJsonWithBackupRecovery(targetFile, {
        hasLoadedBefore: false,
        validate: isPlainObject
    });
    assert.equal(restoredOnColdEnoent.status, 'restored');
    assert.deepEqual(restoredOnColdEnoent.data, { ok: 1 });
    assert.deepEqual(JSON.parse(await fs.readFile(targetFile, 'utf8')), { ok: 1 });

    // 3. Primary missing (ENOENT) with hasLoadedBefore: false, .bak corrupt -> degraded
    await fs.unlink(targetFile);
    await fs.writeFile(`${targetFile}.bak`, '{corrupt-bak');
    const degradedColdCorruptBak = await readJsonWithBackupRecovery(targetFile, {
        hasLoadedBefore: false,
        validate: isPlainObject,
        retryCount: 0
    });
    assert.equal(degradedColdCorruptBak.status, 'degraded');

    // 4. Primary 0-byte, truncated JSON, and non-object ([]) quarantined and restored from .bak
    await fs.writeFile(`${targetFile}.bak`, JSON.stringify({ restoredFromBak: true }));
    for (const corruptContent of ['', '{"truncated":', '[]', 'null']) {
        await fs.writeFile(targetFile, corruptContent);
        const res = await readJsonWithBackupRecovery(targetFile, {
            hasLoadedBefore: true,
            validate: isPlainObject,
            retryCount: 0
        });
        assert.equal(res.status, 'restored');
        assert.deepEqual(res.data, { restoredFromBak: true });
    }
    const entries = await fs.readdir(tmpDir);
    const corruptFiles = entries.filter(name => name.startsWith('db.json.corrupt.'));
    assert.equal(corruptFiles.length, 4);
});

test('readJsonWithBackupRecovery cleans up .tmp and returns degraded when writing recovered .bak back to primary fails', async () => {
    const tmpDir = await makeTempDir();
    const targetFile = path.join(tmpDir, 'restore-fail.json');
    await fs.writeFile(targetFile, '{bad');
    await fs.writeFile(`${targetFile}.bak`, JSON.stringify({ good: true }));

    let createdTmpPath = null;
    const mockFs = {
        stat: (p) => fs.stat(p),
        readFile: (p, opts) => fs.readFile(p, opts),
        mkdir: (p, opts) => fs.mkdir(p, opts),
        unlink: (p) => fs.unlink(p),
        async writeFile(p, d) {
            if (p.includes('.tmp.')) {
                createdTmpPath = p;
            }
            await fs.writeFile(p, d);
        },
        async rename(oldP, newP) {
            if (newP === targetFile && oldP.includes('.tmp.')) {
                const err = new Error('No space left on device');
                err.code = 'ENOSPC';
                throw err;
            }
            await fs.rename(oldP, newP);
        }
    };

    const res = await readJsonWithBackupRecovery(targetFile, {
        fs: mockFs,
        retryCount: 0,
        validate: (raw) => raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    });

    assert.equal(res.status, 'degraded');
    assert.equal(res.reason, 'read-error');
    assert.ok(res.error);
    assert.ok(res.backupError);
    assert.equal(res.backupError.code, 'ENOSPC');
    assert.ok(createdTmpPath);
    await assert.rejects(() => fs.stat(createdTmpPath), { code: 'ENOENT' });
});

test('writeAtomicJson delegates EXDEV cross-volume fallback through resilientRename', async (t) => {
    const tmpDir = await makeTempDir();
    t.after(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const targetFile = path.join(tmpDir, 'cross-vol.json');
    let firstRenameExdev = false;
    let copyFileCalled = false;

    const mockFs = {
        mkdir: (p, opts) => fs.mkdir(p, opts),
        writeFile: (p, d) => fs.writeFile(p, d),
        open: (p, flags) => fs.open(p, flags),
        stat: (p) => fs.stat(p),
        chmod: (p, m) => fs.chmod(p, m),
        unlink: (p) => fs.unlink(p),
        async copyFile(src, dest) {
            copyFileCalled = true;
            await fs.copyFile(src, dest);
        },
        async rename(oldP, newP) {
            if (!firstRenameExdev && newP === targetFile) {
                firstRenameExdev = true;
                throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' });
            }
            await fs.rename(oldP, newP);
        }
    };

    await writeAtomicJson(targetFile, { crossVolume: true }, { fs: mockFs, retryCount: 2, retryDelayMs: 5 });

    assert.equal(firstRenameExdev, true);
    assert.equal(copyFileCalled, true);
    assert.deepEqual(JSON.parse(await fs.readFile(targetFile, 'utf8')), { crossVolume: true });
});

test('writeAtomicJson enforces retryCount: 0 single-attempt behavior against retryable EBUSY', async () => {
    let renameCalls = 0;
    const unlinked = [];

    const mockFs = {
        async mkdir() {},
        async writeFile() {},
        async unlink(p) {
            unlinked.push(p);
        },
        async rename() {
            renameCalls++;
            throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
    };

    await assert.rejects(
        () => writeAtomicJson('/virtual/single-attempt.json', { a: 1 }, { fs: mockFs, retryCount: 0, retryDelayMs: 5 }),
        { code: 'EBUSY' }
    );

    assert.equal(renameCalls, 1);
    assert.equal(unlinked.length, 1);
});

test('writeAtomicJson isolates partial options.fs without leaking host node:fs copyFile/open on EXDEV', async () => {
    let createdTmpPath = null;
    const unlinked = [];

    const partialFs = {
        async mkdir() {},
        async writeFile(p) {
            createdTmpPath = p;
        },
        async unlink(p) {
            unlinked.push(p);
        },
        async rename() {
            throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
        }
    };

    await assert.rejects(
        () => writeAtomicJson('/virtual/isolated/state.json', { a: 1 }, { fs: partialFs, retryCount: 0 }),
        { code: 'EXDEV' }
    );

    assert.ok(createdTmpPath && createdTmpPath.includes('.tmp.'));
    assert.deepEqual(unlinked, [createdTmpPath]);
});

test('writeAtomicJson transfers handle ownership on primary close() rejection and isolates sync-throw rollback close()', async () => {
    // Sub-case 1: primary handle.close() rejects -> single close, zero rename, tmp unlinked
    {
        let createdTmpPath = null;
        let closeCalls = 0;
        let renameCalls = 0;
        const unlinkedPaths = [];

        const mockFs = {
            async mkdir() {},
            async writeFile() {},
            async open(p) {
                createdTmpPath = p;
                return {
                    async writeFile() {},
                    async sync() {},
                    async close() {
                        closeCalls++;
                        throw Object.assign(new Error('EIO on close'), { code: 'EIO' });
                    }
                };
            },
            async rename() {
                renameCalls++;
            },
            async unlink(p) {
                unlinkedPaths.push(p);
            }
        };

        await assert.rejects(
            () => writeAtomicJson('/virtual/close-fail.json', { a: 1 }, { fs: mockFs }),
            /EIO on close/
        );

        assert.equal(closeCalls, 1);
        assert.equal(renameCalls, 0);
        assert.equal(unlinkedPaths.length, 1);
        assert.equal(unlinkedPaths[0], createdTmpPath);
    }

    // Sub-case 2: handle.sync() rejects with EIO and rollback handle.close() throws synchronously -> EIO preserved, tmp unlinked once
    {
        let createdTmpPath = null;
        let closeCalls = 0;
        const unlinkedPaths = [];

        const mockFs = {
            async mkdir() {},
            async writeFile() {},
            async open(p) {
                createdTmpPath = p;
                return {
                    async writeFile() {},
                    async sync() {
                        throw Object.assign(new Error('EIO on sync'), { code: 'EIO' });
                    },
                    close() {
                        closeCalls++;
                        throw new Error('sync close fail');
                    }
                };
            },
            async rename() {},
            async unlink(p) {
                unlinkedPaths.push(p);
            }
        };

        await assert.rejects(
            () => writeAtomicJson('/virtual/sync-close-throw.json', { a: 1 }, { fs: mockFs }),
            { code: 'EIO' }
        );

        assert.equal(closeCalls, 1);
        assert.deepEqual(unlinkedPaths, [createdTmpPath]);
    }
});

test('quarantineCorruptFile supports deterministic nowProvider and nextQuarantineSequence overrides', async (t) => {
    const tmpDir = await makeTempDir();
    t.after(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const targetFile = path.join(tmpDir, 'deterministic.json');
    await fs.writeFile(targetFile, '{corrupt');

    const quarantined = await quarantineCorruptFile(targetFile, {
        fs,
        nowProvider: () => 1700000000123,
        nextQuarantineSequence: () => 7
    });

    assert.equal(quarantined, `${targetFile}.corrupt.1700000000123.7`);
    assert.equal(await fs.readFile(quarantined, 'utf8'), '{corrupt');
});

test('readJsonWithBackupRecovery forwards nowProvider and nextQuarantineSequence across all three corruption branches', async (t) => {
    const tmpDir = await makeTempDir();
    t.after(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const isPlainObject = (raw) => raw !== null && typeof raw === 'object' && !Array.isArray(raw);
    const targetFile = path.join(tmpDir, 'state.json');
    await fs.writeFile(`${targetFile}.bak`, JSON.stringify({ ok: true }));

    let seq = 100;
    const nowProvider = () => 1700000000555;
    const nextQuarantineSequence = () => ++seq;

    // 1. zero-byte-file branch
    await fs.writeFile(targetFile, '');
    const resZero = await readJsonWithBackupRecovery(targetFile, {
        hasLoadedBefore: true,
        validate: isPlainObject,
        retryCount: 0,
        nowProvider,
        nextQuarantineSequence
    });
    assert.equal(resZero.status, 'restored');

    // 2. read-error branch (malformed JSON)
    await fs.writeFile(targetFile, '{truncated');
    const resReadErr = await readJsonWithBackupRecovery(targetFile, {
        hasLoadedBefore: true,
        validate: isPlainObject,
        retryCount: 0,
        nowProvider,
        nextQuarantineSequence
    });
    assert.equal(resReadErr.status, 'restored');

    // 3. invalid-shape branch (valid JSON array)
    await fs.writeFile(targetFile, '[]');
    const resInvalidShape = await readJsonWithBackupRecovery(targetFile, {
        hasLoadedBefore: true,
        validate: isPlainObject,
        retryCount: 0,
        nowProvider,
        nextQuarantineSequence
    });
    assert.equal(resInvalidShape.status, 'restored');

    const entries = await fs.readdir(tmpDir);
    assert.ok(entries.includes('state.json.corrupt.1700000000555.101'));
    assert.ok(entries.includes('state.json.corrupt.1700000000555.102'));
    assert.ok(entries.includes('state.json.corrupt.1700000000555.103'));
});

test('readJsonFile parses valid JSON, stays silent on ENOENT, and logs sanitized warning on SyntaxError and EACCES', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => {
        warnings.push(args);
    });

    // (i) Valid JSON
    const okResult = await readJsonFile('/virtual/valid.json', {
        fs: { readFile: async () => '{"ok":true}' }
    });
    assert.deepEqual(okResult, { ok: true });
    assert.equal(warnings.length, 0);

    // (ii) ENOENT -> silent null
    const enoentResult = await readJsonFile('/virtual/missing.json', {
        fs: {
            readFile: async () => {
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            }
        }
    });
    assert.equal(enoentResult, null);
    assert.equal(warnings.length, 0);

    // (iii) Malformed JSON -> SyntaxError sanitized warning
    const badPath = 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\bad.json';
    const syntaxResult = await readJsonFile(badPath, {
        fs: { readFile: async () => '{broken' }
    });
    assert.equal(syntaxResult, null);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], '[SHARED_IO][READ_JSON_FAIL]');
    assert.ok(warnings[0][1].filePath.includes('<USER_DIR>'));
    assert.ok(Array.isArray(warnings[0][1].errorChain));
    assert.equal(warnings[0][1].errorChain[0]?.name, 'SyntaxError');
    assert.equal(JSON.stringify(warnings[0]).includes('alice'), false);

    // (iv) Non-ENOENT I/O error -> EACCES sanitized warning
    const eaccesPath = 'C:\\Users\\alice\\cfg.json';
    const eaccesResult = await readJsonFile(eaccesPath, {
        fs: {
            readFile: async () => {
                throw Object.assign(new Error('EACCES reading C:\\Users\\alice\\cfg.json'), { code: 'EACCES' });
            }
        }
    });
    assert.equal(eaccesResult, null);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1][0], '[SHARED_IO][READ_JSON_FAIL]');
    assert.equal(warnings[1][1].code, 'EACCES');
    assert.ok(warnings[1][1].filePath.includes('<USER_DIR>'));
    assert.ok(warnings[1][1].errorChain[0]?.message.includes('<USER_DIR>'));
    assert.equal(JSON.stringify(warnings[1]).includes('alice'), false);
});
