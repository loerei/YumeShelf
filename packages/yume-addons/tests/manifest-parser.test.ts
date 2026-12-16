import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as util from 'node:util';
import {
  AddonError,
  InMemoryAddonFileSystem,
  ShimFileCollisionError,
  compareSemver,
  isAddonError,
  isBlockedCredentialEnvVar,
  isValidSemver,
  parseAddonManifest,
  validateExternalExecutablePath,
  type AddonManifest,
  type AddonTaskRuntime,
  type AddonVariantAsset,
  type CompanionVariantAsset,
  type CompositeVariantAsset,
  type ShimVariantAsset,
  type TaskVariantAsset,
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

  it('rejects non-https URLs on readmeUrl, changelogUrl, licenseUrl, and downloadUrl and preserves valid licenseUrl', () => {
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
      assert.throws(
        () => parseAddonManifest(makeBaseManifest({ licenseUrl: badUrl })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }

    const parsed = parseAddonManifest(
      makeBaseManifest({ licenseUrl: 'https://raw.githubusercontent.com/yumeshelf/addon-xunity-autotranslator/main/LICENSE' })
    );
    assert.equal(
      parsed.licenseUrl,
      'https://raw.githubusercontent.com/yumeshelf/addon-xunity-autotranslator/main/LICENSE'
    );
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

  it('parses valid strategy: "task" manifest with actions, inputSchema, and progress formats', () => {
    const manifest = parseAddonManifest(
      makeBaseManifest({
        id: 'rpgm-pre-translator',
        strategy: 'task',
        shimFiles: undefined,
        entryPoint: 'bin/pre-translator.exe',
        actions: [
          {
            id: 'pre-translate',
            label: 'Pre-Translate',
            description: 'Translate game scripts ahead of time',
            argsTemplate: ['translate', '--dir', '{{gameDir}}', '--lang', '{{targetLang}}'],
            inputSchema: [
              {
                key: 'targetLang',
                type: 'select',
                label: 'Target Language',
                options: ['en', 'ja', 'zh'],
                default: 'en',
                required: true,
              },
              {
                key: 'concurrency',
                type: 'number',
                label: 'Concurrency',
                default: 4,
              },
            ],
            progressFormat: 'json-stream',
            mutatesGameFiles: true,
            cancellable: true,
          },
          {
            id: 'scan-only',
            label: 'Scan Strings',
            argsTemplate: ['scan', '{{gameDir}}'],
            progressFormat: 'regex',
            progressRegex: 'Progress:\\s*(\\d+)%(?:\\s*-\\s*(.+))?',
            mutatesGameFiles: false,
            cancellable: false,
          },
        ],
      })
    );

    assert.equal(manifest.strategy, 'task');
    if (manifest.strategy === 'task') {
      assert.equal(manifest.variants?.length, 1);
      assert.equal(manifest.variants?.[0].entryPoint, 'bin/pre-translator.exe');
      assert.equal(manifest.actions.length, 2);
      assert.equal(manifest.actions[0].id, 'pre-translate');
      assert.equal(manifest.actions[0].inputSchema?.[0].type, 'select');
      assert.equal(manifest.actions[1].progressFormat, 'regex');
      assert.equal(manifest.actions[1].mutatesGameFiles, false);
      assert.equal(manifest.actions[1].cancellable, false);
    }
  });

  it('rejects .bat and .cmd entryPoints on strategy: "task" manifests', () => {
    for (const badEntry of ['run.bat', 'scripts/run.CMD', 'tool.Bat']) {
      assert.throws(
        () =>
          parseAddonManifest(
            makeBaseManifest({
              strategy: 'task',
              shimFiles: undefined,
              entryPoint: badEntry,
              actions: [{ id: 'run', label: 'Run', argsTemplate: [] }],
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }
  });

  it('rejects invalid task actions, duplicate ids, oversized argsTemplate, and bad inputSchema', () => {
    const makeTask = (overrides: Record<string, unknown>) =>
      makeBaseManifest({
        strategy: 'task',
        shimFiles: undefined,
        entryPoint: 'bin/tool',
        actions: [{ id: 'run', label: 'Run', argsTemplate: ['--ok'] }],
        ...overrides,
      });

    // Empty actions
    assert.throws(
      () => parseAddonManifest(makeTask({ actions: [] })),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // Duplicate action id
    assert.throws(
      () =>
        parseAddonManifest(
          makeTask({
            actions: [
              { id: 'dup', label: 'One', argsTemplate: [] },
              { id: 'dup', label: 'Two', argsTemplate: [] },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // Invalid action slug
    assert.throws(
      () =>
        parseAddonManifest(
          makeTask({
            actions: [{ id: 'Bad_Slug!', label: 'Bad', argsTemplate: [] }],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // argsTemplate > 64 entries
    assert.throws(
      () =>
        parseAddonManifest(
          makeTask({
            actions: [{ id: 'big', label: 'Big', argsTemplate: Array.from({ length: 65 }, () => 'x') }],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // argsTemplate item > 1024 chars
    assert.throws(
      () =>
        parseAddonManifest(
          makeTask({
            actions: [{ id: 'long', label: 'Long', argsTemplate: ['a'.repeat(1025)] }],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // select input without options
    assert.throws(
      () =>
        parseAddonManifest(
          makeTask({
            actions: [
              {
                id: 'run',
                label: 'Run',
                argsTemplate: [],
                inputSchema: [{ key: 'mode', type: 'select', label: 'Mode', options: [] }],
              },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('rejects invalid progressFormat, oversized progressRegex, and catastrophic ReDoS patterns', () => {
    const makeRegexTask = (progressRegex: string | undefined, progressFormat: string = 'regex') =>
      makeBaseManifest({
        strategy: 'task',
        shimFiles: undefined,
        entryPoint: 'bin/tool',
        actions: [
          {
            id: 'run',
            label: 'Run',
            argsTemplate: [],
            progressFormat,
            ...(progressRegex !== undefined ? { progressRegex } : {}),
          },
        ],
      });

    // Invalid progressFormat
    assert.throws(
      () => parseAddonManifest(makeRegexTask(undefined, 'xml')),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // Missing progressRegex when progressFormat === 'regex'
    assert.throws(
      () => parseAddonManifest(makeRegexTask(undefined, 'regex')),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // Oversized progressRegex (>= 256 chars)
    assert.throws(
      () => parseAddonManifest(makeRegexTask('a'.repeat(256), 'regex')),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // Invalid regex syntax
    assert.throws(
      () => parseAddonManifest(makeRegexTask('([0-9]+', 'regex')),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    // Nested quantifier / ReDoS patterns
    for (const evil of ['(a+)+', '(a*)*', '([0-9]+){2,}', '(a|aa)+', '(\\d+)\\1']) {
      assert.throws(
        () => parseAddonManifest(makeRegexTask(evil, 'regex')),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
        `Expected ReDoS pattern "${evil}" to be rejected`
      );
    }
  });

  it('enforces compile-time narrowing for TaskAddonManifest and new task error codes', () => {
    // @ts-expect-error TaskAddonManifest requires actions
    const missingActions: AddonManifest = {
      manifestVersion: 1,
      id: 'bad-task',
      name: 'Bad Task',
      version: '1.0.0',
      author: 'Test',
      description: 'Test',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'task',
      variants: [
        {
          downloadUrl: 'https://example.com/tool.zip',
          sha256: VALID_SHA,
          entryPoint: 'bin/tool',
        },
      ],
    };
    assert.equal(missingActions.strategy, 'task');

    const err = new AddonError('TASK_GAME_ACTIVE_CONFLICT', 'Game is running');
    assert.equal(err.code, 'TASK_GAME_ACTIVE_CONFLICT');
  });

  it('validates credentialsSchema and rejects blocked env vars, mixed-case Path, > 16 fields, and duplicate effective env vars', () => {
    // Direct helper assertions
    for (const blocked of [
      'DYLD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'LD_AUDIT',
      'LD_PRELOAD',
      'PATHEXT',
      'NODE_EXTRA_CA_CERTS',
      'Path',
      'ComSpec',
      'ELECTRON_RUN_AS_NODE',
      'OPENSSL_CONF',
      'YUMESHELF_GAME_EXE',
      'YUMESHELF_GAME_DIR',
      'YUMESHELF_GAME_KEY',
      'YUMESHELF_HOST_PID',
      'YUMESHELF_ADDON_DATA_DIR',
      'YUMESHELF_EXTERNAL_EXE',
      'yumeshelf_addon_data_dir',
    ]) {
      assert.equal(
        isBlockedCredentialEnvVar(blocked),
        true,
        `Expected "${blocked}" to be blocked`
      );
    }
    assert.equal(isBlockedCredentialEnvVar('OPENAI_API_KEY'), false);
    assert.equal(isBlockedCredentialEnvVar('YUMESHELF_CREDENTIAL_API_KEY'), false);

    // Valid credentialsSchema on companion manifest
    const valid = parseAddonManifest(
      makeBaseManifest({
        strategy: 'companion',
        shimFiles: undefined,
        entryPoint: 'bin/companion.exe',
        credentialsSchema: [
          {
            key: 'api_key',
            label: 'API Key',
            description: 'Provider API key',
            envVar: 'OPENAI_API_KEY',
            required: true,
          },
          {
            key: 'org-id',
            label: 'Organization ID',
          },
        ],
      })
    );
    assert.equal(valid.credentialsSchema?.length, 2);

    // Blocked env vars in manifest
    for (const badEnv of [
      'DYLD_LIBRARY_PATH',
      'LD_AUDIT',
      'PATHEXT',
      'NODE_EXTRA_CA_CERTS',
      'PATH',
      'YUMESHELF_GAME_EXE',
      'YUMESHELF_GAME_DIR',
      'YUMESHELF_GAME_KEY',
      'YUMESHELF_HOST_PID',
      'YUMESHELF_ADDON_DATA_DIR',
      'YUMESHELF_EXTERNAL_EXE',
    ]) {
      assert.throws(
        () =>
          parseAddonManifest(
            makeBaseManifest({
              credentialsSchema: [{ key: 'k1', label: 'K1', envVar: badEnv }],
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
        `Expected manifest envVar "${badEnv}" to be rejected`
      );
    }

    // Duplicate effective env var: api_key and api-key both map to YUMESHELF_CREDENTIAL_API_KEY
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            credentialsSchema: [
              { key: 'api_key', label: 'Key 1' },
              { key: 'api-key', label: 'Key 2' },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // Explicit envVar colliding with default effective envVar
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            credentialsSchema: [
              { key: 'token', label: 'Token' },
              { key: 'other', label: 'Other', envVar: 'YUMESHELF_CREDENTIAL_TOKEN' },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // More than 16 credential fields
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            credentialsSchema: Array.from({ length: 17 }, (_, i) => ({
              key: `k_${i}`,
              label: `Key ${i}`,
            })),
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('validates optional authorUrl and repositoryUrl as strict https: URLs', () => {
    const withLinks = parseAddonManifest(
      makeBaseManifest({
        authorUrl: 'https://github.com/loerei',
        repositoryUrl: 'https://github.com/yumeshelf/addon-background-win32',
      })
    );
    assert.equal(withLinks.authorUrl, 'https://github.com/loerei');
    assert.equal(withLinks.repositoryUrl, 'https://github.com/yumeshelf/addon-background-win32');

    const withoutLinks = parseAddonManifest(makeBaseManifest());
    assert.equal(withoutLinks.authorUrl, undefined);
    assert.equal(withoutLinks.repositoryUrl, undefined);

    for (const field of ['authorUrl', 'repositoryUrl'] as const) {
      for (const bad of [
        'http://github.com/loerei',
        'javascript:alert(1)',
        'file:///C:/Windows/System32/calc.exe',
        'data:text/html,hi',
        '',
        '   ',
        'not-a-url',
        123,
      ]) {
        assert.throws(
          () => parseAddonManifest(makeBaseManifest({ [field]: bad })),
          (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
          `Expected ${field}=${String(bad)} to be rejected`
        );
      }
    }
  });

  it('allows omitting downloadUrl and sha256 only when source is "local"', () => {
    const rawVariantManifest = {
      manifestVersion: 1,
      id: 'local-companion',
      name: 'Local Companion',
      version: '1.0.0',
      author: 'loerei',
      description: 'Local test companion',
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'companion',
      variants: [
        {
          id: 'win32-x64',
          os: ['win32'],
          arch: ['x64'],
          entryPoint: 'helper.exe',
        },
      ],
    };

    assert.throws(
      () => parseAddonManifest(rawVariantManifest),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    const parsedLocal = parseAddonManifest(rawVariantManifest, { source: 'local' });
    assert.equal(parsedLocal.strategy, 'companion');
    assert.equal(parsedLocal.variants?.[0].downloadUrl, '');
    assert.equal(parsedLocal.variants?.[0].sha256, '');
    assert.equal(parsedLocal.variants?.[0].entryPoint, 'helper.exe');

    const parsedFlatLocal = parseAddonManifest(
      {
        manifestVersion: 1,
        id: 'local-flat',
        name: 'Local Flat',
        version: '1.0.0',
        author: 'loerei',
        description: 'Local flat companion',
        engineCompatibility: ['Unity'],
        category: 'utility',
        strategy: 'companion',
        entryPoint: 'helper.exe',
      },
      { source: 'local' }
    );
    assert.equal(parsedFlatLocal.strategy, 'companion');
    assert.equal(parsedFlatLocal.variants?.[0].downloadUrl, '');
    assert.equal(parsedFlatLocal.variants?.[0].sha256, '');
    assert.equal(parsedFlatLocal.variants?.[0].entryPoint, 'helper.exe');

    // Invalid explicit downloadUrl or sha256 is still rejected in local mode
    assert.throws(
      () =>
        parseAddonManifest(
          {
            ...rawVariantManifest,
            variants: [{ entryPoint: 'helper.exe', downloadUrl: 'http://example.com/a.zip' }],
          },
          { source: 'local' }
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    assert.throws(
      () =>
        parseAddonManifest(
          {
            ...rawVariantManifest,
            variants: [{ entryPoint: 'helper.exe', sha256: 'not-a-sha256' }],
          },
          { source: 'local' }
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('validates shimRoot and shimTemplates in variants[] and top-level manifests', () => {
    const valid = parseAddonManifest(
      makeBaseManifest({
        downloadUrl: undefined,
        sha256: undefined,
        shimFiles: undefined,
        variants: [
          {
            id: 'mono-x64',
            os: ['win32'],
            arch: ['x64'],
            engineVariant: 'mono',
            downloadUrl: 'https://github.com/yumeshelf/addon-xunity/releases/download/v1.0.0/xunity.zip',
            sha256: VALID_SHA,
            shimRoot: 'variants/mono-x64',
            shimFiles: ['winhttp.dll', 'BepInEx/core/BepInEx.dll'],
            shimTemplates: [
              {
                source: 'templates/AutoTranslatorConfig.ini',
                target: 'BepInEx/config/AutoTranslatorConfig.ini',
              },
            ],
          },
        ],
      })
    );
    assert.equal(valid.strategy, 'shim');
    assert.equal(valid.variants[0].shimRoot, 'variants/mono-x64');
    assert.deepEqual(valid.variants[0].shimTemplates, [
      {
        source: 'templates/AutoTranslatorConfig.ini',
        target: 'BepInEx/config/AutoTranslatorConfig.ini',
      },
    ]);

    // Top-level single-variant manifest forwards shimRoot and shimTemplates
    const topLevel = parseAddonManifest(
      makeBaseManifest({
        shimRoot: 'payload/win32',
        shimFiles: ['winhttp.dll'],
        shimTemplates: [{ source: 'config.ini.tpl', target: 'config.ini' }],
      })
    );
    assert.equal(topLevel.strategy, 'shim');
    assert.equal(topLevel.variants[0].shimRoot, 'payload/win32');
    assert.deepEqual(topLevel.variants[0].shimTemplates, [
      { source: 'config.ini.tpl', target: 'config.ini' },
    ]);

    // Composite strategy with shimTemplates and no shimFiles is valid
    const compositeTemplateOnly = parseAddonManifest(
      makeBaseManifest({
        strategy: 'composite',
        shimFiles: undefined,
        shimRoot: 'payload',
        shimTemplates: [{ source: 'tpl.ini', target: 'out.ini' }],
      })
    );
    assert.equal(compositeTemplateOnly.strategy, 'composite');

    // Invalid shimRoot values
    for (const badRoot of ['', '   ', '/abs/path', '../escape', 'a/../b', 'C:drive', 'foo:bar', 'a\\b', 'bad\0root']) {
      assert.throws(
        () => parseAddonManifest(makeBaseManifest({ shimRoot: badRoot })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
        `Expected shimRoot "${badRoot}" to be rejected`
      );
    }

    // Invalid shimTemplates: traversal, duplicate targets, overlap with shimFiles
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            shimTemplates: [{ source: '../secret.ini', target: 'out.ini' }],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            shimTemplates: [
              { source: 'a.tpl', target: 'BepInEx/config/a.ini' },
              { source: 'b.tpl', target: './BepInEx/config/a.ini' },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            shimFiles: ['BepInEx/config/a.ini'],
            shimTemplates: [{ source: 'a.tpl', target: 'BepInEx/config/a.ini' }],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('parses manifest-only companion and task add-ons declaring externalExecutable and enforces allowedFileNames guards', () => {
    const companionManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'luna-companion',
      name: 'LunaTranslator',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'External companion',
      engineCompatibility: '*',
      category: 'translation',
      strategy: 'companion',
      externalExecutable: {
        label: 'LunaTranslator executable',
        description: 'Select LunaTranslator.exe',
        allowedFileNames: ['LunaTranslator.exe'],
        required: true,
      },
    });
    assert.equal(companionManifest.strategy, 'companion');
    assert.equal(companionManifest.variants, undefined);
    assert.deepEqual(companionManifest.externalExecutable, {
      label: 'LunaTranslator executable',
      description: 'Select LunaTranslator.exe',
      allowedFileNames: ['LunaTranslator.exe'],
      required: true,
    });

    const taskManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'external-ocr',
      name: 'External OCR',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'External task runner',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'task',
      externalExecutable: {
        label: 'OCR CLI',
        allowedFileNames: ['ocr-cli.exe', 'ocr-cli'],
      },
      actions: [{ id: 'scan', label: 'Scan', argsTemplate: ['--dir', '{{gameDir}}'] }],
    });
    assert.equal(taskManifest.strategy, 'task');
    assert.equal(taskManifest.variants, undefined);

    // Variant with omitted entryPoint is allowed when externalExecutable is declared
    const variantNoEntry = parseAddonManifest({
      manifestVersion: 1,
      id: 'companion-with-assets',
      name: 'Companion Assets',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Companion with assets only',
      engineCompatibility: '*',
      category: 'translation',
      strategy: 'companion',
      externalExecutable: { label: 'Tool' },
      variants: [
        {
          downloadUrl: 'https://example.com/assets.zip',
          sha256: 'a'.repeat(64),
          companionArgs: ['--silent'],
        },
      ],
    });
    assert.equal(variantNoEntry.strategy, 'companion');
    assert.equal(variantNoEntry.variants?.[0]?.entryPoint, undefined);

    // Omitting variants or entryPoint without externalExecutable still fails
    assert.throws(
      () =>
        parseAddonManifest({
          manifestVersion: 1,
          id: 'missing-ext',
          name: 'Missing Ext',
          version: '1.0.0',
          author: 'YumeShelf',
          description: 'No external exe',
          engineCompatibility: '*',
          category: 'utility',
          strategy: 'companion',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // Reject .bat/.cmd and path separators/traversal in allowedFileNames
    for (const badName of ['run.bat', 'RUN.CMD', '../tool.exe', 'dir/tool.exe', 'dir\\tool.exe', '']) {
      assert.throws(
        () =>
          parseAddonManifest({
            manifestVersion: 1,
            id: 'bad-ext',
            name: 'Bad Ext',
            version: '1.0.0',
            author: 'YumeShelf',
            description: 'Invalid allowedFileNames',
            engineCompatibility: '*',
            category: 'utility',
            strategy: 'companion',
            externalExecutable: { label: 'Tool', allowedFileNames: [badName] },
          }),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
        `Expected allowedFileNames "${badName}" to be rejected`
      );
    }
  });

  it('validateExternalExecutablePath validates regular files, rejects .bat/.cmd symlinks, directories, missing files, and disallowed basenames', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/tools/luna', { recursive: true });
    await fs.writeFile('/tools/luna/LunaTranslator.exe', Buffer.from('MZ'));
    await fs.writeFile('/tools/luna/evil.bat', Buffer.from('@echo off'));
    fs.addSymlink('/tools/luna/sneaky.exe', '/tools/luna/evil.bat');

    // Valid match (case-insensitive)
    const resolved = await validateExternalExecutablePath(fs, '/tools/luna/LunaTranslator.exe', {
      label: 'Luna',
      allowedFileNames: ['lunatranslator.exe'],
    });
    assert.equal(resolved, '/tools/luna/LunaTranslator.exe');

    // Missing file -> EXTERNAL_EXECUTABLE_MISSING
    await assert.rejects(
      () => validateExternalExecutablePath(fs, '/tools/luna/missing.exe'),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_MISSING'
    );

    // Empty path -> EXTERNAL_EXECUTABLE_MISSING
    await assert.rejects(
      () => validateExternalExecutablePath(fs, '   '),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_MISSING'
    );

    // Directory -> EXTERNAL_EXECUTABLE_INVALID
    await assert.rejects(
      () => validateExternalExecutablePath(fs, '/tools/luna'),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );

    // Direct .bat and symlink resolving to .bat -> EXTERNAL_EXECUTABLE_INVALID
    await assert.rejects(
      () => validateExternalExecutablePath(fs, '/tools/luna/evil.bat'),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );
    await assert.rejects(
      () => validateExternalExecutablePath(fs, '/tools/luna/sneaky.exe'),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );

    // Disallowed basename -> EXTERNAL_EXECUTABLE_INVALID
    await assert.rejects(
      () =>
        validateExternalExecutablePath(fs, '/tools/luna/LunaTranslator.exe', {
          label: 'Other',
          allowedFileNames: ['OtherTool.exe'],
        }),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );
  });

  it('validates TaskVariantAsset.runtime across variants[], top-level, registry/local, non-task strategies, and externalExecutable', () => {
    const makeTaskBase = (overrides: Record<string, unknown> = {}) =>
      makeBaseManifest({
        id: 'node-task-addon',
        strategy: 'task',
        shimFiles: undefined,
        actions: [{ id: 'run', label: 'Run', argsTemplate: ['--dir', '{{gameDir}}'] }],
        ...overrides,
      });

    // Valid runtime: 'node' with .mjs/.cjs/.js and uppercase .MJS/.CJS/.JS (top-level & variants[])
    for (const ext of ['.mjs', '.cjs', '.js', '.MJS', '.CJS', '.JS']) {
      const topLevel = parseAddonManifest(
        makeTaskBase({
          entryPoint: `dist/cli${ext}`,
          runtime: 'node',
        })
      );
      assert.equal(topLevel.strategy, 'task');
      assert.equal(topLevel.variants?.[0]?.runtime, 'node');
      assert.equal(topLevel.variants?.[0]?.entryPoint, `dist/cli${ext}`);

      const viaVariants = parseAddonManifest(
        makeTaskBase({
          downloadUrl: undefined,
          sha256: undefined,
          variants: [
            {
              downloadUrl: 'https://example.com/addon.zip',
              sha256: VALID_SHA,
              entryPoint: `dist/cli${ext}`,
              runtime: 'node',
            },
          ],
        })
      );
      assert.equal(viaVariants.strategy, 'task');
      assert.equal(viaVariants.variants?.[0]?.runtime, 'node');
    }

    // Explicit normalized runtime assertions: 'native' and omitted (undefined) across variants[] & top-level (registry & local)
    const registryTopNative = parseAddonManifest(
      makeTaskBase({ entryPoint: 'bin/tool.exe', runtime: 'native' }),
      { source: 'registry' }
    );
    assert.equal(registryTopNative.strategy, 'task');
    assert.equal(registryTopNative.variants?.[0]?.runtime, 'native');

    const registryTopOmitted = parseAddonManifest(
      makeTaskBase({ entryPoint: 'bin/tool.exe' }),
      { source: 'registry' }
    );
    assert.equal(registryTopOmitted.strategy, 'task');
    assert.equal(registryTopOmitted.variants?.[0]?.runtime, undefined);

    const registryVariantsMixed = parseAddonManifest(
      makeTaskBase({
        downloadUrl: undefined,
        sha256: undefined,
        variants: [
          { downloadUrl: 'https://example.com/a.zip', sha256: VALID_SHA, entryPoint: 'dist/a.mjs', runtime: 'node' },
          { downloadUrl: 'https://example.com/b.zip', sha256: VALID_SHA, entryPoint: 'bin/b.exe', runtime: 'native' },
          { downloadUrl: 'https://example.com/c.zip', sha256: VALID_SHA, entryPoint: 'bin/c.exe' },
        ],
      }),
      { source: 'registry' }
    );
    assert.equal(registryVariantsMixed.strategy, 'task');
    assert.equal(registryVariantsMixed.variants?.[0]?.runtime, 'node');
    assert.equal(registryVariantsMixed.variants?.[1]?.runtime, 'native');
    assert.equal(registryVariantsMixed.variants?.[2]?.runtime, undefined);

    const localTopNode = parseAddonManifest(
      makeTaskBase({
        downloadUrl: undefined,
        sha256: undefined,
        entryPoint: 'dist/cli.mjs',
        runtime: 'node',
      }),
      { source: 'local' }
    );
    assert.equal(localTopNode.strategy, 'task');
    assert.equal(localTopNode.variants?.[0]?.runtime, 'node');

    const localTopNative = parseAddonManifest(
      makeTaskBase({
        downloadUrl: undefined,
        sha256: undefined,
        entryPoint: 'bin/tool.exe',
        runtime: 'native',
      }),
      { source: 'local' }
    );
    assert.equal(localTopNative.strategy, 'task');
    assert.equal(localTopNative.variants?.[0]?.runtime, 'native');

    const localTopOmitted = parseAddonManifest(
      makeTaskBase({
        downloadUrl: undefined,
        sha256: undefined,
        entryPoint: 'bin/tool.exe',
      }),
      { source: 'local' }
    );
    assert.equal(localTopOmitted.strategy, 'task');
    assert.equal(localTopOmitted.variants?.[0]?.runtime, undefined);

    const localVariants = parseAddonManifest(
      makeTaskBase({
        downloadUrl: undefined,
        sha256: undefined,
        variants: [
          { entryPoint: 'dist/cli.mjs', runtime: 'node' },
          { entryPoint: 'bin/tool.exe', runtime: 'native' },
          { entryPoint: 'bin/default.exe' },
        ],
      }),
      { source: 'local' }
    );
    assert.equal(localVariants.strategy, 'task');
    assert.equal(localVariants.variants?.[0]?.runtime, 'node');
    assert.equal(localVariants.variants?.[1]?.runtime, 'native');
    assert.equal(localVariants.variants?.[2]?.runtime, undefined);

    // Reject unknown runtime value (top-level & variants[])
    for (const badRuntime of ['python', 'deno', '', 123, null]) {
      assert.throws(
        () => parseAddonManifest(makeTaskBase({ entryPoint: 'dist/cli.mjs', runtime: badRuntime })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
      assert.throws(
        () =>
          parseAddonManifest(
            makeTaskBase({
              downloadUrl: undefined,
              sha256: undefined,
              variants: [
                {
                  downloadUrl: 'https://example.com/a.zip',
                  sha256: VALID_SHA,
                  entryPoint: 'dist/cli.mjs',
                  runtime: badRuntime,
                },
              ],
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }

    // Reject both runtime: 'node' and runtime: 'native' on shim/companion/launch-args/composite
    const nonTaskCases: readonly Record<string, unknown>[] = [
      makeBaseManifest({ strategy: 'shim', shimFiles: ['a.dll'] }),
      makeBaseManifest({ strategy: 'companion', shimFiles: undefined, entryPoint: 'dist/cli.mjs' }),
      makeBaseManifest({ strategy: 'launch-args', shimFiles: undefined, launchArgs: ['--foo'] }),
      makeBaseManifest({ strategy: 'composite', shimFiles: ['a.dll'], entryPoint: 'dist/cli.mjs' }),
    ];
    for (const runtime of ['node', 'native'] as const) {
      for (const nonTask of nonTaskCases) {
        assert.throws(
          () => parseAddonManifest({ ...nonTask, runtime }),
          (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
          `Expected strategy=${String(nonTask.strategy)} with top-level runtime=${runtime} to be rejected`
        );
        assert.throws(
          () =>
            parseAddonManifest({
              ...nonTask,
              downloadUrl: undefined,
              sha256: undefined,
              shimFiles: undefined,
              entryPoint: undefined,
              variants: [
                {
                  downloadUrl: 'https://example.com/a.zip',
                  sha256: VALID_SHA,
                  ...(nonTask.shimFiles !== undefined ? { shimFiles: nonTask.shimFiles } : {}),
                  ...(nonTask.entryPoint !== undefined ? { entryPoint: nonTask.entryPoint } : {}),
                  runtime,
                },
              ],
            }),
          (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
          `Expected strategy=${String(nonTask.strategy)} with variant runtime=${runtime} to be rejected`
        );
      }
    }

    // Reject runtime: 'node' without entryPoint
    assert.throws(
      () => parseAddonManifest(makeTaskBase({ runtime: 'node' })),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // Reject runtime: 'node' with .exe / .bat / .sh
    for (const badEntry of ['bin/tool.exe', 'scripts/run.bat', 'scripts/run.sh']) {
      assert.throws(
        () => parseAddonManifest(makeTaskBase({ entryPoint: badEntry, runtime: 'node' })),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID',
        `Expected runtime=node with entryPoint="${badEntry}" to be rejected`
      );
    }

    // Reject top-level runtime: 'node' alongside variants[]
    assert.throws(
      () =>
        parseAddonManifest(
          makeTaskBase({
            downloadUrl: undefined,
            sha256: undefined,
            runtime: 'node',
            variants: [
              {
                downloadUrl: 'https://example.com/a.zip',
                sha256: VALID_SHA,
                entryPoint: 'dist/cli.mjs',
              },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // Reject top-level runtime: 'node' / 'invalid' on registry manifest-only launch-args & externalExecutable-only companion/task
    for (const badRuntime of ['node', 'invalid']) {
      assert.throws(
        () =>
          parseAddonManifest(
            {
              manifestVersion: 1,
              id: 'manifest-only-launch',
              name: 'Launch Args',
              version: '1.0.0',
              author: 'YumeShelf',
              description: 'Manifest-only launch-args',
              engineCompatibility: '*',
              category: 'utility',
              strategy: 'launch-args',
              launchArgs: ['--flag'],
              runtime: badRuntime,
            },
            { source: 'registry' }
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
      assert.throws(
        () =>
          parseAddonManifest(
            {
              manifestVersion: 1,
              id: 'ext-only-companion',
              name: 'External Companion',
              version: '1.0.0',
              author: 'YumeShelf',
              description: 'External-only companion',
              engineCompatibility: '*',
              category: 'utility',
              strategy: 'companion',
              externalExecutable: { label: 'Tool' },
              runtime: badRuntime,
            },
            { source: 'registry' }
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
      assert.throws(
        () =>
          parseAddonManifest(
            {
              manifestVersion: 1,
              id: 'ext-only-task',
              name: 'External Task',
              version: '1.0.0',
              author: 'YumeShelf',
              description: 'External-only task',
              engineCompatibility: '*',
              category: 'utility',
              strategy: 'task',
              externalExecutable: { label: 'Tool' },
              actions: [{ id: 'run', label: 'Run', argsTemplate: [] }],
              runtime: badRuntime,
            },
            { source: 'registry' }
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }

    // Under source: 'local', reject orphan top-level runtime: 'native' without entryPoint/variants[]
    assert.throws(
      () =>
        parseAddonManifest(
          makeTaskBase({
            downloadUrl: undefined,
            sha256: undefined,
            externalExecutable: { label: 'Tool' },
            runtime: 'native',
          }),
          { source: 'local' }
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // strategy: 'task' with externalExecutable: reject variants[] having runtime: 'node' without entryPoint, accept with dist/wrapper.mjs
    assert.throws(
      () =>
        parseAddonManifest(
          makeTaskBase({
            downloadUrl: undefined,
            sha256: undefined,
            externalExecutable: { label: 'External CLI' },
            variants: [
              {
                downloadUrl: 'https://example.com/a.zip',
                sha256: VALID_SHA,
                runtime: 'node',
              },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    const extWithNodeWrapper = parseAddonManifest(
      makeTaskBase({
        downloadUrl: undefined,
        sha256: undefined,
        externalExecutable: { label: 'External CLI' },
        variants: [
          {
            downloadUrl: 'https://example.com/a.zip',
            sha256: VALID_SHA,
            entryPoint: 'dist/wrapper.mjs',
            runtime: 'node',
          },
        ],
      })
    );
    assert.equal(extWithNodeWrapper.strategy, 'task');
    assert.equal(extWithNodeWrapper.variants?.[0]?.runtime, 'node');
    assert.equal(extWithNodeWrapper.variants?.[0]?.entryPoint, 'dist/wrapper.mjs');
  });

  it('hardens parseConfigSchema ingress validation and preserves valid falsy defaults and boolean required', () => {
    const valid = parseAddonManifest(
      makeBaseManifest({
        configSchema: [
          { key: 'prefix', type: 'string', label: 'Prefix', default: '', required: false },
          { key: 'threads', type: 'number', label: 'Threads', default: 0, required: true },
          { key: 'dryRun', type: 'boolean', label: 'Dry Run', default: false },
        ],
      })
    );
    assert.deepEqual(valid.configSchema, [
      { key: 'prefix', type: 'string', label: 'Prefix', default: '', required: false },
      { key: 'threads', type: 'number', label: 'Threads', default: 0, required: true },
      { key: 'dryRun', type: 'boolean', label: 'Dry Run', default: false },
    ]);

    // Duplicate configSchema[].key
    assert.throws(
      () =>
        parseAddonManifest(
          makeBaseManifest({
            configSchema: [
              { key: 'model', type: 'string', label: 'Model 1' },
              { key: 'model', type: 'string', label: 'Model 2' },
            ],
          })
        ),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // Forbidden configSchema[].key
    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(
        () =>
          parseAddonManifest(
            makeBaseManifest({
              configSchema: [{ key: forbidden, type: 'string', label: 'Bad' }],
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }

    // Non-boolean configSchema[].required
    for (const badReq of ['true', 1, 0, null, {}]) {
      assert.throws(
        () =>
          parseAddonManifest(
            makeBaseManifest({
              configSchema: [{ key: 'k', type: 'string', label: 'K', required: badReq }],
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }

    // Non-primitive / non-finite / NUL-containing configSchema[].default
    for (const badDefault of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, {}, [], 'bad\0val']) {
      assert.throws(
        () =>
          parseAddonManifest(
            makeBaseManifest({
              configSchema: [{ key: 'k', type: 'string', label: 'K', default: badDefault }],
            })
          ),
        (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
      );
    }
  });
});

function _typeContractChecks(): void {
  const nativeRuntime: AddonTaskRuntime = 'native';
  const nodeRuntime: AddonTaskRuntime = 'node';

  const validNativeTaskVariant: TaskVariantAsset = {
    downloadUrl: 'https://example.com/a.zip',
    sha256: VALID_SHA,
    entryPoint: 'bin/tool.exe',
    runtime: nativeRuntime,
  };
  const validNodeTaskVariant: TaskVariantAsset = {
    downloadUrl: 'https://example.com/b.zip',
    sha256: VALID_SHA,
    entryPoint: 'dist/cli.mjs',
    runtime: nodeRuntime,
  };

  // @ts-expect-error TaskVariantAsset.runtime is readonly
  validNodeTaskVariant.runtime = 'native';

  const invalidRuntimeTaskVariant: TaskVariantAsset = {
    downloadUrl: 'https://example.com/c.zip',
    sha256: VALID_SHA,
    entryPoint: 'script.py',
    // @ts-expect-error runtime must be 'native' | 'node'
    runtime: 'python',
  };

  const invalidBaseVariant: AddonVariantAsset = {
    downloadUrl: 'https://example.com/d.zip',
    sha256: VALID_SHA,
    // @ts-expect-error runtime is declared exclusively on TaskVariantAsset
    runtime: 'node',
  };

  const invalidShimVariant: ShimVariantAsset = {
    downloadUrl: 'https://example.com/e.zip',
    sha256: VALID_SHA,
    shimFiles: ['a.dll'],
    // @ts-expect-error runtime is declared exclusively on TaskVariantAsset
    runtime: 'node',
  };

  const invalidCompanionVariant: CompanionVariantAsset = {
    downloadUrl: 'https://example.com/f.zip',
    sha256: VALID_SHA,
    entryPoint: 'helper.exe',
    // @ts-expect-error runtime is declared exclusively on TaskVariantAsset
    runtime: 'node',
  };

  const invalidCompositeVariant: CompositeVariantAsset = {
    downloadUrl: 'https://example.com/g.zip',
    sha256: VALID_SHA,
    shimFiles: ['a.dll'],
    // @ts-expect-error runtime is declared exclusively on TaskVariantAsset
    runtime: 'node',
  };

  void [
    validNativeTaskVariant,
    validNodeTaskVariant,
    invalidRuntimeTaskVariant,
    invalidBaseVariant,
    invalidShimVariant,
    invalidCompanionVariant,
    invalidCompositeVariant,
  ];
}
void _typeContractChecks;
