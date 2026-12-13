import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { AddonManifest, GameAddonConfig, InstalledAddonRecord } from '@yumeshelf/addons';
import type {
  AddonCatalogIpcResult,
  ElectronAPI,
  GameAddonCompatibilityIpcEntry,
} from '../../../shared/types/ipc';
import { LibraryStateProvider } from '../../context/LibraryStateContext';
import { OverlayProvider } from '../../providers/OverlayProvider';
import { createUiRuntimeState } from '../../state/ui-runtime-state';
import { AddonsManagerModal } from './AddonsManagerModal';

type GameTabTestElectronAPI = Pick<
  ElectronAPI,
  | 'getAppVersion'
  | 'listAddonCatalog'
  | 'listInstalledAddons'
  | 'listAddonsForGame'
  | 'installAddon'
  | 'uninstallAddon'
  | 'setAddonPinned'
  | 'setGameAddonConfig'
  | 'onAddonInstallProgress'
  | 'listSentAddonRequests'
>;

function makeManifest(overrides: Partial<AddonManifest> = {}): AddonManifest {
  return {
    manifestVersion: 1,
    id: 'addon-exact',
    name: 'Exact Addon',
    version: '1.2.0',
    author: 'Alice',
    description: 'Compatible add-on.',
    engineCompatibility: ['Unity'],
    category: 'translation',
    strategy: 'launch-args',
    ...overrides,
  } as AddonManifest;
}

function makeInstalled(overrides: Partial<InstalledAddonRecord> = {}): InstalledAddonRecord {
  const manifest = overrides.manifest ?? makeManifest({ id: overrides.id ?? 'addon-exact' });
  return {
    id: manifest.id,
    version: manifest.version,
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    manifest,
    ...overrides,
  };
}

