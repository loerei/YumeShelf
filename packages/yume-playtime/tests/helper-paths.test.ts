import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assertPlaytimeHelperExists,
  getHelperExeName,
  getNativeHelperProjectDir,
  getNativeHelperReleasePath,
  getPackagedHelperRelativePath,
  resolvePackagedHelperPath,
  resolvePlaytimeHelperPath
} from '../src/index.ts';

test('getHelperExeName returns platform-specific binary name', () => {
  assert.equal(getHelperExeName('win32'), 'playtime-helper.exe');
  assert.equal(getHelperExeName('linux'), 'playtime-helper');
  assert.equal(getHelperExeName('darwin'), 'playtime-helper');
});

test('getNativeHelperProjectDir and getNativeHelperReleasePath point to packages/yume-playtime/native', () => {
  const mockRepoRoot = path.join(os.tmpdir(), 'mock-yumeshelf-repo');
  assert.equal(
    getNativeHelperProjectDir(mockRepoRoot),
    path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native')
  );
  assert.equal(
    getNativeHelperReleasePath(mockRepoRoot, 'win32'),
    path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native', 'target', 'release', 'playtime-helper.exe')
  );
  assert.equal(
    getNativeHelperReleasePath(mockRepoRoot, 'linux'),
    path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native', 'target', 'release', 'playtime-helper')
  );
  assert.equal(
    getNativeHelperReleasePath(mockRepoRoot, 'darwin'),
    path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native', 'target', 'release', 'playtime-helper')
  );
});

test('packaged helper paths preserve native/playtime-helper relative layout across platforms', () => {
  const resourcesPath = path.join(os.tmpdir(), 'mock-resources');
  assert.equal(
    getPackagedHelperRelativePath('win32'),
    path.join('native', 'playtime-helper', 'playtime-helper.exe')
  );
  assert.equal(
    getPackagedHelperRelativePath('linux'),
    path.join('native', 'playtime-helper', 'playtime-helper')
  );
  assert.equal(
    resolvePackagedHelperPath(resourcesPath, 'darwin'),
    path.join(resourcesPath, 'native', 'playtime-helper', 'playtime-helper')
  );

  const mockRepoRoot = path.join(os.tmpdir(), 'mock-repo');
  assert.equal(
    resolvePlaytimeHelperPath({
      isPackaged: true,
      repoRoot: mockRepoRoot,
      resourcesPath,
      platform: 'win32'
    }),
    path.join(resourcesPath, 'native', 'playtime-helper', 'playtime-helper.exe')
  );
  assert.equal(
    resolvePlaytimeHelperPath({
      isPackaged: false,
      repoRoot: mockRepoRoot,
      resourcesPath,
      platform: 'linux'
    }),
    path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native', 'target', 'release', 'playtime-helper')
  );
});

test('assertPlaytimeHelperExists returns path when present and throws when missing', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-paths-'));
  try {
    const existing = path.join(tempDir, 'playtime-helper');
    await fs.writeFile(existing, 'stub');
    assert.equal(assertPlaytimeHelperExists(existing), existing);

    const missing = path.join(tempDir, 'missing-helper');
    assert.throws(() => assertPlaytimeHelperExists(missing), /Playtime helper was not found/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
