import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type * as fsPromises from 'node:fs/promises';
import {
  InMemoryAddonFileSystem,
  NodeAddonFileSystem,
  type NodeFsOps,
} from '../dist/index.js';

async function collectStream(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('InMemoryAddonFileSystem', () => {
  it('supports mkdir, writeFileAtomic, readFile, readRange, and createReadStream inclusive bounds', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/work/sub', { recursive: true });
    await fs.writeFileAtomic('/work/sub/data.bin', Buffer.from('0123456789'));

    assert.equal(await fs.exists('/work/sub/data.bin'), true);
    assert.equal(await fs.readFile('/work/sub/data.bin', 'utf8'), '0123456789');

    const range = await fs.readRange('/work/sub/data.bin', 2, 4);
    assert.equal(range.toString('utf8'), '2345');

    // Node fs.createReadStream uses inclusive start and end bounds
    const streamSlice = await collectStream(fs.createReadStream('/work/sub/data.bin', { start: 2, end: 5 }));
    assert.equal(streamSlice.toString('utf8'), '2345');

    const fullStream = await collectStream(fs.createReadStream('/work/sub/data.bin'));
    assert.equal(fullStream.toString('utf8'), '0123456789');
  });

  it('commits createWriteStream on finish and leaves file absent on destroy(err) before _final', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/out', { recursive: true });

    const okStream = fs.createWriteStream('/out/good.txt');
    await new Promise<void>((resolve, reject) => {
      okStream.on('finish', resolve);
      okStream.on('error', reject);
      okStream.write('hello ');
      okStream.end('world');
    });
    assert.equal(await fs.readFile('/out/good.txt', 'utf8'), 'hello world');

    const destPath = '/out/aborted.txt';
    const badStream = fs.createWriteStream(destPath);
    const errorPromise = new Promise<Error>((resolve) => {
      badStream.on('error', resolve);
    });
    badStream.write('partial');
    badStream.destroy(new Error('abort'));
    const err = await errorPromise;
    assert.equal(err.message, 'abort');
    assert.equal(await fs.exists(destPath), false);
  });

  it('supports addSymlink, lstat, stat, and realpath', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/real', { recursive: true });
    await fs.writeFile('/real/target.txt', 'secret');
    fs.addSymlink('/links/ptr.txt', '/real/target.txt');

    const lstat = await fs.lstat('/links/ptr.txt');
    assert.equal(lstat.isSymbolicLink(), true);
    assert.equal(lstat.isFile(), false);

    const stat = await fs.stat('/links/ptr.txt');
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.size, 6);

    assert.equal(await fs.realpath('/links/ptr.txt'), '/real/target.txt');
  });

  it('rejects renaming a directory over an existing non-empty directory and rmdir on non-empty dir', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/a', { recursive: true });
    await fs.mkdir('/b', { recursive: true });
    await fs.writeFile('/b/file.txt', 'occupied');

    await assert.rejects(
      () => fs.rename('/a', '/b'),
      (err: NodeJS.ErrnoException) => err.code === 'ENOTEMPTY'
    );

    await assert.rejects(
      () => fs.rmdir('/b'),
      (err: NodeJS.ErrnoException) => err.code === 'ENOTEMPTY'
    );

    await fs.unlink('/b/file.txt');
    await fs.rmdir('/b');
    assert.equal(await fs.exists('/b'), false);
  });
});

