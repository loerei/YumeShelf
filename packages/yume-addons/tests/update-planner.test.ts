import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  executePlannedAddonUpdates,
  planAddonUpdates,
  type AddonManifest,
  type InstalledAddonRecord,
} from '../dist/index.js';

function makeManifest(id: string, version: string, minAppVersion?: string): AddonManifest {
  return {
    manifestVersion: 1,
    id,
    name: id,
    version,
    author: 'Tester',
    description: 'Test addon',
    engineCompatibility: ['Unity'],
    category: 'utility',
    strategy: 'shim',
    ...(minAppVersion ? { minAppVersion } : {}),
    variants: [
      {
        id: 'default',
        downloadUrl: `https://example.com/${id}-${version}.zip`,
        sha256: 'a'.repeat(64),
        shimFiles: ['shim.dll'],
      },
    ],
  };
}

function makeInstalled(
  id: string,
  version: string,
  autoUpdate: boolean
): InstalledAddonRecord {
  return {
    id,
    version,
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate,
    manifest: makeManifest(id, version),
  };
}

describe('update-planner', () => {
  it('partitions auto-update candidates and manual/blocked available updates while filtering up-to-date and minAppVersion-locked items', async () => {
    const installed: InstalledAddonRecord[] = [
      makeInstalled('auto-eligible', '1.0.0', true),
      makeInstalled('auto-blocked', '1.0.0', true),
      makeInstalled('manual-only', '1.0.0', false),
      makeInstalled('up-to-date', '2.0.0', true),
      makeInstalled('app-too-old', '1.0.0', true),
      makeInstalled('local-only', '1.0.0', true),
    ];

    const catalog: AddonManifest[] = [
      makeManifest('auto-eligible', '1.1.0'),
      makeManifest('auto-blocked', '1.1.0'),
      makeManifest('manual-only', '1.2.0'),
      makeManifest('up-to-date', '2.0.0'),
      makeManifest('app-too-old', '2.0.0', '99.0.0'),
    ];

    const plan = await planAddonUpdates({
      installed,
      catalog,
      appVersion: '2.11.0',
      isAddonBlocked: (id) => id === 'auto-blocked',
    });

    assert.deepEqual(
      plan.autoUpdateCandidates.map((c) => c.addonId),
      ['auto-eligible']
    );
    assert.deepEqual(plan.availableAddonIds, ['auto-blocked', 'manual-only']);
  });

  it('executes bounded concurrency batches and summarizes updated, failed, and available IDs', async () => {
    const installed = [
      makeInstalled('ok-1', '1.0.0', true),
      makeInstalled('fail-2', '1.0.0', true),
      makeInstalled('ok-3', '1.0.0', true),
      makeInstalled('ok-4', '1.0.0', true),
      makeInstalled('manual-5', '1.0.0', false),
    ];
    const catalog = installed.map((r) => makeManifest(r.id, '2.0.0'));

    let active = 0;
    let maxActive = 0;
    const errorIds: string[] = [];

    const summary = await executePlannedAddonUpdates({
      installed,
      catalog,
      appVersion: '2.11.0',
      concurrency: 2,
      applyUpdate: async ({ addonId }) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        if (addonId === 'fail-2') {
          throw new Error('checksum mismatch');
        }
      },
      onUpdateError: ({ addonId }) => {
        errorIds.push(addonId);
      },
    });

    assert.equal(maxActive, 2);
    assert.deepEqual(errorIds, ['fail-2']);
    assert.deepEqual(summary.updatedAddonIds, ['ok-1', 'ok-3', 'ok-4']);
    assert.deepEqual(summary.failedAddonIds, ['fail-2']);
    assert.deepEqual(summary.availableAddonIds, ['manual-5', 'fail-2']);
  });

  it('stops scheduling remaining batches when aborted and leaves unstarted candidates in availableAddonIds', async () => {
    const controller = new AbortController();
    const installed = [
      makeInstalled('a1', '1.0.0', true),
      makeInstalled('a2', '1.0.0', true),
    ];
    const catalog = installed.map((r) => makeManifest(r.id, '2.0.0'));

    const summary = await executePlannedAddonUpdates({
      installed,
      catalog,
      appVersion: '2.11.0',
      concurrency: 1,
      signal: controller.signal,
      applyUpdate: async () => {
        controller.abort();
      },
    });

    assert.deepEqual(summary.updatedAddonIds, ['a1']);
    assert.deepEqual(summary.availableAddonIds, ['a2']);
    assert.deepEqual(summary.failedAddonIds, []);
  });
});
