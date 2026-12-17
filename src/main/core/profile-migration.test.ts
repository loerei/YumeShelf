/// <reference types="node" />
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_MIGRATION_DEPTH,
  migrateLegacyProfileStorage,
  runStartupProfileMigrationGate,
  type LegacyProfileMigrationDirent,
  type LegacyProfileMigrationFs,
  type LegacyProfileMigrationStat,
} from './profile-migration';

type VfsNode =
  | { kind: 'dir'; dev: number; ino: number }
  | { kind: 'file'; content: string; dev: number; ino: number }
  | { kind: 'symlink'; mode: 'valid-file' | 'valid-dir' | 'dangling' | 'circular'; dev: number; ino: number };

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function createPosixVfs(options: { omitLstat?: boolean } = {}) {
  const nodes = new Map<string, VfsNode>();
  let nextIno = 100;
  const mkdirCalls: string[] = [];
  const readdirCalls: string[] = [];
  const renameCalls: Array<{ src: string; dest: string }> = [];

  const lstatErrorFor = new Map<string, Error>();
  const statErrorFor = new Map<string, Error>();
  const mkdirErrorFor = new Map<string, Error>();
  const readdirErrorFor = new Map<string, Error>();
  const renameErrorFor = new Map<string, Error>();

  function norm(p: string): string {
    return path.posix.resolve(p);
  }

  function ensureParentDirs(targetPath: string): void {
    const dir = path.posix.dirname(norm(targetPath));
    if (dir === '/' || nodes.has(dir)) {
      if (!nodes.has('/')) {
        nodes.set('/', { kind: 'dir', dev: 1, ino: 1 });
      }
      return;
    }
    ensureParentDirs(dir);
    nodes.set(dir, { kind: 'dir', dev: 1, ino: nextIno++ });
  }

  function addDir(dirPath: string, dev = 1, ino = nextIno++): void {
    const n = norm(dirPath);
    ensureParentDirs(n);
    nodes.set(n, { kind: 'dir', dev, ino });
  }

  function addFile(filePath: string, content: string, dev = 1, ino = nextIno++): void {
    const n = norm(filePath);
    ensureParentDirs(n);
    nodes.set(n, { kind: 'file', content, dev, ino });
  }

  function addSymlink(
    linkPath: string,
    mode: 'valid-file' | 'valid-dir' | 'dangling' | 'circular'
  ): void {
    const n = norm(linkPath);
    ensureParentDirs(n);
    nodes.set(n, { kind: 'symlink', mode, dev: 1, ino: nextIno++ });
  }

  function toStat(node: VfsNode, followSymlink: boolean): LegacyProfileMigrationStat {
    if (node.kind === 'symlink') {
      if (!followSymlink) {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          dev: node.dev,
          ino: node.ino,
          mode: 0o120777,
        };
      }
      if (node.mode === 'dangling') {
        throw makeErrno('ENOENT', 'ENOENT: dangling symlink');
      }
      if (node.mode === 'circular') {
        throw makeErrno('ELOOP', 'ELOOP: too many symbolic links encountered');
      }
      return {
        isDirectory: () => node.mode === 'valid-dir',
        isFile: () => node.mode === 'valid-file',
        isSymbolicLink: () => false,
        dev: node.dev,
        ino: node.ino,
        mode: node.mode === 'valid-dir' ? 0o755 : 0o644,
      };
    }
    return {
      isDirectory: () => node.kind === 'dir',
      isFile: () => node.kind === 'file',
      isSymbolicLink: () => false,
      dev: node.dev,
      ino: node.ino,
      mode: node.kind === 'dir' ? 0o755 : 0o644,
    };
  }

  const statImpl = async (targetPath: string): Promise<LegacyProfileMigrationStat> => {
    const n = norm(targetPath);
    const injected = statErrorFor.get(n);
    if (injected) throw injected;
    const node = nodes.get(n);
    if (!node) throw makeErrno('ENOENT', `ENOENT: ${targetPath}`);
    return toStat(node, true);
  };

  const lstatImpl = async (targetPath: string): Promise<LegacyProfileMigrationStat> => {
    const n = norm(targetPath);
    const injected = lstatErrorFor.get(n);
    if (injected) throw injected;
    const node = nodes.get(n);
    if (!node) throw makeErrno('ENOENT', `ENOENT: ${targetPath}`);
    return toStat(node, false);
  };

  const fsPromises: LegacyProfileMigrationFs = {
    stat: statImpl,
    ...(options.omitLstat ? {} : { lstat: lstatImpl }),
    mkdir: async (dirPath: string) => {
      const n = norm(dirPath);
      mkdirCalls.push(n);
      const injected = mkdirErrorFor.get(n);
      if (injected) throw injected;
      const existing = nodes.get(n);
      if (!existing) {
        addDir(n);
      }
      return undefined;
    },
    readdir: async (dirPath: string): Promise<LegacyProfileMigrationDirent[]> => {
      const n = norm(dirPath);
      readdirCalls.push(n);
      const injected = readdirErrorFor.get(n);
      if (injected) throw injected;
      const dirNode = nodes.get(n);
      if (!dirNode) throw makeErrno('ENOENT', `ENOENT: ${dirPath}`);
      if (dirNode.kind !== 'dir') throw makeErrno('ENOTDIR', `ENOTDIR: ${dirPath}`);

      const prefix = n === '/' ? '/' : `${n}/`;
      const result: LegacyProfileMigrationDirent[] = [];
      for (const [candidate, node] of nodes.entries()) {
        if (!candidate.startsWith(prefix)) continue;
        const rest = candidate.slice(prefix.length);
        if (!rest || rest.includes('/')) continue;
        result.push({
          name: rest,
          isFile: () => node.kind === 'file',
          isDirectory: () => node.kind === 'dir',
          isSymbolicLink: () => node.kind === 'symlink',
        });
      }
      return result;
    },
    rename: async (oldPath: string, newPath: string) => {
      const src = norm(oldPath);
      const dest = norm(newPath);
      renameCalls.push({ src, dest });
      const injected = renameErrorFor.get(src) ?? renameErrorFor.get(dest);
      if (injected) throw injected;
      const node = nodes.get(src);
      if (!node) throw makeErrno('ENOENT', `ENOENT: ${oldPath}`);
      ensureParentDirs(dest);
      nodes.set(dest, node);
      nodes.delete(src);
    },
  };

  function getFileContent(filePath: string): string | undefined {
    const node = nodes.get(norm(filePath));
    return node?.kind === 'file' ? node.content : undefined;
  }

  return {
    nodes,
    fsPromises,
    mkdirCalls,
    readdirCalls,
    renameCalls,
    lstatErrorFor,
    statErrorFor,
    mkdirErrorFor,
    readdirErrorFor,
    renameErrorFor,
    addDir,
    addFile,
    addSymlink,
    getFileContent,
  };
}

