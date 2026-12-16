import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  isStrictlyContained,
  normalizeGameDirPath,
  resolveDefaultAddonDataDir,
} from '../dist/index.js';

describe('isStrictlyContained cross-platform containment', () => {
  it('enforces strict containment for Windows drive, UNC, and POSIX paths', () => {
    assert.equal(
      isStrictlyContained('C:/Users/Alice/addons/bg', 'C:/Users/Alice/addons/bg/launcher.exe'),
      true
    );
    assert.equal(
      isStrictlyContained('c:\\users\\alice\\addons\\bg', 'C:\\Users\\Alice\\addons\\bg\\launcher.exe'),
      true
    );
    assert.equal(isStrictlyContained('C:/Users/Alice/addons/bg', 'C:/Users/Alice/addons/bg'), false);
    assert.equal(
      isStrictlyContained('C:/Users/Alice/addons/bg', 'C:/Users/Alice/addons/bg2/launcher.exe'),
      false
    );
    assert.equal(
      isStrictlyContained('C:/Users/Alice/addons/bg', 'C:/Users/Alice/addons/other/evil.exe'),
      false
    );
    assert.equal(
      isStrictlyContained('C:/Users/Alice/addons/bg', 'D:/Users/Alice/addons/bg/launcher.exe'),
      false
    );
    assert.equal(isStrictlyContained('C:/Users/Alice/addons/bg', '/etc/passwd'), false);
    assert.equal(isStrictlyContained('/addons/bg', 'C:/addons/bg/launcher.exe'), false);
    assert.equal(
      isStrictlyContained('//server/share/addons/bg', '//server/share/addons/bg/launcher.exe'),
      true
    );
    assert.equal(
      isStrictlyContained('//server/share/addons/bg', '//server/other/addons/bg/launcher.exe'),
      false
    );
    assert.equal(isStrictlyContained('/addons/bg', '/addons/bg/bin/launcher'), true);
    assert.equal(isStrictlyContained('/addons/bg', '/addons/bg2/bin/launcher'), false);
  });
});

describe('normalizeGameDirPath', () => {
  it('normalizes Windows drive, Windows UNC, POSIX-normalized UNC, POSIX, whitespace, and relative paths', () => {
    assert.equal(normalizeGameDirPath('C:\\Games\\Foo\\..\\Bar'), 'C:\\Games\\Bar');
    assert.equal(normalizeGameDirPath('\\\\server\\share\\game'), '\\\\server\\share\\game');
    assert.equal(normalizeGameDirPath('//server/share/Demo'), '\\\\server\\share\\Demo');
    assert.equal(normalizeGameDirPath('/opt/games/../game'), '/opt/game');
    assert.equal(normalizeGameDirPath('  /opt/game  \n'), '/opt/game');
    assert.equal(normalizeGameDirPath('relative/game/dir'), path.resolve('relative/game/dir'));
  });
});

describe('resolveDefaultAddonDataDir', () => {
  it('resolves sibling addon-data across POSIX and Windows paths', () => {
    assert.equal(resolveDefaultAddonDataDir('/addons'), '/addon-data');
    assert.equal(
      resolveDefaultAddonDataDir('/Users/alice/Library/Application Support/YumeShelf/addons'),
      '/Users/alice/Library/Application Support/YumeShelf/addon-data'
    );
    assert.equal(
      resolveDefaultAddonDataDir('C:\\Users\\Alice\\AppData\\Roaming\\YumeShelf\\addons'),
      'C:/Users/Alice/AppData/Roaming/YumeShelf/addon-data'
    );
    assert.equal(resolveDefaultAddonDataDir('C:/addons'), 'C:/addon-data');
  });
});
