import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { AddonManifest, GameAddonConfig, InstalledAddonRecord } from '@yumeshelf/addons';
import type {
  AddonCatalogIpcResult,
  AddonInstallProgressEvent,
  CreateSentRequestIpcResult,
  ElectronAPI,
  GameAddonCompatibilityIpcEntry,
  SentAddonRequestIpcRecord,
} from '../../../shared/types/ipc';
import { LibraryStateProvider } from '../../context/LibraryStateContext';
import { OverlayProvider } from '../../providers/OverlayProvider';
import { createUiRuntimeState, type ObservableUiRuntimeStore } from '../../state/ui-runtime-state';
import { useAddonsManager } from '../../hooks/useAddonsManager';
import { ADDON_REQUEST_TRIAGE_QUESTIONS } from './AddonRequestView';
import { AddonsManagerModal } from './AddonsManagerModal';

type AddonsTestElectronAPI = Pick<
  ElectronAPI,
  | 'getAppVersion'
  | 'openExternalUrl'
  | 'listAddonCatalog'
  | 'listInstalledAddons'
  | 'listAddonsForGame'
  | 'installAddon'
  | 'importAddonArchive'
  | 'hasAddonData'
  | 'uninstallAddon'
  | 'setAddonPinned'
  | 'setAddonAutoUpdate'
  | 'pickAddonExternalExecutable'
  | 'clearAddonExternalExecutable'
  | 'setGameAddonConfig'
  | 'removeGameAddonConfig'
  | 'onAddonInstallProgress'
  | 'listSentAddonRequests'
  | 'createSentAddonRequest'
  | 'updateSentAddonRequestIssueUrl'
  | 'deleteSentAddonRequest'
>;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeManifest(overrides: Partial<AddonManifest> = {}): AddonManifest {
  return {
    manifestVersion: 1,
    id: 'addon-alpha',
    name: 'Alpha Translator',
    version: '1.2.0',
    author: 'AliceDev',
    description: 'Translates Unity games.',
    engineCompatibility: ['Unity'],
    category: 'translation',
    strategy: 'launch-args',
    ...overrides,
  } as AddonManifest;
}

function makeInstalled(overrides: Partial<InstalledAddonRecord> = {}): InstalledAddonRecord {
  const manifest = overrides.manifest ?? makeManifest({ id: overrides.id ?? 'addon-alpha' });
  return {
    id: manifest.id,
    version: '1.0.0',
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    manifest,
    ...overrides,
  };
}

function createMockAddonsApi(
  overrides: Partial<AddonsTestElectronAPI> = {}
): {
  api: AddonsTestElectronAPI;
  emitProgress: (event: AddonInstallProgressEvent) => void;
} {
  let progressListener: ((payload: AddonInstallProgressEvent) => void) | null = null;

  const defaultCatalog: AddonCatalogIpcResult = {
    addons: [
      makeManifest({
        id: 'addon-alpha',
        name: 'Alpha Translator',
        version: '1.2.0',
        author: 'AliceDev',
        engineCompatibility: ['Unity'],
      }),
      makeManifest({
        id: 'addon-beta',
        name: 'Beta Shader Pack',
        version: '2.0.0',
        author: 'BobWorks',
        engineCompatibility: ['RPGM'],
      }),
    ],
    lastSyncedAt: '2026-06-01T12:00:00.000Z',
    offline: false,
  };

  const api: AddonsTestElectronAPI = {
    getAppVersion: vi.fn(async () => '2.10.0'),
    openExternalUrl: vi.fn(async () => ({ ok: true })),
    listAddonCatalog: vi.fn(async () => defaultCatalog),
    listInstalledAddons: vi.fn(async () => []),
    listAddonsForGame: vi.fn(async (): Promise<GameAddonCompatibilityIpcEntry[]> => []),
    installAddon: vi.fn(async (addonId: string) =>
      makeInstalled({ id: addonId, version: '1.2.0' })
    ),
    importAddonArchive: vi.fn(async () => ({
      canceled: false as const,
      record: makeInstalled({
        id: 'local-custom',
        version: '0.9.0',
        manifest: makeManifest({ id: 'local-custom', name: 'Local Custom Tool', version: '0.9.0' }),
      }),
    })),
    hasAddonData: vi.fn(async () => false),
    uninstallAddon: vi.fn(async () => ({ ok: true as const })),
    setAddonPinned: vi.fn(async () => []),
    setAddonAutoUpdate: vi.fn(async () => []),
    pickAddonExternalExecutable: vi.fn(async () => ({ cancelled: true as const })),
    clearAddonExternalExecutable: vi.fn(async () => []),
    setGameAddonConfig: vi.fn(async (_gameKey: string, config: GameAddonConfig) => [config]),
    removeGameAddonConfig: vi.fn(async () => []),
    onAddonInstallProgress: vi.fn((cb) => {
      progressListener = cb;
      return () => {
        if (progressListener === cb) {
          progressListener = null;
        }
      };
    }),
    listSentAddonRequests: vi.fn(async () => []),
    createSentAddonRequest: vi.fn(async (input): Promise<CreateSentRequestIpcResult> => ({
      record: {
        id: 'req-1',
        toolName: input.toolName,
        toolUrl: input.toolUrl,
        createdAt: '2026-06-01T12:00:00.000Z',
        searchIssueUrl: `https://github.com/yumeshelf/addon-registry/issues?q=is%3Aissue+in%3Atitle+${encodeURIComponent(input.toolName)}`,
      },
      draftIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues/new?labels=addon-request',
      openedExternal: true,
    })),
    updateSentAddonRequestIssueUrl: vi.fn(async (id, issueUrl): Promise<SentAddonRequestIpcRecord> => ({
      id,
      toolName: 'Test Tool',
      toolUrl: 'https://example.com/tool',
      createdAt: '2026-06-01T12:00:00.000Z',
      searchIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues?q=test',
      ...(issueUrl ? { issueUrl } : {}),
    })),
    deleteSentAddonRequest: vi.fn(async () => ({ deleted: true })),
    ...overrides,
  };

  return {
    api,
    emitProgress: (event) => {
      progressListener?.(event);
    },
  };
}

function createStoreWithGames(): ObservableUiRuntimeStore {
  const store = createUiRuntimeState();
  const inst1 = {
    gameKey: 'game-unity-1',
    instanceId: 'inst-1',
    gameId: '100',
    name: 'Unity Chronicles',
    engine: 'Unity',
    addons: [
      { addonId: 'addon-alpha', enabled: true, settings: { lang: 'en' } },
      { addonId: 'local-only', enabled: true },
    ],
  };
  const inst2 = {
    gameKey: 'game-unity-2',
    instanceId: 'inst-2',
    gameId: '100',
    name: 'Unity Chronicles (Backup)',
    engine: 'Unity',
    addons: [
      { addonId: 'addon-alpha', enabled: true, settings: { lang: 'en' } },
      { addonId: 'local-only', enabled: true },
    ],
  };
  store.setAllGames([
    {
      gameKey: 'game-unity-root',
      gameId: '100',
      name: 'Unity Chronicles',
      engine: 'Unity',
      addons: [
        { addonId: 'addon-alpha', enabled: true, settings: { lang: 'en' } },
        { addonId: 'local-only', enabled: true },
      ],
      primaryInstance: inst1,
      instances: [inst1, inst2],
    },
    {
      gameKey: 'game-rpgm-1',
      gameId: '200',
      name: 'RPGM Quest',
      engine: 'RPGM',
      addons: [{ addonId: 'addon-alpha', enabled: false }],
    },
  ]);
  return store;
}