describe('NodeAddonFileSystem.writeFileAtomic', () => {
  it('closes handle before rename and retries transient EBUSY/EPERM errors', async () => {
    const events: string[] = [];
    const sleeps: number[] = [];
    let renameCalls = 0;

    const fakeHandle = {
      async writeFile() {
        events.push('writeFile');
      },
      async sync() {
        events.push('sync');
      },
      async close() {
        events.push('close');
      },
    } as unknown as fsPromises.FileHandle;

    const fsOps: Partial<NodeFsOps> = {
      async open() {
        events.push('open');
        return fakeHandle;
      },
      async rename() {
        renameCalls++;
        events.push(`rename:${renameCalls}`);
        if (renameCalls === 1) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        if (renameCalls === 2) {
          const err = new Error('perm') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
      },
      async unlink() {
        events.push('unlink');
      },
    };

    const nodeFs = new NodeAddonFileSystem({
      fsOps,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    await nodeFs.writeFileAtomic('/tmp/target.json', '{"ok":true}');

    assert.deepEqual(events, ['open', 'writeFile', 'sync', 'close', 'rename:1', 'rename:2', 'rename:3']);
    assert.equal(sleeps.length, 2);
  });

  it('cleans up sibling .tmp file and closes handle on failure', async () => {
    let closed = false;
    let unlinkedPath = '';

    const fakeHandle = {
      async writeFile() {
        throw new Error('disk full');
      },
      async sync() {},
      async close() {
        closed = true;
      },
    } as unknown as fsPromises.FileHandle;

    const nodeFs = new NodeAddonFileSystem({
      fsOps: {
        async open() {
          return fakeHandle;
        },
        async unlink(p) {
          unlinkedPath = String(p);
        },
      },
      sleepFn: async () => {},
    });

    await assert.rejects(() => nodeFs.writeFileAtomic('/dir/out.json', 'data'), /disk full/);
    assert.equal(closed, true);
    assert.match(unlinkedPath, /\.out\.json\.[0-9a-f-]+\.tmp$/);
  });
});

describe('getAvailableBytes', () => {
  it('InMemoryAddonFileSystem defaults to null (unlimited) and honors injectable availableBytes', async () => {
    const unlimited = new InMemoryAddonFileSystem();
    assert.equal(await unlimited.getAvailableBytes('/addons'), null);

    const limited = new InMemoryAddonFileSystem({ availableBytes: 4096 });
    assert.equal(await limited.getAvailableBytes('/addons'), 4096);
  });

  it('NodeAddonFileSystem computes bavail * bsize via injected fsOps.statfs on existing directory', async () => {
    const probedPaths: string[] = [];
    const nodeFs = new NodeAddonFileSystem({
      fsOps: {
        statfs: (async (targetPath: Parameters<typeof fsPromises.statfs>[0]) => {
          probedPaths.push(String(targetPath));
          return { bavail: 1024, bsize: 4096 } as Awaited<ReturnType<typeof fsPromises.statfs>>;
        }) as typeof fsPromises.statfs,
      },
    });

    const bytes = await nodeFs.getAvailableBytes('/mnt/addons/staging');
    assert.equal(bytes, 1024 * 4096);
    assert.deepEqual(probedPaths, ['/mnt/addons/staging']);
  });

  it('NodeAddonFileSystem walks up ancestors on ENOENT and terminates safely at POSIX / and Windows C:/ roots', async () => {
    const posixProbed: string[] = [];
    const posixFs = new NodeAddonFileSystem({
      fsOps: {
        statfs: (async (targetPath: Parameters<typeof fsPromises.statfs>[0]) => {
          const p = String(targetPath);
          posixProbed.push(p);
          if (p === '/mnt/data') {
            return { bavail: 500, bsize: 1024 } as Awaited<ReturnType<typeof fsPromises.statfs>>;
          }
          const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }) as typeof fsPromises.statfs,
      },
    });

    assert.equal(await posixFs.getAvailableBytes('/mnt/data/addons/staging/sub'), 500 * 1024);
    assert.deepEqual(posixProbed, [
      '/mnt/data/addons/staging/sub',
      '/mnt/data/addons/staging',
      '/mnt/data/addons',
      '/mnt/data',
    ]);

    const posixRootProbed: string[] = [];
    const posixRootMissingFs = new NodeAddonFileSystem({
      fsOps: {
        statfs: (async (targetPath: Parameters<typeof fsPromises.statfs>[0]) => {
          posixRootProbed.push(String(targetPath));
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }) as typeof fsPromises.statfs,
      },
    });
    assert.equal(await posixRootMissingFs.getAvailableBytes('/a/b'), null);
    assert.deepEqual(posixRootProbed, ['/a/b', '/a', '/']);

    const winProbed: string[] = [];
    const winRootMissingFs = new NodeAddonFileSystem({
      fsOps: {
        statfs: (async (targetPath: Parameters<typeof fsPromises.statfs>[0]) => {
          winProbed.push(String(targetPath));
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }) as typeof fsPromises.statfs,
      },
    });
    assert.equal(await winRootMissingFs.getAvailableBytes('C:\\Users\\test\\addons'), null);
    assert.deepEqual(winProbed, ['C:/Users/test/addons', 'C:/Users/test', 'C:/Users', 'C:/']);
  });

  it('NodeAddonFileSystem returns null when fsOps.statfs fails with ENOSYS/ENOTSUP or is unavailable', async () => {
    const enosysFs = new NodeAddonFileSystem({
      fsOps: {
        statfs: (async () => {
          const err = new Error('not implemented') as NodeJS.ErrnoException;
          err.code = 'ENOSYS';
          throw err;
        }) as typeof fsPromises.statfs,
      },
    });
    assert.equal(await enosysFs.getAvailableBytes('/addons'), null);

    const missingStatfs = new NodeAddonFileSystem({
      fsOps: {
        statfs: undefined,
      },
    });
    assert.equal(await missingStatfs.getAvailableBytes('/addons'), null);
  });
});