describe('profile-migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('(a) migrates V1 DB pairs and rebuildable caches on case-sensitive Linux and macOS while preserving existing V2 credentials.enc', async () => {
    // Linux
    const linuxVfs = createPosixVfs();
    linuxVfs.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"games":["g1"]}');
    linuxVfs.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"games":["g0"]}');
    linuxVfs.addFile('/home/alice/.config/YumeShelf/category_state.json', '{"cats":["c1"]}');
    linuxVfs.addFile('/home/alice/.config/YumeShelf/category_state.json.bak', '{"cats":["c0"]}');
    linuxVfs.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"code":"ja"}');
    linuxVfs.addFile(
      '/home/alice/.config/YumeShelf/language-pack-cache/manifest.json',
      '{"packs":[]}'
    );
    linuxVfs.addFile('/home/alice/.config/yumeshelf/credentials.enc', 'EXISTING_V2_CREDS');

    const linuxSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: linuxVfs.fsPromises,
    });

    expect(linuxSummary.skipped).toEqual([]);
    expect(linuxSummary.migrated).toEqual([
      'library_db.json',
      'library_db.json.bak',
      'category_state.json',
      'category_state.json.bak',
      'locales/ja.json',
      'language-pack-cache/manifest.json',
    ]);
    expect(linuxVfs.getFileContent('/home/alice/.config/yumeshelf/library_db.json')).toBe(
      '{"games":["g1"]}'
    );
    expect(linuxVfs.getFileContent('/home/alice/.config/yumeshelf/library_db.json.bak')).toBe(
      '{"games":["g0"]}'
    );
    expect(linuxVfs.getFileContent('/home/alice/.config/yumeshelf/category_state.json')).toBe(
      '{"cats":["c1"]}'
    );
    expect(linuxVfs.getFileContent('/home/alice/.config/yumeshelf/category_state.json.bak')).toBe(
      '{"cats":["c0"]}'
    );
    expect(linuxVfs.getFileContent('/home/alice/.config/yumeshelf/locales/ja.json')).toBe(
      '{"code":"ja"}'
    );
    expect(
      linuxVfs.getFileContent('/home/alice/.config/yumeshelf/language-pack-cache/manifest.json')
    ).toBe('{"packs":[]}');
    expect(linuxVfs.getFileContent('/home/alice/.config/yumeshelf/credentials.enc')).toBe(
      'EXISTING_V2_CREDS'
    );

    // Case-sensitive darwin with distinct (dev, ino)
    const darwinVfs = createPosixVfs();
    darwinVfs.addDir('/Users/alice/Library/Application Support/YumeShelf', 1, 200);
    darwinVfs.addDir('/Users/alice/Library/Application Support/yumeshelf', 1, 201);
    darwinVfs.addFile(
      '/Users/alice/Library/Application Support/YumeShelf/library_db.json',
      '{"games":["mac1"]}'
    );

    const darwinSummary = await migrateLegacyProfileStorage({
      appDataDir: '/Users/alice/Library/Application Support',
      userDataDir: '/Users/alice/Library/Application Support/yumeshelf',
      isDev: false,
      targetPlatform: 'darwin',
      fsPromises: darwinVfs.fsPromises,
    });

    expect(darwinSummary).toEqual({ migrated: ['library_db.json'], skipped: [] });
    expect(
      darwinVfs.getFileContent('/Users/alice/Library/Application Support/yumeshelf/library_db.json')
    ).toBe('{"games":["mac1"]}');
  });

  it('(b) is idempotent on double-run with zero phantom skipped entries', async () => {
    const vfs = createPosixVfs();
    vfs.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
    vfs.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"ja":true}');

    const first = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfs.fsPromises,
    });
    expect(first.migrated).toEqual(['library_db.json', 'locales/ja.json']);

    const second = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfs.fsPromises,
    });
    expect(second).toEqual({ migrated: [], skipped: [] });
  });

  it('(c) rejects when srcPrimary rename fails (leaving srcBackup untouched for retry) and warns without rejecting when only srcBackup rename fails', async () => {
    const vfs = createPosixVfs();
    vfs.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"db":"primary"}');
    vfs.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"db":"backup"}');
    vfs.renameErrorFor.set(
      '/home/alice/.config/YumeShelf/library_db.json',
      makeErrno('EIO', 'EIO on primary rename')
    );

    await expect(
      migrateLegacyProfileStorage({
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
        fsPromises: vfs.fsPromises,
      })
    ).rejects.toMatchObject({ code: 'EIO' });

    // Backup must not have moved when primary failed
    expect(vfs.getFileContent('/home/alice/.config/YumeShelf/library_db.json.bak')).toBe(
      '{"db":"backup"}'
    );
    expect(vfs.getFileContent('/home/alice/.config/yumeshelf/library_db.json.bak')).toBeUndefined();

    // Subsequent boot retry succeeds
    vfs.renameErrorFor.clear();
    const retrySummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfs.fsPromises,
    });
    expect(retrySummary).toEqual({
      migrated: ['library_db.json', 'library_db.json.bak'],
      skipped: [],
    });

    // Primary succeeds, backup fails -> warn without rejecting and preserve migrated primary
    const vfs2 = createPosixVfs();
    vfs2.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"db":"primary-2"}');
    vfs2.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"db":"backup-2"}');
    vfs2.renameErrorFor.set(
      '/home/alice/.config/YumeShelf/library_db.json.bak',
      makeErrno('EIO', 'EIO on /home/alice/.config/YumeShelf/library_db.json.bak')
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const summary2 = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfs2.fsPromises,
    });
    expect(summary2.migrated).toEqual(['library_db.json']);
    expect(vfs2.getFileContent('/home/alice/.config/yumeshelf/library_db.json')).toBe(
      '{"db":"primary-2"}'
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('alice');
  });

  it('(d) migrates backup-only V1 DB file and skips when V2 destBackup already exists', async () => {
    const vfs = createPosixVfs();
    vfs.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"only":"bak"}');

    const migrated = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfs.fsPromises,
    });
    expect(migrated).toEqual({ migrated: ['library_db.json.bak'], skipped: [] });
    expect(vfs.getFileContent('/home/alice/.config/yumeshelf/library_db.json.bak')).toBe(
      '{"only":"bak"}'
    );

    const vfsSkip = createPosixVfs();
    vfsSkip.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"old":"bak"}');
    vfsSkip.addFile('/home/alice/.config/yumeshelf/library_db.json.bak', '{"existing":"v2bak"}');

    const skipped = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsSkip.fsPromises,
    });
    expect(skipped).toEqual({ migrated: [], skipped: ['library_db.json.bak'] });
    expect(vfsSkip.getFileContent('/home/alice/.config/yumeshelf/library_db.json.bak')).toBe(
      '{"existing":"v2bak"}'
    );
  });

  it('(e) never overwrites existing V2 DB or mixes stale .bak, fails closed on dangling/circular critical symlinks, and skips non-critical symlinks', async () => {
    // Existing V2 primary -> skip both primary and .bak
    const vfsExisting = createPosixVfs();
    vfsExisting.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
    vfsExisting.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"v":1,"bak":true}');
    vfsExisting.addFile('/home/alice/.config/yumeshelf/library_db.json', '{"v":2}');

    const existingSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsExisting.fsPromises,
    });
    expect(existingSummary).toEqual({
      migrated: [],
      skipped: ['library_db.json', 'library_db.json.bak'],
    });
    expect(vfsExisting.getFileContent('/home/alice/.config/yumeshelf/library_db.json')).toBe(
      '{"v":2}'
    );
    expect(
      vfsExisting.getFileContent('/home/alice/.config/yumeshelf/library_db.json.bak')
    ).toBeUndefined();

    // Critical DB destinations: dangling and circular symlinks fail closed
    for (const [targetType, symlinkMode, expectedCode] of [
      ['destPrimary', 'dangling', 'EEXIST'],
      ['destPrimary', 'circular', 'ELOOP'],
      ['backupOnly', 'dangling', 'EEXIST'],
      ['backupOnly', 'circular', 'ELOOP'],
    ] as const) {
      const vfs = createPosixVfs();
      if (targetType === 'destPrimary') {
        vfs.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
        vfs.addSymlink('/home/alice/.config/yumeshelf/library_db.json', symlinkMode);
      } else {
        vfs.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"v":1,"bak":true}');
        vfs.addSymlink('/home/alice/.config/yumeshelf/library_db.json.bak', symlinkMode);
      }

      let caught: unknown;
      try {
        await migrateLegacyProfileStorage({
          appDataDir: '/home/alice/.config',
          userDataDir: '/home/alice/.config/yumeshelf',
          isDev: false,
          targetPlatform: 'linux',
          fsPromises: vfs.fsPromises,
        });
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as NodeJS.ErrnoException).code).toBe(expectedCode);
      expect((caught as Error).message).toContain('<USER_DIR>');
      expect((caught as Error).message).not.toContain('alice');
      expect(vfs.renameCalls).toHaveLength(0);
    }

    // Valid resolvable symlink on destPrimary -> skip without overwriting
    const vfsValidSym = createPosixVfs();
    vfsValidSym.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
    vfsValidSym.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"v":1}');
    vfsValidSym.addSymlink('/home/alice/.config/yumeshelf/library_db.json', 'valid-file');

    const validSymSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsValidSym.fsPromises,
    });
    expect(validSymSummary).toEqual({
      migrated: [],
      skipped: ['library_db.json', 'library_db.json.bak'],
    });
    expect(vfsValidSym.renameCalls).toHaveLength(0);

    // Non-critical destinations: secondary destBackup + rebuildable cache destFile with dangling/circular symlinks -> skip without failing
    for (const symlinkMode of ['dangling', 'circular'] as const) {
      const vfsNonCrit = createPosixVfs();
      vfsNonCrit.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
      vfsNonCrit.addFile('/home/alice/.config/YumeShelf/library_db.json.bak', '{"v":1,"bak":true}');
      vfsNonCrit.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"ja":true}');
      vfsNonCrit.addSymlink('/home/alice/.config/yumeshelf/library_db.json.bak', symlinkMode);
      vfsNonCrit.addSymlink('/home/alice/.config/yumeshelf/locales/ja.json', symlinkMode);

      const summary = await migrateLegacyProfileStorage({
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
        fsPromises: vfsNonCrit.fsPromises,
      });

      expect(summary.migrated).toEqual(['library_db.json']);
      expect(summary.skipped).toEqual(['library_db.json.bak', 'locales/ja.json']);
      expect(
        vfsNonCrit.renameCalls.some(
          (c) =>
            c.dest === '/home/alice/.config/yumeshelf/library_db.json.bak' ||
            c.dest === '/home/alice/.config/yumeshelf/locales/ja.json'
        )
      ).toBe(false);
    }
  });

  it('(f) rejects without renaming when destPrimary stat/lstat fails with non-ENOENT EACCES', async () => {
    // With lstat implemented
    const vfsWithLstat = createPosixVfs({ omitLstat: false });
    vfsWithLstat.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
    vfsWithLstat.lstatErrorFor.set(
      '/home/alice/.config/yumeshelf/library_db.json',
      makeErrno('EACCES', 'EACCES on destPrimary lstat')
    );

    await expect(
      migrateLegacyProfileStorage({
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
        fsPromises: vfsWithLstat.fsPromises,
      })
    ).rejects.toMatchObject({ code: 'EACCES' });
    expect(vfsWithLstat.renameCalls).toHaveLength(0);

    // With lstat omitted (falls back to stat)
    const vfsNoLstat = createPosixVfs({ omitLstat: true });
    vfsNoLstat.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"v":1}');
    vfsNoLstat.statErrorFor.set(
      '/home/alice/.config/yumeshelf/library_db.json',
      makeErrno('EACCES', 'EACCES on destPrimary stat')
    );

    await expect(
      migrateLegacyProfileStorage({
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
        fsPromises: vfsNoLstat.fsPromises,
      })
    ).rejects.toMatchObject({ code: 'EACCES' });
    expect(vfsNoLstat.renameCalls).toHaveLength(0);
  });

  it('(g) isolates rebuildable cache errors and skips symlinked/non-dir src and destDir cache directories', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Symlinked or file-typed source locales -> skipped cleanly while language-pack-cache migrates
    for (const kind of ['symlink', 'file'] as const) {
      const vfs = createPosixVfs();
      if (kind === 'symlink') {
        vfs.addSymlink('/home/alice/.config/YumeShelf/locales', 'valid-dir');
      } else {
        vfs.addFile('/home/alice/.config/YumeShelf/locales', 'not-a-dir');
      }
      vfs.addFile(
        '/home/alice/.config/YumeShelf/language-pack-cache/manifest.json',
        '{"packs":[]}'
      );
      const summary = await migrateLegacyProfileStorage({
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
        fsPromises: vfs.fsPromises,
      });
      expect(summary.migrated).toEqual(['language-pack-cache/manifest.json']);
    }

    // Per-file rename EIO & dir readdir EACCES on locales -> warn without rejecting
    const vfsFileErr = createPosixVfs();
    vfsFileErr.addFile('/home/alice/.config/YumeShelf/library_db.json', '{"db":true}');
    vfsFileErr.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"ja":true}');
    vfsFileErr.addFile(
      '/home/alice/.config/YumeShelf/language-pack-cache/manifest.json',
      '{"ok":true}'
    );
    vfsFileErr.renameErrorFor.set(
      '/home/alice/.config/YumeShelf/locales/ja.json',
      makeErrno('EIO', 'EIO on /home/alice/.config/YumeShelf/locales/ja.json')
    );

    const fileErrSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsFileErr.fsPromises,
    });
    expect(fileErrSummary.migrated).toEqual([
      'library_db.json',
      'language-pack-cache/manifest.json',
    ]);
    expect(fileErrSummary.skipped).toEqual(['locales/ja.json']);

    const vfsDirErr = createPosixVfs();
    vfsDirErr.addFile('/home/alice/.config/YumeShelf/category_state.json', '{"cat":true}');
    vfsDirErr.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"ja":true}');
    vfsDirErr.addFile(
      '/home/alice/.config/YumeShelf/language-pack-cache/manifest.json',
      '{"ok":true}'
    );
    vfsDirErr.readdirErrorFor.set(
      '/home/alice/.config/YumeShelf/locales',
      makeErrno('EACCES', 'EACCES reading /home/alice/.config/YumeShelf/locales')
    );

    const dirErrSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsDirErr.fsPromises,
    });
    expect(dirErrSummary.migrated).toEqual([
      'category_state.json',
      'language-pack-cache/manifest.json',
    ]);
    expect(dirErrSummary.skipped).toEqual(['locales']);
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('alice');

    // (i) Top-level symlinked cache destDir (/home/alice/.config/yumeshelf/locales -> valid-dir)
    const vfsTopDestSym = createPosixVfs();
    vfsTopDestSym.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"ja":1}');
    vfsTopDestSym.addFile(
      '/home/alice/.config/YumeShelf/language-pack-cache/manifest.json',
      '{"m":1}'
    );
    vfsTopDestSym.addSymlink('/home/alice/.config/yumeshelf/locales', 'valid-dir');

    const topDestSymSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsTopDestSym.fsPromises,
    });
    expect(topDestSymSummary.migrated).toEqual(['language-pack-cache/manifest.json']);
    expect(topDestSymSummary.skipped).toEqual(['locales']);
    expect(vfsTopDestSym.mkdirCalls).not.toContain('/home/alice/.config/yumeshelf/locales');
    expect(vfsTopDestSym.readdirCalls).not.toContain('/home/alice/.config/YumeShelf/locales');
    expect(
      vfsTopDestSym.renameCalls.some((c) => c.src.includes('/locales'))
    ).toBe(false);
    expect(vfsTopDestSym.getFileContent('/home/alice/.config/YumeShelf/locales/ja.json')).toBe(
      '{"ja":1}'
    );
    expect(vfsTopDestSym.nodes.get('/home/alice/.config/yumeshelf/locales')?.kind).toBe('symlink');

    // (ii) Nested symlinked subdirectory (/home/alice/.config/yumeshelf/locales/sub -> valid-dir)
    const vfsNestedDestSym = createPosixVfs();
    vfsNestedDestSym.addFile('/home/alice/.config/YumeShelf/locales/ja.json', '{"ja":2}');
    vfsNestedDestSym.addFile(
      '/home/alice/.config/YumeShelf/locales/sub/nested.json',
      '{"nested":true}'
    );
    vfsNestedDestSym.addFile(
      '/home/alice/.config/YumeShelf/language-pack-cache/manifest.json',
      '{"m":2}'
    );
    vfsNestedDestSym.addSymlink('/home/alice/.config/yumeshelf/locales/sub', 'valid-dir');

    const nestedSummary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfsNestedDestSym.fsPromises,
    });
    expect(nestedSummary.migrated).toEqual([
      'locales/ja.json',
      'language-pack-cache/manifest.json',
    ]);
    expect(nestedSummary.skipped).toEqual(['locales/sub']);
    expect(vfsNestedDestSym.mkdirCalls).not.toContain('/home/alice/.config/yumeshelf/locales/sub');
    expect(vfsNestedDestSym.readdirCalls).not.toContain(
      '/home/alice/.config/YumeShelf/locales/sub'
    );
    expect(vfsNestedDestSym.renameCalls.some((c) => c.src.includes('/locales/sub'))).toBe(false);
    expect(
      vfsNestedDestSym.getFileContent('/home/alice/.config/YumeShelf/locales/sub/nested.json')
    ).toBe('{"nested":true}');
    expect(vfsNestedDestSym.nodes.get('/home/alice/.config/yumeshelf/locales/sub')?.kind).toBe(
      'symlink'
    );
  });

  it('(h) terminates recursion cleanly at MAX_MIGRATION_DEPTH', async () => {
    const vfs = createPosixVfs();
    const deepSegments = Array.from({ length: MAX_MIGRATION_DEPTH }, (_, i) => `d${i}`);
    const deepFile = path.posix.join(
      '/home/alice/.config/YumeShelf/locales',
      ...deepSegments,
      'leaf.json'
    );
    vfs.addFile(deepFile, '{"deep":true}');

    const summary = await migrateLegacyProfileStorage({
      appDataDir: '/home/alice/.config',
      userDataDir: '/home/alice/.config/yumeshelf',
      isDev: false,
      targetPlatform: 'linux',
      fsPromises: vfs.fsPromises,
    });

    expect(summary.migrated).toEqual([]);
    expect(summary.skipped).toEqual([path.posix.join('locales', ...deepSegments)]);
  });

  it('(i) performs pre-I/O no-ops across APFS same-(dev,ino), win32, empty/relative, isDev, and custom --user-data-dir profiles', async () => {
    // 1. Case-insensitive APFS same (dev, ino)
    const apfsVfs = createPosixVfs();
    apfsVfs.addDir('/Users/alice/Library/Application Support/YumeShelf', 7, 999);
    apfsVfs.addDir('/Users/alice/Library/Application Support/yumeshelf', 7, 999);
    apfsVfs.addFile(
      '/Users/alice/Library/Application Support/YumeShelf/library_db.json',
      '{"apfs":true}'
    );
    const apfsSummary = await migrateLegacyProfileStorage({
      appDataDir: '/Users/alice/Library/Application Support',
      userDataDir: '/Users/alice/Library/Application Support/yumeshelf',
      isDev: false,
      targetPlatform: 'darwin',
      fsPromises: apfsVfs.fsPromises,
    });
    expect(apfsSummary).toEqual({ migrated: [], skipped: [] });
    expect(apfsVfs.renameCalls).toHaveLength(0);
    expect(
      apfsVfs.getFileContent('/Users/alice/Library/Application Support/YumeShelf/library_db.json')
    ).toBe('{"apfs":true}');

    // 2. Pre-I/O short-circuit cases (zero mkdir, zero rename)
    const preIoCases: Array<{
      label: string;
      appDataDir: string;
      userDataDir: string;
      isDev: boolean;
      targetPlatform: NodeJS.Platform;
      seedPath?: string;
    }> = [
      {
        label: 'win32 case-insensitive trailing slash',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\',
        userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\',
        isDev: false,
        targetPlatform: 'win32',
      },
      {
        label: 'empty paths',
        appDataDir: '',
        userDataDir: '',
        isDev: false,
        targetPlatform: 'linux',
      },
      {
        label: 'relative paths',
        appDataDir: 'relative/appData',
        userDataDir: 'relative/appData/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
      },
      {
        label: 'isDev YumeShelfDev',
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/YumeShelfDev',
        isDev: true,
        targetPlatform: 'linux',
        seedPath: '/home/alice/.config/YumeShelf/library_db.json',
      },
      {
        label: 'win32 custom --user-data-dir',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
        userDataDir: 'D:\\PortableProfile',
        isDev: false,
        targetPlatform: 'win32',
      },
      {
        label: 'linux custom --user-data-dir different parent /tmp/yumeshelf',
        appDataDir: '/home/alice/.config',
        userDataDir: '/tmp/yumeshelf',
        isDev: false,
        targetPlatform: 'linux',
        seedPath: '/home/alice/.config/YumeShelf/library_db.json',
      },
      {
        label: 'linux custom --user-data-dir different parent /tmp/isolated-profile',
        appDataDir: '/home/alice/.config',
        userDataDir: '/tmp/isolated-profile',
        isDev: false,
        targetPlatform: 'linux',
        seedPath: '/home/alice/.config/YumeShelf/library_db.json',
      },
      {
        label: 'linux custom --user-data-dir same parent different basename',
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/yumeshelf-custom',
        isDev: false,
        targetPlatform: 'linux',
        seedPath: '/home/alice/.config/YumeShelf/library_db.json',
      },
      {
        label: 'linux custom --user-data-dir same parent different case',
        appDataDir: '/home/alice/.config',
        userDataDir: '/home/alice/.config/YUMESHELF',
        isDev: false,
        targetPlatform: 'linux',
        seedPath: '/home/alice/.config/YumeShelf/library_db.json',
      },
      {
        label: 'darwin custom --user-data-dir',
        appDataDir: '/Users/alice/Library/Application Support',
        userDataDir: '/Users/alice/Library/Application Support/YumeShelfPortable',
        isDev: false,
        targetPlatform: 'darwin',
        seedPath: '/Users/alice/Library/Application Support/YumeShelf/library_db.json',
      },
    ];

    for (const tc of preIoCases) {
      const vfs = createPosixVfs();
      if (tc.seedPath) {
        vfs.addFile(tc.seedPath, '{"legacy":"intact"}');
      }
      const summary = await migrateLegacyProfileStorage({
        appDataDir: tc.appDataDir,
        userDataDir: tc.userDataDir,
        isDev: tc.isDev,
        targetPlatform: tc.targetPlatform,
        fsPromises: vfs.fsPromises,
      });

      expect(summary, tc.label).toEqual({ migrated: [], skipped: [] });
      expect(vfs.mkdirCalls, tc.label).toHaveLength(0);
      expect(vfs.renameCalls, tc.label).toHaveLength(0);
      if (tc.seedPath) {
        expect(vfs.getFileContent(tc.seedPath), tc.label).toBe('{"legacy":"intact"}');
      }
    }
  });

  it('(j) runStartupProfileMigrationGate logs info on success and fails closed with sanitized errorBox + app.quit() on error', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const quit = vi.fn();
    const showErrorBox = vi.fn();

    const ok = await runStartupProfileMigrationGate({
      app: { getPath: () => '/home/alice/.config', quit },
      dialog: { showErrorBox },
      paths: { userDataDir: '/home/alice/.config/yumeshelf', isDev: false },
      migrate: async () => ({ migrated: ['library_db.json'], skipped: [] }),
    });

    expect(ok).toBe(true);
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(showErrorBox).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    const failed = await runStartupProfileMigrationGate({
      app: { getPath: () => '/home/alice/.config', quit },
      dialog: { showErrorBox },
      paths: { userDataDir: '/home/alice/.config/yumeshelf', isDev: false },
      migrate: async () => {
        throw makeErrno('EACCES', 'Permission denied on /home/alice/.config/YumeShelf/library_db.json');
      },
    });

    expect(failed).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorSpy.mock.calls)).toContain('<USER_DIR>');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('alice');
    expect(showErrorBox).toHaveBeenCalledTimes(1);
    expect(showErrorBox.mock.calls[0][1]).toContain('<USER_DIR>');
    expect(showErrorBox.mock.calls[0][1]).not.toContain('alice');
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
