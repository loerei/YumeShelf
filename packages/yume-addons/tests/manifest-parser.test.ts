import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as util from 'node:util';
import {
  AddonError,
  ShimFileCollisionError,
  compareSemver,
  isAddonError,
  isValidSemver,
  parseAddonManifest,
  type AddonManifest,
} from '../dist/index.js';

const VALID_SHA = 'a'.repeat(64);

function makeBaseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: 'xunity-autotranslator',
    name: 'XUnity AutoTranslator',
    version: '1.2.3',
    author: 'YumeShelf',
    description: 'Automatic translation shim for Unity games',
    engineCompatibility: ['Unity'],
    category: 'translation',
    strategy: 'shim',
    downloadUrl: 'https://github.com/yumeshelf/addon-registry/releases/download/v1.2.3/addon.zip',
    sha256: VALID_SHA,
    shimFiles: ['BepInEx/plugins/AutoTranslator.dll'],
    ...overrides,
  };
}

describe('AddonError and ShimFileCollisionError redaction & serialization', () => {
  it('redacts mixed-case sensitive details keys, URL userinfo, cycles, and deep objects in toJSON and util.inspect', () => {
    const cyclic: Record<string, unknown> = {
      Authorization: 'Bearer super-secret-token',
      nested: {
        api_key: 'k-123',
        url: 'https://user:pass@example.com/addon.zip',
      },
    };
    cyclic.self = cyclic;

    const err = new AddonError(
      'REGISTRY_FETCH_FAILED',
      'Failed to fetch https://alice:hunter2@example.com/registry.json',
      cyclic
    );

    assert.equal(isAddonError(err), true);
    const json = err.toJSON();
    assert.equal(json.code, 'REGISTRY_FETCH_FAILED');
    assert.equal(json.message, 'Failed to fetch https://[REDACTED]@example.com/registry.json');
    const details = json.details as Record<string, unknown>;
    assert.equal(details.Authorization, '[REDACTED]');
    assert.equal(details.self, '[Circular]');
    const nested = details.nested as Record<string, unknown>;
    assert.equal(nested.api_key, '[REDACTED]');
    assert.equal(nested.url, 'https://[REDACTED]@example.com/addon.zip');

    const inspected = util.inspect(err);
    assert.ok(!inspected.includes('super-secret-token'));
    assert.ok(!inspected.includes('hunter2'));
    assert.ok(!inspected.includes('user:pass'));
    assert.ok(inspected.includes('[REDACTED]'));
  });

  it('preserves code, addonIds, and collidingPath on ShimFileCollisionError', () => {
    const err = new ShimFileCollisionError(['addon-a', 'addon-b'], 'winhttp.dll', undefined, {
      Authorization: 'Bearer secret',
    });
    assert.equal(isAddonError(err), true);
    assert.equal(err.code, 'SHIM_FILE_COLLISION');
    assert.deepEqual(err.addonIds, ['addon-a', 'addon-b']);
    assert.equal(err.collidingPath, 'winhttp.dll');

    const json = err.toJSON();
    assert.equal(json.code, 'SHIM_FILE_COLLISION');
    assert.deepEqual(json.addonIds, ['addon-a', 'addon-b']);
    assert.equal(json.collidingPath, 'winhttp.dll');
    assert.equal((json.details as Record<string, unknown>).Authorization, '[REDACTED]');
  });
});

describe('in-package SemVer 2.0.0 parser & comparator', () => {
  it('validates SemVer strings and rejects leading zeros and oversized inputs', () => {
    assert.equal(isValidSemver('1.0.0'), true);
    assert.equal(isValidSemver('1.0.0-alpha.1+build.42'), true);
    assert.equal(isValidSemver('01.0.0'), false);
    assert.equal(isValidSemver('1.0.0-01'), false);
    assert.equal(isValidSemver('1.0'), false);
    assert.equal(isValidSemver('1.0.0-' + 'a'.repeat(260)), false);
  });

  it('orders pre-release, numeric vs alphanumeric identifiers, and ignores build metadata', () => {
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0-2', '1.0.0-10'), -1);
    assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1);
    assert.equal(compareSemver('1.0.0+build.1', '1.0.0+build.2'), 0);
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
  });
});

describe('parseAddonManifest', () => {
  it('normalizes top-level asset fields into canonical variants[] and narrows discriminated union', () => {
    const manifest = parseAddonManifest(makeBaseManifest());
    assert.equal(manifest.strategy, 'shim');
    if (manifest.strategy === 'shim') {
      assert.equal(manifest.variants.length, 1);
      assert.deepEqual(manifest.variants[0].shimFiles, ['BepInEx/plugins/AutoTranslator.dll']);
    }
  });

  it('rejects unsupported manifestVersion with MANIFEST_VERSION_UNSUPPORTED', () => {
    assert.throws(
      () => parseAddonManifest(makeBaseManifest({ manifestVersion: 2 })),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_VERSION_UNSUPPORTED'
    );
  });

  it('rejects simultaneous top-level downloadUrl/sha256 and variants[]', () => {
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            variants: [
              {
                downloadUrl: 'https://example.com/a.zip',
                sha256: VALID_SHA,
                shimFiles: ['a.dll'],
              },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('rejects non-https URLs on readmeUrl, changelogUrl, and downloadUrl', () => {
    for (const badUrl of [
      'http://example.com/file.zip',
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'ms-msdt:/id',
    ]) {
      assert.throws(
        () => parseAddonManifest(makeBaseManifest({ downloadUrl: badUrl })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
      assert.throws(
        () => parseAddonManifest(makeBaseManifest({ readmeUrl: badUrl })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
      assert.throws(
        () => parseAddonManifest(makeBaseManifest({ changelogUrl: badUrl })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }
  });

  it('rejects traversal, null bytes, drive-relative, and UNC paths in shimFiles and entryPoint', () => {
    for (const badPath of [
      '../escape.dll',
      'sub/../../escape.dll',
      'file\0.dll',
      'C:relative.exe',
      'C:\\abs\\file.exe',
      '\\\\server\\share\\file.dll',
      '/etc/passwd',
    ]) {
      assert.throws(
        () => parseAddonManifest(makeBaseManifest({ shimFiles: [badPath] })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
      assert.throws(
        () =>
          parseAddonManifest(
            makeBaseManifest({
              strategy: 'companion',
              shimFiles: undefined,
              entryPoint: badPath,
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }
  });

  it('rejects illegal strategy/asset combinations', () => {
    // shim without shimFiles
    assert.throws(
      () => parseAddonManifest(makeBaseManifest({ strategy: 'shim', shimFiles: [] })),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // companion without entryPoint
    assert.throws(
      () => parseAddonManifest(makeBaseManifest({ strategy: 'companion', shimFiles: undefined })),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // composite without any strategy payload
    assert.throws(
      () => parseAddonManifest(makeBaseManifest({ strategy: 'composite', shimFiles: undefined })),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('enforces discriminated union and readonly immutability at compile time', () => {
    const valid = parseAddonManifest(makeBaseManifest());
    // @ts-expect-error AddonManifest properties are readonly
    valid.id = 'mutated';

    // @ts-expect-error ShimVariantAsset requires shimFiles
    const invalidShim: AddonManifest = {
      manifestVersion: 1,
      id: 'bad-shim',
      name: 'Bad Shim',
      version: '1.0.0',
      author: 'Test',
      description: 'Test',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'shim',
      variants: [
        {
          downloadUrl: 'https://example.com/a.zip',
          sha256: VALID_SHA,
        },
      ],
    };
    assert.equal(invalidShim.strategy, 'shim');
  });
});