describe('AddonsGameTab (via AddonsManagerModal)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders partial-unverified warning badge, opt-in Show incompatible override, settings preservation on toggle, active-game lock, and Parent Target Filtering without stopPropagation', async () => {
    const store = createUiRuntimeState();
    store.setAllGames([
      {
        gameKey: 'game-unity-1',
        gameId: '100',
        name: 'Unity Game',
        engine: 'Unity',
        isRunning: false,
        addons: [
          {
            addonId: 'addon-exact',
            enabled: false,
            settings: { targetLang: 'ja', timeoutMs: 3000 },
          },
        ],
      },
    ]);

    const exactRecord = makeInstalled({
      id: 'addon-exact',
      version: '1.0.0',
      manifest: makeManifest({ id: 'addon-exact', name: 'Exact Addon', version: '1.0.0' }),
    });
    const partialRecord = makeInstalled({
      id: 'addon-partial',
      version: '1.0.0',
      manifest: makeManifest({ id: 'addon-partial', name: 'Partial Addon', version: '1.0.0' }),
    });
    const incompatibleRecord = makeInstalled({
      id: 'addon-incompat',
      version: '1.0.0',
      manifest: makeManifest({
        id: 'addon-incompat',
        name: 'RPGM Only Addon',
        version: '1.0.0',
        engineCompatibility: ['RPGM'],
      }),
    });

    const entries: GameAddonCompatibilityIpcEntry[] = [
      { record: exactRecord, compatibility: 'exact' },
      { record: partialRecord, compatibility: 'partial-unverified' },
      { record: incompatibleRecord, compatibility: 'incompatible' },
    ];

    const catalog: AddonCatalogIpcResult = {
      addons: [
        makeManifest({ id: 'addon-exact', name: 'Exact Addon', version: '1.2.0' }),
        makeManifest({ id: 'addon-partial', name: 'Partial Addon', version: '1.0.0' }),
      ],
      lastSyncedAt: '2026-06-01T00:00:00.000Z',
      offline: false,
    };

    const api: GameTabTestElectronAPI = {
      getAppVersion: vi.fn(async () => '2.10.0'),
      listAddonCatalog: vi.fn(async () => catalog),
      listInstalledAddons: vi.fn(async () => [exactRecord, partialRecord, incompatibleRecord]),
      listAddonsForGame: vi.fn(async () => entries),
      installAddon: vi.fn(async (addonId: string) =>
        makeInstalled({ id: addonId, version: '1.2.0' })
      ),
      uninstallAddon: vi.fn(async () => ({ ok: true as const })),
      setAddonPinned: vi.fn(async (addonId: string, pinned: boolean) =>
        [exactRecord, partialRecord, incompatibleRecord].map((r) =>
          r.id === addonId ? { ...r, pinned } : r
        )
      ),
      setGameAddonConfig: vi.fn(
        async (_gameKey: string, config: GameAddonConfig): Promise<GameAddonConfig[]> => [config]
      ),
      onAddonInstallProgress: vi.fn(() => () => {}),
      listSentAddonRequests: vi.fn(async () => []),
    };

    const docClickSpy = vi.fn();
    document.addEventListener('click', docClickSpy);

    try {
      render(
        <LibraryStateProvider store={store}>
          <OverlayProvider>
            <AddonsManagerModal
              isOpen
              gameKey="game-unity-1"
              initialTab="game"
              onClose={vi.fn()}
              electronAPI={api}
            />
          </OverlayProvider>
        </LibraryStateProvider>
      );

      // Exact and partial-unverified shown; incompatible hidden by default
      const exactRow = await screen.findByTestId('game-addon-row-addon-exact');
      const partialRow = screen.getByTestId('game-addon-row-addon-partial');
      expect(screen.queryByTestId('game-addon-row-addon-incompat')).toBeNull();
      expect(within(partialRow).getByTestId('partial-badge-addon-partial')).toHaveTextContent(
        'Partial / Unverified'
      );

      // Opt-in "Show incompatible / all add-ons" reveals incompatible add-on with badge
      const showIncompatCheckbox = screen.getByRole('checkbox', {
        name: 'Show incompatible / all add-ons',
      });
      fireEvent.click(showIncompatCheckbox);
      const incompatRow = screen.getByTestId('game-addon-row-addon-incompat');
      expect(within(incompatRow).getByTestId('incompatible-badge-addon-incompat')).toHaveTextContent(
        'Incompatible'
      );

      // Parent Target Filtering: toggling enable checkbox preserves existing settings,
      // does NOT open detail tab, AND bubbles to document click listener
      docClickSpy.mockClear();
      const enableCheckbox = within(exactRow).getByRole('checkbox', {
        name: 'Enable Exact Addon',
      });
      await act(async () => {
        fireEvent.click(enableCheckbox);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.setGameAddonConfig).toHaveBeenCalledWith('game-unity-1', {
        addonId: 'addon-exact',
        enabled: true,
        settings: { targetLang: 'ja', timeoutMs: 3000 },
      });
      expect(screen.queryByTestId('addons-detail-tab-view')).toBeNull();
      expect(docClickSpy).toHaveBeenCalled();

      // Clicking Pin / Update buttons does NOT open detail tab AND bubbles to document
      docClickSpy.mockClear();
      const pinBtn = within(exactRow).getByRole('button', { name: 'Pin Exact Addon to quick menu' });
      await act(async () => {
        fireEvent.click(pinBtn);
        await Promise.resolve();
      });
      expect(api.setAddonPinned).toHaveBeenCalledWith('addon-exact', true);
      expect(screen.queryByTestId('addons-detail-tab-view')).toBeNull();
      expect(docClickSpy).toHaveBeenCalled();

      docClickSpy.mockClear();
      const updateBtn = within(exactRow).getByRole('button', { name: 'Update' });
      await act(async () => {
        fireEvent.click(updateBtn);
        await Promise.resolve();
      });
      expect(api.installAddon).toHaveBeenCalledWith('addon-exact');
      expect(screen.queryByTestId('addons-detail-tab-view')).toBeNull();
      expect(docClickSpy).toHaveBeenCalled();

      // Active-game lock: mark game running in store -> checkbox disabled + tooltip + banner
      act(() => {
        store.setGameRunning('game-unity-1', true);
      });
      expect(screen.getByTestId('addons-game-running-lock-banner')).toHaveTextContent(
        'Stop the game before changing add-ons.'
      );
      expect(enableCheckbox).toBeDisabled();
      expect(enableCheckbox).toHaveAttribute('title', 'Stop the game before changing add-ons.');

      // Clicking row outside interactive descendants opens <Addon Name> detail tab
      fireEvent.click(within(exactRow).getByText('Exact Addon'));
      expect(screen.getByTestId('addons-detail-tab-view')).toBeInTheDocument();
      expect(screen.getByTestId('addons-sidebar-detail-tab')).toHaveTextContent('Exact Addon');
    } finally {
      document.removeEventListener('click', docClickSpy);
    }
  });
});