describe('AddonsManagerModal', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders Marketplace skeleton, name/author search, engine pre-filter + clear chip, offline banner, minAppVersion lock, quantitative install progress, and local archive import', async () => {
    vi.useFakeTimers();
    const store = createStoreWithGames();
    const catalogDeferred = createDeferred<AddonCatalogIpcResult>();
    const installDeferred = createDeferred<InstalledAddonRecord>();
    const showToast = vi.fn();

    const { api, emitProgress } = createMockAddonsApi({
      listAddonCatalog: vi.fn(() => catalogDeferred.promise),
      installAddon: vi.fn(() => installDeferred.promise),
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            onClose={vi.fn()}
            gameKey="game-unity-1"
            electronAPI={api}
            showToast={showToast}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    // Skeleton loading while catalog fetch is pending
    expect(screen.getByTestId('addons-skeleton-loading')).toBeInTheDocument();

    // Resolve catalog with offline: true, compatibility map, and a minAppVersion-locked add-on
    await act(async () => {
      catalogDeferred.resolve({
        addons: [
          makeManifest({
            id: 'addon-alpha',
            name: 'Alpha Translator',
            version: '1.2.0',
            author: 'AliceDev',
            engineCompatibility: ['Unity'],
          }),
          makeManifest({
            id: 'addon-beta',
            name: 'Beta Shader Pack',
            version: '2.0.0',
            author: 'BobWorks',
            engineCompatibility: ['RPGM'],
          }),
          makeManifest({
            id: 'addon-future',
            name: 'Future Companion',
            version: '3.0.0',
            author: 'FutureLab',
            engineCompatibility: ['Unity'],
            minAppVersion: '9.0.0',
          }),
        ],
        lastSyncedAt: '2026-06-01T12:00:00.000Z',
        offline: true,
        compatibility: {
          'addon-alpha': 'exact',
          'addon-beta': 'incompatible',
          'addon-future': 'exact',
        },
      });
      await Promise.resolve();
    });

    // Offline banner visible
    expect(screen.getByTestId('addons-offline-banner')).toBeInTheDocument();

    // Engine dropdown pre-selected to Unity (no separate chip): Alpha and Future shown, Beta hidden
    const engineSelect = screen.getByRole('combobox', { name: 'Filter by game engine' });
    expect(engineSelect).toHaveValue('Unity');
    expect(screen.queryByTestId('addons-engine-prefilter-chip')).toBeNull();
    expect(screen.getByTestId('marketplace-row-addon-alpha')).toBeInTheDocument();
    expect(screen.getByTestId('marketplace-row-addon-future')).toBeInTheDocument();
    expect(screen.queryByTestId('marketplace-row-addon-beta')).toBeNull();

    // minAppVersion lock notice blocks install
    expect(screen.getByTestId('min-app-lock-addon-future')).toHaveTextContent(
      'Requires YumeShelf 9.0.0 or newer'
    );
    const futureInstallBtn = within(screen.getByTestId('marketplace-row-addon-future')).getByRole(
      'button',
      { name: 'Install' }
    );
    expect(futureInstallBtn).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(futureInstallBtn);
    expect(api.installAddon).not.toHaveBeenCalled();

    // Switching engine dropdown to RPGM clears game pre-filter -> Beta shown, Unity-only Alpha hidden
    fireEvent.change(engineSelect, { target: { value: 'RPGM' } });
    expect(screen.getByTestId('marketplace-row-addon-beta')).toBeInTheDocument();
    expect(screen.queryByTestId('marketplace-row-addon-alpha')).toBeNull();

    // Switching engine dropdown to All Engines -> both Alpha and Beta appear
    fireEvent.change(engineSelect, { target: { value: '' } });
    expect(screen.getByTestId('marketplace-row-addon-alpha')).toBeInTheDocument();
    expect(screen.getByTestId('marketplace-row-addon-beta')).toBeInTheDocument();

    // Search by author (debounced)
    const searchInput = screen.getByRole('textbox', { name: 'Search add-ons by name or author' });
    fireEvent.change(searchInput, { target: { value: 'BobWorks' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(screen.getByTestId('marketplace-row-addon-beta')).toBeInTheDocument();
    expect(screen.queryByTestId('marketplace-row-addon-alpha')).toBeNull();

    // Clear search immediately via Clear button
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByTestId('marketplace-row-addon-alpha')).toBeInTheDocument();

    // Install with aria-disabled focus retention and quantitative progress (0-100%)
    const alphaInstallBtn = within(screen.getByTestId('marketplace-row-addon-alpha')).getByRole(
      'button',
      { name: 'Install' }
    );
    alphaInstallBtn.focus();
    expect(document.activeElement).toBe(alphaInstallBtn);

    fireEvent.click(alphaInstallBtn);
    expect(api.installAddon).toHaveBeenCalledTimes(1);
    expect(alphaInstallBtn).toHaveAttribute('aria-disabled', 'true');
    expect((alphaInstallBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(alphaInstallBtn);

    // Duplicate click ignored while pending
    fireEvent.click(alphaInstallBtn);
    expect(api.installAddon).toHaveBeenCalledTimes(1);

    // Emit download progress 42%
    act(() => {
      emitProgress({
        addonId: 'addon-alpha',
        version: '1.2.0',
        status: 'downloading',
        downloadedBytes: 420,
        totalBytes: 1000,
        percent: 42,
      });
    });
    const progressBar = screen.getByRole('progressbar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '42');
    expect(within(screen.getByTestId('marketplace-row-addon-alpha')).getByText('42%')).toBeInTheDocument();

    await act(async () => {
      installDeferred.resolve(makeInstalled({ id: 'addon-alpha', version: '1.2.0' }));
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenCalledWith('Installed Alpha Translator.');

    // Import Local Archive
    const importBtn = screen.getByRole('button', { name: 'Import Local Archive' });
    await act(async () => {
      fireEvent.click(importBtn);
      await Promise.resolve();
    });
    expect(api.importAddonArchive).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('Imported Local Custom Tool.');
  });

  it('discards out-of-order listCatalog and listForGame async responses using monotonic sequence guards', async () => {
    const store = createStoreWithGames();
    const cat1 = createDeferred<AddonCatalogIpcResult>();
    const cat2 = createDeferred<AddonCatalogIpcResult>();
    const game1 = createDeferred<GameAddonCompatibilityIpcEntry[]>();
    const game2 = createDeferred<GameAddonCompatibilityIpcEntry[]>();

    let catalogCall = 0;
    let gameCall = 0;

    const { api } = createMockAddonsApi({
      listAddonCatalog: vi.fn(() => {
        catalogCall += 1;
        return catalogCall === 1 ? cat1.promise : cat2.promise;
      }),
      listAddonsForGame: vi.fn(() => {
        gameCall += 1;
        return gameCall === 1 ? game1.promise : game2.promise;
      }),
    });

    const { result, rerender } = renderHook(
      ({ gk }) =>
        useAddonsManager({
          isOpen: true,
          gameKey: gk,
          electronAPI: api,
        }),
      {
        initialProps: { gk: 'game-unity-1' },
        wrapper: ({ children }) => (
          <LibraryStateProvider store={store}>{children}</LibraryStateProvider>
        ),
      }
    );

    // Trigger second request for a different game before the first resolves
    rerender({ gk: 'game-rpgm-1' });

    // Resolve newer request FIRST
    await act(async () => {
      cat2.resolve({
        addons: [makeManifest({ id: 'newer-addon', name: 'Newer Addon' })],
        lastSyncedAt: '2026-06-02T00:00:00.000Z',
        offline: false,
      });
      game2.resolve([
        {
          record: makeInstalled({ id: 'newer-game-addon' }),
          compatibility: 'exact',
        },
      ]);
      await Promise.resolve();
    });

    expect(result.current.catalogState.status).toBe('ready');
    if (result.current.catalogState.status === 'ready') {
      expect(result.current.catalogState.data.addons.map((a) => a.id)).toEqual(['newer-addon']);
    }
    expect(result.current.gameAddonsState.status).toBe('ready');
    if (result.current.gameAddonsState.status === 'ready') {
      expect(result.current.gameAddonsState.entries.map((e) => e.record.id)).toEqual([
        'newer-game-addon',
      ]);
    }

    // Now resolve STALE first request -> must be ignored
    await act(async () => {
      cat1.resolve({
        addons: [makeManifest({ id: 'stale-addon', name: 'Stale Addon' })],
        lastSyncedAt: '2026-06-01T00:00:00.000Z',
        offline: false,
      });
      game1.resolve([
        {
          record: makeInstalled({ id: 'stale-game-addon' }),
          compatibility: 'exact',
        },
      ]);
      await Promise.resolve();
    });

    if (result.current.catalogState.status === 'ready') {
      expect(result.current.catalogState.data.addons.map((a) => a.id)).toEqual(['newer-addon']);
    }
    if (result.current.gameAddonsState.status === 'ready') {
      expect(result.current.gameAddonsState.entries.map((e) => e.record.id)).toEqual([
        'newer-game-addon',
      ]);
    }
  });

  it('scrubs home-directory paths with <USER_DIR>, clears pending state, and surfaces error feedback on IPC mutation rejection', async () => {
    const store = createStoreWithGames();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const showToast = vi.fn();
    const installDeferred = createDeferred<InstalledAddonRecord>();

    const { api } = createMockAddonsApi({
      installAddon: vi.fn(() => installDeferred.promise),
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal isOpen onClose={vi.fn()} electronAPI={api} showToast={showToast} />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    const alphaRow = await screen.findByTestId('marketplace-row-addon-alpha');
    const installBtn = within(alphaRow).getByRole('button', { name: 'Install' });
    fireEvent.click(installBtn);
    expect(installBtn).toHaveAttribute('aria-disabled', 'true');

    await act(async () => {
      installDeferred.reject(
        new Error('ENOENT: failed to extract C:\\Users\\alice\\AppData\\Local\\Temp\\alpha.zip')
      );
      await Promise.resolve();
    });

    // Pending lock cleared in finally
    expect(installBtn).toHaveAttribute('aria-disabled', 'false');

    // console.error received <USER_DIR> scrubbed error without leaking username
    expect(consoleErrorSpy).toHaveBeenCalled();
    const loggedMessage = String(consoleErrorSpy.mock.calls[0]?.[0] ?? '');
    expect(loggedMessage).toContain('<USER_DIR>');
    expect(loggedMessage).not.toContain('alice');

    // Error feedback surfaced via toast and inline error banner
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('<USER_DIR>'));
    expect(screen.getByTestId('addons-error-banner')).toHaveTextContent('<USER_DIR>');
  });

  it('orders All Installed Add-ons oldest-to-newest with update badges, enforces Parent Target Filtering without stopPropagation, and hands off focus via queueMicrotask on Uninstall', async () => {
    const store = createStoreWithGames();
    const docClickSpy = vi.fn();
    document.addEventListener('click', docClickSpy);

    const installedRecords: InstalledAddonRecord[] = [
      makeInstalled({
        id: 'addon-beta',
        version: '2.0.0',
        installedAt: '2026-03-10T00:00:00.000Z',
        pinned: false,
        manifest: makeManifest({ id: 'addon-beta', name: 'Beta Shader Pack', version: '2.0.0' }),
      }),
      makeInstalled({
        id: 'addon-alpha',
        version: '1.0.0',
        installedAt: '2026-01-05T00:00:00.000Z',
        pinned: false,
        autoUpdate: true,
        manifest: makeManifest({ id: 'addon-alpha', name: 'Alpha Translator', version: '1.0.0' }),
      }),
    ];

    const updateDeferred = createDeferred<InstalledAddonRecord>();
    const { api } = createMockAddonsApi({
      listInstalledAddons: vi.fn(async () => installedRecords),
      setAddonPinned: vi.fn(async (id, pinned) =>
        installedRecords.map((r) => (r.id === id ? { ...r, pinned } : r))
      ),
      setAddonAutoUpdate: vi.fn(async (id, autoUpdate) =>
        installedRecords.map((r) => (r.id === id ? { ...r, autoUpdate } : r))
      ),
      installAddon: vi.fn(() => updateDeferred.promise),
    });

    try {
      render(
        <LibraryStateProvider store={store}>
          <OverlayProvider>
            <AddonsManagerModal
              isOpen
              initialTab="installed"
              onClose={vi.fn()}
              electronAPI={api}
            />
          </OverlayProvider>
        </LibraryStateProvider>
      );

      const list = await screen.findByTestId('addons-installed-list');
      await screen.findByTestId('installed-row-addon-alpha');
      await screen.findByTestId('installed-row-addon-beta');
      const rows = list.querySelectorAll<HTMLElement>('[data-testid^="installed-row-"]');
      expect(rows).toHaveLength(2);
      // Oldest (2026-01-05) first, newest (2026-03-10) second
      expect(rows[0].dataset.testid).toBe('installed-row-addon-alpha');
      expect(rows[1].dataset.testid).toBe('installed-row-addon-beta');

      // Alpha has newer catalog version (1.2.0 > 1.0.0) -> New Version Available badge
      expect(within(rows[0]).getByText('New Version Available')).toBeInTheDocument();

      // Parent Target Filtering: clicking nested checkbox does NOT open detail tab AND bubbles to document
      docClickSpy.mockClear();
      const autoUpdateCheckbox = within(rows[0]).getByRole('checkbox', {
        name: 'Auto-update Alpha Translator',
      });
      await act(async () => {
        fireEvent.click(autoUpdateCheckbox);
        await Promise.resolve();
      });
      expect(api.setAddonAutoUpdate).toHaveBeenCalledWith('addon-alpha', false);
      expect(screen.queryByTestId('addons-detail-tab-view')).toBeNull();
      expect(docClickSpy).toHaveBeenCalled();

      // Clicking Pin button does NOT open detail tab AND bubbles to document
      docClickSpy.mockClear();
      const pinBtn = within(rows[0]).getByRole('button', {
        name: 'Pin Alpha Translator to quick menu',
      });
      await act(async () => {
        fireEvent.click(pinBtn);
        await Promise.resolve();
      });
      expect(api.setAddonPinned).toHaveBeenCalledWith('addon-alpha', true);
      expect(screen.queryByTestId('addons-detail-tab-view')).toBeNull();
      expect(docClickSpy).toHaveBeenCalled();

      // Update button retains focus with aria-disabled="true" while pending, resets in finally
      const updateBtn = within(rows[0]).getByRole('button', { name: 'Update' });
      updateBtn.focus();
      fireEvent.click(updateBtn);
      expect(updateBtn).toHaveAttribute('aria-disabled', 'true');
      expect((updateBtn as HTMLButtonElement).disabled).toBe(false);
      expect(document.activeElement).toBe(updateBtn);
      fireEvent.click(updateBtn);
      expect(api.installAddon).toHaveBeenCalledTimes(1);

      await act(async () => {
        updateDeferred.resolve(makeInstalled({ id: 'addon-alpha', version: '1.2.0' }));
        await Promise.resolve();
      });

      // Clicking the row outside interactive descendants opens <Addon Name> detail tab
      fireEvent.click(within(rows[0]).getByText('Alpha Translator'));
      expect(screen.getByTestId('addons-detail-tab-view')).toBeInTheDocument();
      expect(screen.getByTestId('addons-sidebar-detail-tab')).toHaveTextContent('Alpha Translator');

      // Switch back to All Installed Add-ons and verify queueMicrotask focus handoff on Uninstall
      fireEvent.click(screen.getByRole('button', { name: /All Installed Add-ons/ }));
      const alphaUninstallBtn = within(screen.getByTestId('installed-row-addon-alpha')).getByRole(
        'button',
        { name: 'Uninstall' }
      );
      const betaUninstallBtn = within(screen.getByTestId('installed-row-addon-beta')).getByRole(
        'button',
        { name: 'Uninstall' }
      );
      alphaUninstallBtn.focus();

      await act(async () => {
        fireEvent.click(alphaUninstallBtn);
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Focus moved synchronously via queueMicrotask to next row's Uninstall button
      expect(document.activeElement).toBe(betaUninstallBtn);

      // Uninstall also pruned addon-alpha across top-level and all instances in ObservableUiRuntimeStore
      const gamesAfterPrune = store.getSnapshot().allGames;
      expect(gamesAfterPrune[0].addons?.map((a) => a.addonId)).toEqual(['local-only']);
      expect(gamesAfterPrune[0].primaryInstance?.addons?.map((a) => a.addonId)).toEqual([
        'local-only',
      ]);
      expect(gamesAfterPrune[0].instances?.[0].addons?.map((a) => a.addonId)).toEqual([
        'local-only',
      ]);
      expect(gamesAfterPrune[0].instances?.[1].addons?.map((a) => a.addonId)).toEqual([
        'local-only',
      ]);
      expect(gamesAfterPrune[1].addons).toEqual([]);

      // Uninstalling last remaining row moves focus to empty-state container
      await act(async () => {
        fireEvent.click(betaUninstallBtn);
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(screen.getByTestId('addons-installed-empty'));
    } finally {
      document.removeEventListener('click', docClickSpy);
    }
  });

  it('clears selectedAddonId and focuses sidebar tab via queueMicrotask when uninstalling a local-only add-on while its detail tab is open', async () => {
    const store = createStoreWithGames();
    const localRecord = makeInstalled({
      id: 'local-only',
      version: '0.5.0',
      manifest: makeManifest({ id: 'local-only', name: 'Local Only Mod', version: '0.5.0' }),
    });
    const { api } = createMockAddonsApi({
      listInstalledAddons: vi.fn(async () => [localRecord]),
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            gameKey="game-unity-1"
            initialTab="installed"
            onClose={vi.fn()}
            electronAPI={api}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    const row = await screen.findByTestId('installed-row-local-only');
    fireEvent.click(within(row).getByText('Local Only Mod'));
    expect(screen.getByTestId('addons-detail-tab-view')).toBeInTheDocument();

    const uninstallBtn = within(screen.getByTestId('addons-detail-tab-view')).getByRole('button', {
      name: 'Uninstall',
    });
    await act(async () => {
      fireEvent.click(uninstallBtn);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Detail tab closed, switched to game tab, and game tab button focused
    expect(screen.queryByTestId('addons-sidebar-detail-tab')).toBeNull();
    expect(screen.getByTestId('addons-game-tab-view')).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Unity Chronicles' }));
  });

  it('serializes concurrent setGameAddonConfig mutations for the same (gameKey, addonId) via deferred promises', async () => {
    const store = createStoreWithGames();
    const firstDeferred = createDeferred<GameAddonConfig[]>();
    const secondDeferred = createDeferred<GameAddonConfig[]>();
    const callOrder: string[] = [];

    let callIndex = 0;
    const { api } = createMockAddonsApi({
      setGameAddonConfig: vi.fn((_gk: string, config: GameAddonConfig) => {
        callIndex += 1;
        callOrder.push(`call-${callIndex}:enabled=${config.enabled}:lang=${String(config.settings?.lang ?? 'none')}`);
        return callIndex === 1 ? firstDeferred.promise : secondDeferred.promise;
      }),
    });

    const { result } = renderHook(
      () =>
        useAddonsManager({
          isOpen: true,
          gameKey: 'game-unity-1',
          electronAPI: api,
        }),
      {
        wrapper: ({ children }) => (
          <LibraryStateProvider store={store}>{children}</LibraryStateProvider>
        ),
      }
    );

    await act(async () => {
      await Promise.resolve();
    });

    let p1!: Promise<GameAddonConfig[] | null>;
    let p2!: Promise<GameAddonConfig[] | null>;
    await act(async () => {
      // First mutation: save updated settings
      p1 = result.current.setGameAddonConfig('game-unity-1', {
        addonId: 'addon-alpha',
        enabled: true,
        settings: { lang: 'ja' },
      });
      // Second concurrent mutation: toggle enabled without settings -> must wait and read latest snapshot
      p2 = result.current.setGameAddonConfig('game-unity-1', {
        addonId: 'addon-alpha',
        enabled: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only first IPC call has fired while deferred 1 is pending
    expect(api.setGameAddonConfig).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstDeferred.resolve([
        { addonId: 'addon-alpha', enabled: true, settings: { lang: 'ja' } },
      ]);
      await p1;
    });

    // Now second IPC call fires with latest settings ('ja') read inside the critical section
    expect(api.setGameAddonConfig).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual([
      'call-1:enabled=true:lang=ja',
      'call-2:enabled=false:lang=ja',
    ]);

    await act(async () => {
      secondDeferred.resolve([
        { addonId: 'addon-alpha', enabled: false, settings: { lang: 'ja' } },
      ]);
      await p2;
    });

    expect(store.getSnapshot().allGames[0].addons).toEqual([
      { addonId: 'addon-alpha', enabled: false, settings: { lang: 'ja' } },
    ]);
  });

  it('guards Marketplace search against IME composition and applies EMPTY_RESET_GRACE_MS = 50 transient-empty grace timer', async () => {
    vi.useFakeTimers();
    const store = createStoreWithGames();
    const onClose = vi.fn();
    const { api } = createMockAddonsApi();

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal isOpen onClose={onClose} electronAPI={api} />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    await act(async () => {
      await Promise.resolve();
    });

    const searchInput = screen.getByRole('textbox', { name: 'Search add-ons by name or author' });

    // Filter to Alpha
    fireEvent.change(searchInput, { target: { value: 'Alpha' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(screen.getByTestId('marketplace-row-addon-alpha')).toBeInTheDocument();
    expect(screen.queryByTestId('marketplace-row-addon-beta')).toBeNull();

    // IME guard: Escape / Enter during active composition or keyCode 229 does NOT clear or dismiss
    fireEvent.compositionStart(searchInput);
    fireEvent.keyDown(searchInput, { key: 'Escape', keyCode: 229 });
    fireEvent.keyDown(searchInput, { key: 'Enter', keyCode: 229 });
    expect((searchInput as HTMLInputElement).value).toBe('Alpha');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.compositionEnd(searchInput, { target: { value: 'Alpha' } });

    // Transient empty change("") followed within 15ms by compositionstart + non-empty input
    // must NOT flash/reset filtered view
    fireEvent.change(searchInput, { target: { value: '' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15);
    });
    expect(screen.queryByTestId('marketplace-row-addon-beta')).toBeNull();

    fireEvent.compositionStart(searchInput);
    fireEvent.change(searchInput, { target: { value: 'Alpha' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    // Still filtered to Alpha; never flashed Beta
    expect(screen.queryByTestId('marketplace-row-addon-beta')).toBeNull();
    fireEvent.compositionEnd(searchInput, { target: { value: 'Alpha' } });

    // Remaining empty past 50ms resets the filter
    fireEvent.change(searchInput, { target: { value: '' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(55);
    });
    expect(screen.getByTestId('marketplace-row-addon-beta')).toBeInTheDocument();
  });

  it('validates Request Add-on form (Link & Description <= 1500), handles 4 Yes/No/Unknown triage toggles, retains aria-disabled focus on Submit, and manages Sent Requests with focus handoff', async () => {
    const store = createStoreWithGames();
    const submitDeferred = createDeferred<CreateSentRequestIpcResult>();
    const initialRequests: SentAddonRequestIpcRecord[] = [
      {
        id: 'req-existing-1',
        toolName: 'First Tool',
        toolUrl: 'https://example.com/first',
        createdAt: '2026-05-01T00:00:00.000Z',
        searchIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues?q=First',
      },
      {
        id: 'req-existing-2',
        toolName: 'Second Tool',
        toolUrl: 'https://example.com/second',
        createdAt: '2026-05-02T00:00:00.000Z',
        searchIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues?q=Second',
      },
    ];

    const { api } = createMockAddonsApi({
      listSentAddonRequests: vi.fn(async () => initialRequests),
      createSentAddonRequest: vi.fn(() => submitDeferred.promise),
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            gameKey="game-unity-1"
            onClose={vi.fn()}
            electronAPI={api}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Open Request Add-on for a Tool
    fireEvent.click(screen.getByRole('button', { name: 'Request Add-on for a Tool' }));
    expect(screen.getByTestId('addons-request-form')).toBeInTheDocument();

    const nameInput = screen.getByLabelText('Tool Name');
    const linkInput = screen.getByLabelText('Link');
    const enginesInput = screen.getByLabelText('Target Game Engine(s)') as HTMLInputElement;
    const descInput = screen.getByLabelText('Description');
    const submitBtn = screen.getByRole('button', { name: 'Open GitHub Issue Draft' });

    // Pre-filled with launching game's detected engine
    expect(enginesInput.value).toBe('Unity');

    // Invalid links: empty, javascript:, ftp: must show validation error without invoking IPC or openExternalUrl
    fireEvent.change(nameInput, { target: { value: 'My Tool' } });
    for (const badLink of ['', 'javascript:alert(1)', 'ftp://example.com/tool']) {
      fireEvent.change(linkInput, { target: { value: badLink } });
      fireEvent.click(submitBtn);
      expect(screen.getByTestId('addons-request-validation-error')).toBeInTheDocument();
      expect(api.createSentAddonRequest).not.toHaveBeenCalled();
      expect(api.openExternalUrl).not.toHaveBeenCalled();
    }

    // Description > 1500 chars displays validation error without invoking submit IPC or openExternalUrl
    fireEvent.change(linkInput, { target: { value: 'https://github.com/example/tool' } });
    fireEvent.change(descInput, { target: { value: 'a'.repeat(1501) } });
    fireEvent.click(submitBtn);
    expect(screen.getByTestId('addons-request-validation-error')).toHaveTextContent('1500');
    expect(api.createSentAddonRequest).not.toHaveBeenCalled();
    expect(api.openExternalUrl).not.toHaveBeenCalled();

    // Valid description
    fireEvent.change(descInput, { target: { value: 'Helpful translation tool.' } });

    // Verify 4 optional triage toggles: default aria-pressed="false", click sets "true", re-click deselects back to "false"
    for (const q of ADDON_REQUEST_TRIAGE_QUESTIONS) {
      const row = screen.getByTestId(`triage-row-${q.id}`);
      const yesBtn = within(row).getByRole('button', { name: 'Yes' });
      const noBtn = within(row).getByRole('button', { name: 'No' });
      expect(yesBtn).toHaveAttribute('aria-pressed', 'false');
      expect(noBtn).toHaveAttribute('aria-pressed', 'false');
    }

    // Toggle Q1 -> Yes, Q2 -> No, Q3 -> Yes then re-click Yes (deselect to Unknown), Q4 left untouched (Unknown)
    const q1Yes = within(screen.getByTestId('triage-row-developer')).getByRole('button', {
      name: 'Yes',
    });
    const q2No = within(screen.getByTestId('triage-row-openSource')).getByRole('button', {
      name: 'No',
    });
    const q3Yes = within(screen.getByTestId('triage-row-downloadable')).getByRole('button', {
      name: 'Yes',
    });
    fireEvent.click(q1Yes);
    expect(q1Yes).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(q2No);
    expect(q2No).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(q3Yes);
    expect(q3Yes).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(q3Yes);
    expect(q3Yes).toHaveAttribute('aria-pressed', 'false');

    // IME guard on form input
    fireEvent.compositionStart(nameInput);
    fireEvent.keyDown(nameInput, { key: 'Enter', keyCode: 229 });
    expect(api.createSentAddonRequest).not.toHaveBeenCalled();
    fireEvent.compositionEnd(nameInput);

    // Submit retains focus with aria-disabled="true" while pending and ignores duplicate clicks
    submitBtn.focus();
    fireEvent.click(submitBtn);
    expect(api.createSentAddonRequest).toHaveBeenCalledTimes(1);
    expect(api.createSentAddonRequest).toHaveBeenCalledWith({
      toolName: 'My Tool',
      toolUrl: 'https://github.com/example/tool',
      targetEngines: 'Unity',
      description: 'Helpful translation tool.',
      questions: {
        "You are this tool's developer and will work with us on Github Issue.": 'yes',
        "This tool's source code is publicly available.": 'no',
        'This tool is generally downloadable using well-known APIs (e.g., Github Release) without restriction.':
          'unknown',
        'This tool is paywalled.': 'unknown',
      },
    });
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect((submitBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(submitBtn);
    fireEvent.click(submitBtn);
    expect(api.createSentAddonRequest).toHaveBeenCalledTimes(1);

    await act(async () => {
      submitDeferred.resolve({
        record: {
          id: 'req-new',
          toolName: 'My Tool',
          toolUrl: 'https://github.com/example/tool',
          createdAt: '2026-06-01T12:00:00.000Z',
          searchIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues?q=My+Tool',
        },
        draftIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues/new?labels=addon-request',
        openedExternal: true,
      });
      await Promise.resolve();
    });
    expect(submitBtn).toHaveAttribute('aria-disabled', 'false');

    // Switch to Sent Requests view
    fireEvent.click(screen.getByRole('button', { name: /Sent Requests/ }));
    expect(screen.getByTestId('addons-sent-requests-view')).toBeInTheDocument();

    // Find on GitHub opens searchIssueUrl
    const rowNew = screen.getByTestId('sent-request-row-req-new');
    fireEvent.click(within(rowNew).getByRole('button', { name: 'Find on GitHub' }));
    expect(api.openExternalUrl).toHaveBeenCalledWith(
      'https://github.com/yumeshelf/addon-registry/issues?q=My+Tool'
    );

    // Attach issueUrl
    fireEvent.click(within(rowNew).getByRole('button', { name: 'Attach Issue URL' }));
    const issueInput = within(rowNew).getByRole('textbox', { name: 'Attach Issue URL' });
    fireEvent.change(issueInput, {
      target: { value: 'https://github.com/yumeshelf/addon-registry/issues/42' },
    });
    await act(async () => {
      fireEvent.click(within(rowNew).getByRole('button', { name: 'Save' }));
      await Promise.resolve();
    });
    expect(api.updateSentAddonRequestIssueUrl).toHaveBeenCalledWith(
      'req-new',
      'https://github.com/yumeshelf/addon-registry/issues/42'
    );

    // Delete row 0 -> focus hands off via queueMicrotask to next row's Delete button
    const firstDeleteBtn = within(rowNew).getByRole('button', { name: 'Delete' });
    const secondDeleteBtn = within(screen.getByTestId('sent-request-row-req-existing-1')).getByRole(
      'button',
      { name: 'Delete' }
    );
    firstDeleteBtn.focus();
    await act(async () => {
      fireEvent.click(firstDeleteBtn);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(secondDeleteBtn);

    // Delete remaining two rows -> last removal focuses empty-state container
    await act(async () => {
      fireEvent.click(secondDeleteBtn);
      await Promise.resolve();
    });
    const lastDeleteBtn = within(screen.getByTestId('sent-request-row-req-existing-2')).getByRole(
      'button',
      { name: 'Delete' }
    );
    await act(async () => {
      fireEvent.click(lastDeleteBtn);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(screen.getByTestId('sent-requests-empty'));
  });

  it('deep-links directly to focusAddonId Settings tab with AddonCredentialsSection when focusAddonId and initialDetailSubTab="settings" are provided', async () => {
    const store = createUiRuntimeState();
    const taskManifest = makeManifest({
      id: 'addon-cred-target',
      name: 'Credentialed Tool',
      credentialsSchema: [{ key: 'apiKey', label: 'API Key', required: true }],
    });
    const installedRecord = makeInstalled({
      id: 'addon-cred-target',
      version: '1.2.0',
      manifest: taskManifest,
    });

    const getAddonCredentialsStatus = vi.fn(async () => ({
      persistenceMode: 'os-keychain' as const,
      configured: { apiKey: false },
    }));

    const { api } = createMockAddonsApi({
      listInstalledAddons: vi.fn(async () => [installedRecord]),
      listAddonCatalog: vi.fn(async () => ({
        addons: [taskManifest],
        lastSyncedAt: '2026-06-01T12:00:00.000Z',
        offline: false,
      })),
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            onClose={vi.fn()}
            focusAddonId="addon-cred-target"
            initialDetailSubTab="settings"
            electronAPI={{ ...api, getAddonCredentialsStatus }}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    const credSection = await screen.findByTestId('addon-credentials-section');
    expect(credSection).toBeInTheDocument();
    expect(screen.getByTestId('addons-sidebar-detail-tab')).toHaveClass('is-active');
    expect(screen.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true');
    expect(getAddonCredentialsStatus).toHaveBeenCalledWith('addon-cred-target');
    expect(await screen.findByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );
  });

  it('pins official yumeshelf/* add-ons first in Marketplace Discover while preserving group order', async () => {
    const store = createStoreWithGames();
    const { api } = createMockAddonsApi({
      listAddonCatalog: vi.fn(async () => ({
        addons: [
          makeManifest({
            id: 'third-party-1',
            name: 'Third Party One',
            repositoryUrl: 'https://github.com/someone/addon-one',
          }),
          makeManifest({
            id: 'official-1',
            name: 'Official One',
            repositoryUrl: 'https://github.com/yumeshelf/addon-background-chromium',
          }),
          makeManifest({
            id: 'spoof-http',
            name: 'Spoof HTTP',
            repositoryUrl: 'http://github.com/yumeshelf/fake',
          }),
          makeManifest({
            id: 'malformed-url',
            name: 'Malformed URL',
            repositoryUrl: 'not-a-valid-url',
          }),
          makeManifest({
            id: 'official-2',
            name: 'Official Two',
            repositoryUrl: 'https://GitHub.com/YumeShelf/addon-xunity-autotranslator',
          }),
        ],
        lastSyncedAt: '2026-06-01T00:00:00.000Z',
        offline: false,
      })),
    });

    render(
      <LibraryStateProvider store={store}>
        <AddonsManagerModal
          isOpen
          onClose={vi.fn()}
          electronAPI={api}
          showToast={vi.fn()}
        />
      </LibraryStateProvider>
    );

    const rows = await screen.findAllByTestId(/^marketplace-row-/);
    expect(rows.map((el) => el.getAttribute('data-testid'))).toEqual([
      'marketplace-row-official-1',
      'marketplace-row-official-2',
      'marketplace-row-third-party-1',
      'marketplace-row-spoof-http',
      'marketplace-row-malformed-url',
    ]);
  });

  it('refreshes installed add-ons after online listAddonCatalog resolves so background auto-updates appear without reopening modal', async () => {
    const store = createStoreWithGames();
    const catalogDeferred = createDeferred<AddonCatalogIpcResult>();
    let installedVersion = '1.0.0';

    const { api } = createMockAddonsApi({
      listAddonCatalog: vi.fn(() => catalogDeferred.promise),
      listInstalledAddons: vi.fn(async () => [
        makeInstalled({ id: 'bg-addon', version: installedVersion, autoUpdate: true }),
      ]),
    });

    render(
      <LibraryStateProvider store={store}>
        <AddonsManagerModal
          isOpen
          initialTab="installed"
          onClose={vi.fn()}
          electronAPI={api}
          showToast={vi.fn()}
        />
      </LibraryStateProvider>
    );

    const installedPane = screen.getByTestId('addons-installed-list');
    expect(await within(installedPane).findByText('v1.0.0')).toBeInTheDocument();

    // Simulate syncRegistryAndAutoUpdate() updating disk state before listAddonCatalog resolves
    installedVersion = '1.0.1';
    await act(async () => {
      catalogDeferred.resolve({
        addons: [makeManifest({ id: 'bg-addon', version: '1.0.1' })],
        lastSyncedAt: '2026-12-15T19:10:00.000Z',
        offline: false,
      });
      await Promise.resolve();
    });

    expect(await within(installedPane).findByText('v1.0.1')).toBeInTheDocument();
  });

  it('renders fixed Check for Updates header on installed, game, and detail tabs only, prevents concurrent checks, and surfaces result toasts', async () => {
    const store = createStoreWithGames();
    let currentInstalled = [
      makeInstalled({
        id: 'bg-addon',
        version: '1.0.0',
        autoUpdate: true,
        manifest: makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.0' }),
      }),
    ];
    let catalogMode: 'initial' | 'updated' | 'uptodate' | 'available' | 'offline' = 'initial';
    let pendingDeferred = createDeferred<AddonCatalogIpcResult>();
    let holdNextCall = false;

    const { api } = createMockAddonsApi({
      listAddonCatalog: vi.fn(async () => {
        if (holdNextCall) {
          holdNextCall = false;
          return pendingDeferred.promise;
        }
        if (catalogMode === 'offline') {
          return {
            addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.1' })],
            lastSyncedAt: '2026-12-15T19:10:00.000Z',
            offline: true,
          };
        }
        if (catalogMode === 'updated') {
          currentInstalled = [
            makeInstalled({
              id: 'bg-addon',
              version: '1.0.1',
              autoUpdate: true,
              manifest: makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.1' }),
            }),
          ];
          return {
            addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.1' })],
            lastSyncedAt: '2026-12-15T19:11:00.000Z',
            offline: false,
            updateSummary: {
              updatedAddonIds: ['bg-addon'],
              availableAddonIds: [],
              failedAddonIds: [],
            },
          };
        }
        if (catalogMode === 'available') {
          return {
            addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.2' })],
            lastSyncedAt: '2026-12-15T19:11:30.000Z',
            offline: false,
            updateSummary: {
              updatedAddonIds: [],
              availableAddonIds: ['bg-addon'],
              failedAddonIds: [],
            },
          };
        }
        if (catalogMode === 'uptodate') {
          return {
            addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.1' })],
            lastSyncedAt: '2026-12-15T19:12:00.000Z',
            offline: false,
            updateSummary: {
              updatedAddonIds: [],
              availableAddonIds: [],
              failedAddonIds: [],
            },
          };
        }
        return {
          addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.0' })],
          lastSyncedAt: '2026-12-15T19:00:00.000Z',
          offline: false,
          updateSummary: {
            updatedAddonIds: [],
            availableAddonIds: [],
            failedAddonIds: [],
          },
        };
      }),
      listInstalledAddons: vi.fn(async () => currentInstalled),
      listAddonsForGame: vi.fn(async () => [
        { record: currentInstalled[0]!, compatibility: 'exact' as const },
      ]),
    });

    const showToast = vi.fn();

    render(
      <LibraryStateProvider store={store}>
        <AddonsManagerModal
          isOpen
          gameKey="game-unity-1"
          initialTab="marketplace"
          onClose={vi.fn()}
          electronAPI={api}
          showToast={showToast}
        />
      </LibraryStateProvider>
    );

    // Excluded on Marketplace, Request, and Sent Requests
    expect(await screen.findByTestId('addons-marketplace-list')).toBeInTheDocument();
    expect(screen.queryByTestId('addons-check-updates-btn')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Request Add-on for a Tool' }));
    expect(screen.queryByTestId('addons-check-updates-btn')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Sent Requests/i }));
    expect(screen.queryByTestId('addons-check-updates-btn')).toBeNull();

    // Present in fixed header on Installed tab
    fireEvent.click(screen.getByRole('button', { name: /All Installed Add-ons/i }));
    const installedHeader = await screen.findByTestId('addons-pane-header');
    const checkBtn = within(installedHeader).getByTestId('addons-check-updates-btn');
    expect(checkBtn).toHaveTextContent('Check for Updates');

    // Present on Detail tab
    fireEvent.click(screen.getByTestId('installed-row-bg-addon'));
    expect(await screen.findByTestId('addons-detail-tab-view')).toBeInTheDocument();
    expect(screen.getByTestId('addons-check-updates-btn')).toBeInTheDocument();

    // Present inline inside Game tab toolbar (.addons-toolbar)
    fireEvent.click(screen.getByRole('button', { name: 'Unity Chronicles' }));
    const gameHeader = await screen.findByTestId('addons-pane-header');
    expect(gameHeader).toHaveClass('addons-toolbar');
    expect(within(gameHeader).getByLabelText('Show incompatible / all add-ons')).toBeInTheDocument();
    expect(within(gameHeader).getByTestId('addons-check-updates-btn')).toBeInTheDocument();

    // Trigger manual check while holding response: disabled state blocks duplicate calls
    fireEvent.click(screen.getByRole('button', { name: /All Installed Add-ons/i }));
    const callsBefore = (api.listAddonCatalog as ReturnType<typeof vi.fn>).mock.calls.length;
    holdNextCall = true;
    catalogMode = 'updated';
    pendingDeferred = createDeferred<AddonCatalogIpcResult>();

    fireEvent.click(screen.getByTestId('addons-check-updates-btn'));
    const loadingBtn = screen.getByTestId('addons-check-updates-btn');
    expect(loadingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(loadingBtn).toHaveTextContent('Checking...');
    // Last-known catalog remains active while re-checking, so registry add-ons never flash Local
    expect(
      within(screen.getByTestId('installed-row-bg-addon')).queryByText('Local')
    ).toBeNull();
    fireEvent.click(loadingBtn);
    expect((api.listAddonCatalog as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      callsBefore + 1
    );

    await act(async () => {
      currentInstalled = [
        makeInstalled({
          id: 'bg-addon',
          version: '1.0.1',
          autoUpdate: true,
          manifest: makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.1' }),
        }),
      ];
      pendingDeferred.resolve({
        addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.1' })],
        lastSyncedAt: '2026-12-15T19:11:00.000Z',
        offline: false,
        updateSummary: {
          updatedAddonIds: ['bg-addon'],
          availableAddonIds: [],
          failedAddonIds: [],
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(showToast).toHaveBeenCalledWith('Updated 1 add-on(s).');
    expect(within(screen.getByTestId('addons-installed-list')).getByText('v1.0.1')).toBeInTheDocument();

    // Available update check
    catalogMode = 'available';
    await act(async () => {
      fireEvent.click(screen.getByTestId('addons-check-updates-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenLastCalledWith('1 update(s) available.');

    // Up-to-date check
    catalogMode = 'uptodate';
    await act(async () => {
      fireEvent.click(screen.getByTestId('addons-check-updates-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenLastCalledWith('All add-ons are up to date.');

    // Offline check
    catalogMode = 'offline';
    await act(async () => {
      fireEvent.click(screen.getByTestId('addons-check-updates-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenLastCalledWith('Offline mode: unable to check for updates.');
  });

  it('does not show Local badge before initial catalog resolves or during check-for-updates errors, only for add-ons absent from a known catalog', async () => {
    const store = createStoreWithGames();
    const initialDeferred = createDeferred<AddonCatalogIpcResult>();
    let rejectNext = false;

    const { api } = createMockAddonsApi({
      listAddonCatalog: vi.fn(() => {
        if (rejectNext) {
          return Promise.reject(new Error('network error'));
        }
        return initialDeferred.promise;
      }),
      listInstalledAddons: vi.fn(async () => [
        makeInstalled({
          id: 'bg-addon',
          version: '1.0.0',
          manifest: makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.0' }),
        }),
        makeInstalled({
          id: 'local-only',
          version: '0.5.0',
          manifest: makeManifest({ id: 'local-only', name: 'Local Only Mod', version: '0.5.0' }),
        }),
      ]),
    });

    render(
      <LibraryStateProvider store={store}>
        <AddonsManagerModal
          isOpen
          initialTab="installed"
          onClose={vi.fn()}
          electronAPI={api}
          showToast={vi.fn()}
        />
      </LibraryStateProvider>
    );

    const bgRow = await screen.findByTestId('installed-row-bg-addon');
    const localRow = screen.getByTestId('installed-row-local-only');

    // Catalog still loading on initial open: neither row flashes Local prematurely
    expect(within(bgRow).queryByText('Local')).toBeNull();
    expect(within(localRow).queryByText('Local')).toBeNull();

    // Once initial catalog resolves, only local-only gets the Local badge
    await act(async () => {
      initialDeferred.resolve({
        addons: [makeManifest({ id: 'bg-addon', name: 'BG Runner', version: '1.0.0' })],
        lastSyncedAt: '2026-12-15T19:00:00.000Z',
        offline: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(within(bgRow).queryByText('Local')).toBeNull();
    expect(within(localRow).getByText('Local')).toBeInTheDocument();

    // Subsequent failing Check for Updates keeps last-known catalog intact
    rejectNext = true;
    await act(async () => {
      fireEvent.click(screen.getByTestId('addons-check-updates-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(within(bgRow).queryByText('Local')).toBeNull();
    expect(within(localRow).getByText('Local')).toBeInTheDocument();
  });

  it('guards duplicate Uninstall clicks while hasAddonData is pending and returns focus on Cancel and Escape', async () => {
    const store = createUiRuntimeState();
    const installedList = [
      makeInstalled({
        id: 'heavy-ocr',
        version: '1.0.0',
        installedAt: '2026-01-01T00:00:00.000Z',
        manifest: makeManifest({ id: 'heavy-ocr', name: 'Heavy OCR', version: '1.0.0' }),
      }),
    ];
    const hasDataDeferred = createDeferred<boolean>();
    const hasAddonData = vi.fn(() => hasDataDeferred.promise);
    const { api } = createMockAddonsApi({
      listInstalledAddons: vi.fn(async () => installedList),
      hasAddonData,
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            initialTab="installed"
            onClose={vi.fn()}
            electronAPI={api}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const row = screen.getByTestId('installed-row-heavy-ocr');
    const uninstallBtn = within(row).getByRole('button', { name: 'Uninstall' });
    uninstallBtn.focus();
    expect(document.activeElement).toBe(uninstallBtn);

    // First click triggers hasAddonData probe; second click while pending is ignored
    fireEvent.click(uninstallBtn);
    expect(hasAddonData).toHaveBeenCalledTimes(1);
    expect(uninstallBtn).toHaveAttribute('aria-disabled', 'true');
    expect((uninstallBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(uninstallBtn);
    expect(hasAddonData).toHaveBeenCalledTimes(1);
    expect(api.uninstallAddon).not.toHaveBeenCalled();

    // Resolve hasAddonData -> true: confirmation dialog opens with unchecked removeData checkbox
    await act(async () => {
      hasDataDeferred.resolve(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialogs = screen.getAllByRole('dialog');
    expect(dialogs.length).toBe(2);
    const confirmDialog = dialogs[1];
    const checkbox = within(confirmDialog).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(api.uninstallAddon).not.toHaveBeenCalled();

    // Cancel via Cancel button -> uninstallAddon not called, focus returns to invoking Uninstall button
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getAllByRole('dialog').length).toBe(1);
    expect(api.uninstallAddon).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(uninstallBtn);

    // Re-open confirmation and dismiss via Escape -> uninstallAddon not called, focus returns to Uninstall button
    hasAddonData.mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.click(uninstallBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    const confirmDialog2 = screen.getAllByRole('dialog')[1];
    fireEvent.keyDown(confirmDialog2, { key: 'Escape' });
    expect(screen.getAllByRole('dialog').length).toBe(1);
    expect(api.uninstallAddon).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(uninstallBtn);
  });

  it('forwards removeData: true on confirm and transfers focus to neighbor row and then installed empty state', async () => {
    const store = createUiRuntimeState();
    const installedList = [
      makeInstalled({
        id: 'addon-first',
        version: '1.0.0',
        installedAt: '2026-01-01T00:00:00.000Z',
        manifest: makeManifest({ id: 'addon-first', name: 'First Addon', version: '1.0.0' }),
      }),
      makeInstalled({
        id: 'addon-second',
        version: '1.0.0',
        installedAt: '2026-01-02T00:00:00.000Z',
        manifest: makeManifest({ id: 'addon-second', name: 'Second Addon', version: '1.0.0' }),
      }),
    ];
    const { api } = createMockAddonsApi({
      listInstalledAddons: vi.fn(async () => installedList),
      hasAddonData: vi.fn(async () => true),
    });

    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            initialTab="installed"
            onClose={vi.fn()}
            electronAPI={api}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Uninstall first add-on with removeData checked -> focus moves to surviving neighbor (addon-second)
    const firstUninstallBtn = within(screen.getByTestId('installed-row-addon-first')).getByRole(
      'button',
      { name: 'Uninstall' }
    );
    firstUninstallBtn.focus();
    await act(async () => {
      fireEvent.click(firstUninstallBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    const confirmDialog = screen.getAllByRole('dialog')[1];
    const checkbox = within(confirmDialog).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    await act(async () => {
      fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Uninstall' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.uninstallAddon).toHaveBeenCalledWith('addon-first', { removeData: true });
    const secondUninstallBtn = within(screen.getByTestId('installed-row-addon-second')).getByRole(
      'button',
      { name: 'Uninstall' }
    );
    expect(document.activeElement).toBe(secondUninstallBtn);

    // Uninstall last remaining add-on with checkbox unchecked -> calls uninstallAddon without removeData, focus moves to empty state
    await act(async () => {
      fireEvent.click(secondUninstallBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    const confirmDialog2 = screen.getAllByRole('dialog')[1];
    await act(async () => {
      fireEvent.click(within(confirmDialog2).getByRole('button', { name: 'Uninstall' }));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(api.uninstallAddon).toHaveBeenCalledWith('addon-second');
    expect(document.activeElement).toBe(screen.getByTestId('addons-installed-empty'));
  });

  it('wires externalExecutable browse/clear in AddonDetailView and reports sanitized EXTERNAL_EXECUTABLE_INVALID errors while clearing pending state', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const showToast = vi.fn();

    const extManifest = makeManifest({
      id: 'luna-ext',
      name: 'LunaTranslator',
      strategy: 'companion',
      externalExecutable: {
        label: 'LunaTranslator Executable',
        allowedFileNames: ['LunaTranslator.exe'],
        required: true,
      },
    });
    const unboundRecord = makeInstalled({ id: 'luna-ext', manifest: extManifest });
    const boundRecord = makeInstalled({
      id: 'luna-ext',
      manifest: extManifest,
      externalExecutablePath: 'C:/Tools/Luna/LunaTranslator.exe',
    });

    const pickDeferred = createDeferred<
      | { readonly cancelled: true }
      | { readonly cancelled: false; readonly path: string; readonly installed: InstalledAddonRecord[] }
    >();

    const { api } = createMockAddonsApi({
      listInstalledAddons: vi.fn(async () => [unboundRecord]),
      pickAddonExternalExecutable: vi
        .fn()
        .mockImplementationOnce(() => pickDeferred.promise)
        .mockResolvedValueOnce({
          cancelled: false as const,
          path: 'C:/Tools/Luna/LunaTranslator.exe',
          installed: [boundRecord],
        }),
      clearAddonExternalExecutable: vi.fn(async () => [unboundRecord]),
    });

    render(
      <OverlayProvider>
        <LibraryStateProvider>
          <AddonsManagerModal
            isOpen
            onClose={vi.fn()}
            initialTab="installed"
            electronAPI={api}
            showToast={showToast}
          />
        </LibraryStateProvider>
      </OverlayProvider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open detail view for luna-ext
    fireEvent.click(screen.getByTestId('installed-row-luna-ext'));
    const browseBtn = screen.getByTestId('addon-external-exe-browse');

    // 1. Trigger Browse -> enters pending aria-disabled state -> rejects with EXTERNAL_EXECUTABLE_INVALID
    fireEvent.click(browseBtn);
    expect(browseBtn).toHaveAttribute('aria-disabled', 'true');

    await act(async () => {
      pickDeferred.reject(
        new Error('EXTERNAL_EXECUTABLE_INVALID: Batch scripts (.bat/.cmd) are forbidden at C:\\Users\\Alice\\bad.bat')
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(browseBtn).toHaveAttribute('aria-disabled', 'false');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('EXTERNAL_EXECUTABLE_INVALID'));
    expect(showToast).not.toHaveBeenCalledWith(expect.stringContaining('Alice'));
    expect(screen.getByRole('alert')).toHaveTextContent('EXTERNAL_EXECUTABLE_INVALID');

    // 2. Retry Browse -> succeeds and displays bound path
    await act(async () => {
      fireEvent.click(browseBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('addon-external-exe-path')).toHaveTextContent(
      'C:/Tools/Luna/LunaTranslator.exe'
    );

    // 3. Clear -> unmounts Clear and hands focus to Browse
    const clearBtn = screen.getByTestId('addon-external-exe-clear');
    clearBtn.focus();
    await act(async () => {
      fireEvent.click(clearBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('addon-external-exe-clear')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId('addon-external-exe-browse'));
  });
});

describe('Stylesheet Contract: src/styles/addons.css & src/style.css', () => {
  it('imports addons.css after settings.css and before responsive.css with scroll containment and flex truncation guards', () => {
    const styleCss = fs
      .readFileSync(path.resolve(process.cwd(), 'src/style.css'), 'utf-8')
      .replace(/\r\n/g, '\n');
    const settingsIdx = styleCss.indexOf('@import "./styles/settings.css";');
    const addonsIdx = styleCss.indexOf('@import "./styles/addons.css";');
    const responsiveIdx = styleCss.indexOf('@import "./styles/responsive.css";');

    expect(settingsIdx).toBeGreaterThan(-1);
    expect(addonsIdx).toBeGreaterThan(settingsIdx);
    expect(responsiveIdx).toBeGreaterThan(addonsIdx);

    const addonsCss = fs
      .readFileSync(path.resolve(process.cwd(), 'src/styles/addons.css'), 'utf-8')
      .replace(/\r\n/g, '\n');
    expect(addonsCss).toContain('.addons-modal-panel');
    expect(addonsCss).toContain('.addons-sidebar-nav');
    expect(addonsCss).toContain('.addons-content-pane');
    expect(addonsCss).toContain('.addons-pane-header');
    expect(addonsCss).toContain('.addons-content-body');
    expect(addonsCss).toContain('min-width: 0;');
    expect(addonsCss).toContain('min-height: 0;');
    expect(addonsCss).toContain('flex-shrink: 0;');
    expect(addonsCss).toContain('overflow-y: auto;');
    expect(addonsCss).toContain('scrollbar-gutter: stable;');
    expect(addonsCss).toContain('.addons-external-exe-section');
    expect(addonsCss).toContain('.addons-external-exe-row');
    expect(addonsCss).toContain('.addons-external-exe-path');
    expect(addonsCss).toContain('text-overflow: ellipsis;');
    expect(addonsCss).toContain('white-space: nowrap;');
  });
});
