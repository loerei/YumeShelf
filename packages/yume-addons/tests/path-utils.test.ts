import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { isStrictlyContained } from '../dist/index.js';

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
