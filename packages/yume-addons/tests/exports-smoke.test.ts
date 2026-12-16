import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

describe('@yumeshelf/addons dual-format exports smoke test', () => {
  it('exports core runtime symbols from both ESM and CJS builds with cross-realm isAddonError()', async () => {
    const esm = await import('../dist/index.js');
    const cjs = require('../dist/index.cjs') as typeof esm;

    const requiredExports = [
      'parseAddonManifest',
      'AddonError',
      'ShimFileCollisionError',
      'isAddonError',
      'InMemoryAddonFileSystem',
      'NodeAddonFileSystem',
      'SSRFValidator',
      'safeFetch',
      'AddonRegistryClient',
      'InstalledAddonStore',
      'ZipExtractor',
      'AddonInstaller',
      'LocalArchiveImporter',
      'resolveContainedAddonDataPath',
      'AddonLifecycleEngine',
      'CompanionSupervisor',
      'TaskRunnerService',
      'interpolateTaskArgs',
      'validateTaskActionInputs',
      'LineBufferedProgressParser',
      'redactSecretValues',
      'createSecretRedactor',
      'isBlockedCredentialEnvVar',
      'validateExternalExecutablePath',
      'planAddonUpdates',
      'executePlannedAddonUpdates',
      'SentRequestsStore',
      'validateHttpOrHttpsUrl',
      'buildGitHubSearchIssueUrl',
      'buildGitHubDraftIssueUrl',
      'AddonDocFetcher',
      'normalizeGameDirPath',
      'resolveDefaultAddonDataDir',
      'AddonCatalogCoordinator',
      'AddonSessionCoordinator',
    ] as const;

    for (const key of requiredExports) {
      assert.equal(typeof esm[key], 'function', `ESM missing export ${key}`);
      assert.equal(typeof cjs[key], 'function', `CJS missing export ${key}`);
    }

    assert.equal(esm.DEFAULT_FETCH_TIMEOUT_MS, 30_000);
    assert.equal(cjs.DEFAULT_FETCH_TIMEOUT_MS, 30_000);
    assert.equal(esm.DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS, 5_000);
    assert.equal(cjs.DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS, 5_000);
    assert.equal(esm.DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES, 16 * 1024 ** 3);
    assert.equal(cjs.DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES, 16 * 1024 ** 3);
    assert.equal(esm.DEFAULT_MAX_ENTRY_BUFFER_BYTES, 16 * 1024 * 1024);
    assert.equal(cjs.DEFAULT_MAX_ENTRY_BUFFER_BYTES, 16 * 1024 * 1024);
    assert.equal(esm.SENT_REQUESTS_SCHEMA_VERSION, 1);
    assert.equal(cjs.SENT_REQUESTS_SCHEMA_VERSION, 1);
    assert.equal(esm.MAX_ADDON_DOC_BYTES, 1_048_576);
    assert.equal(cjs.MAX_ADDON_DOC_BYTES, 1_048_576);
    assert.equal(esm.MAX_AUTO_UPDATE_CONCURRENCY, 3);
    assert.equal(cjs.MAX_AUTO_UPDATE_CONCURRENCY, 3);
    assert.equal(esm.MAX_RECOVERY_CONCURRENCY, 16);
    assert.equal(cjs.MAX_RECOVERY_CONCURRENCY, 16);
    assert.equal(esm.MIGRATED_AUTO_INSTALL_ALLOWLIST instanceof Set, true);
    assert.equal(cjs.MIGRATED_AUTO_INSTALL_ALLOWLIST instanceof Set, true);
    assert.equal(esm.MIGRATED_AUTO_INSTALL_ALLOWLIST.has('background-chromium'), true);
    assert.equal(cjs.MIGRATED_AUTO_INSTALL_ALLOWLIST.has('xunity-autotranslator'), true);

    const cjsErr = new cjs.AddonError('MANIFEST_INVALID', 'x');
    const esmCollision = new esm.ShimFileCollisionError(['a', 'b'], 'foo.dll');

    assert.equal(esm.isAddonError(cjsErr), true);
    assert.equal(cjs.isAddonError(esmCollision), true);
    assert.equal(esm.isAddonError(new Error('plain')), false);
    assert.equal(cjs.isAddonError(null), false);
  });
});
