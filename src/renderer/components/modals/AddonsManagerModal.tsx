import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { AddonManifest, InstalledAddonRecord } from '@yumeshelf/addons';
import type { ElectronAPI } from '../../../shared/types/ipc';
import { LibraryStoreContext } from '../../context/LibraryStateContext';
import { useLocaleStrings } from '../../i18n/locale-strings';
import type { GameEntry } from '../../types/game';
import {
  hasNewerCatalogVersion,
  isAppVersionTooOld,
  useAddonsManager,
  type UseAddonsManagerResult,
} from '../../hooks/useAddonsManager';
import { AddonDetailView, type AddonDetailSubTab } from './AddonDetailView';
import { AddonRequestView } from './AddonRequestView';
import { AddonsGameTab } from './AddonsGameTab';
import { Modal } from './Modal';

export type AddonsManagerTab =
  | 'marketplace'
  | 'game'
  | 'installed'
  | 'detail'
  | 'request'
  | 'sent-requests';

export interface AddonsManagerModalProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly gameKey?: string;
  readonly initialTab?: 'marketplace' | 'game' | 'installed';
  readonly focusAddonId?: string;
  readonly initialDetailSubTab?: AddonDetailSubTab;
  readonly fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  readonly electronAPI?: Partial<ElectronAPI>;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly renderGameTab?: (ctx: {
    readonly gameKey: string;
    readonly gameName: string;
    readonly manager: UseAddonsManagerResult;
    readonly onSelectAddon: (addonId: string) => void;
  }) => React.ReactNode;
  readonly renderAddonDetail?: (ctx: {
    readonly addonId: string;
    readonly gameKey?: string;
    readonly manager: UseAddonsManagerResult;
    readonly onBack: () => void;
  }) => React.ReactNode;
}

const EMPTY_GAMES: readonly GameEntry[] = [];
const INTERACTIVE_ROW_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [data-interactive]';
const EMPTY_RESET_GRACE_MS = 50;
const SEARCH_DEBOUNCE_MS = 100;

function extractManifestEngines(manifest: AddonManifest): string[] {
  if (manifest.engineCompatibility === '*') {
    return [];
  }
  const tags = new Set<string>();
  for (const rule of manifest.engineCompatibility) {
    if (typeof rule === 'string') {
      tags.add(rule);
    } else if (rule && typeof rule.tag === 'string') {
      tags.add(rule.tag);
    }
  }
  return Array.from(tags);
}

function matchesEngineSelection(manifest: AddonManifest, selectedEngine: string): boolean {
  if (!selectedEngine) return true;
  if (manifest.engineCompatibility === '*') return true;
  const target = selectedEngine.trim().toLowerCase();
  return manifest.engineCompatibility.some((rule) => {
    const tag = typeof rule === 'string' ? rule : rule.tag;
    return tag.toLowerCase() === target;
  });
}

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

export function AddonsManagerModal({
  isOpen,
  onClose,
  gameKey,
  initialTab,
  focusAddonId,
  initialDetailSubTab,
  fallbackFocusRef,
  electronAPI,
  showToast,
  renderGameTab,
  renderAddonDetail,
}: AddonsManagerModalProps): React.ReactElement | null {
  const strings = useLocaleStrings();
  const store = useContext(LibraryStoreContext);
  const subscribeStore = useCallback(
    (onStoreChange: () => void) => (store ? store.subscribe(onStoreChange) : () => {}),
    [store]
  );
  const getGamesSnapshot = useCallback(
    () => (store ? store.getSnapshot().allGames : EMPTY_GAMES),
    [store]
  );
  const allGames = useSyncExternalStore(subscribeStore, getGamesSnapshot, () => EMPTY_GAMES);

  const api: Partial<ElectronAPI> | undefined =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);

  const manager = useAddonsManager({
    isOpen,
    gameKey,
    electronAPI: api,
    showToast,
    strings,
  });

  const resolvedGame = useMemo(() => {
    if (!gameKey) return null;
    const sourceGames = allGames.length > 0 ? allGames : store?.getSnapshot().allGames ?? [];
    for (const g of sourceGames) {
      if (g.gameKey === gameKey || g.gameId === gameKey || `game:${g.gameId}` === gameKey) {
        return g;
      }
      const inst = g.instances?.find(
        (i) => i.gameKey === gameKey || i.gameId === gameKey || i.instanceId === gameKey
      );
      if (inst) return inst;
    }
    return null;
  }, [gameKey, allGames, store, isOpen]);

  const gameDisplayName = resolvedGame?.title || resolvedGame?.name || gameKey || '';
  const detectedGameEngine = resolvedGame?.engine?.trim() || '';

  const defaultTab: AddonsManagerTab = useMemo(() => {
    if (initialTab === 'game' && gameKey) return 'game';
    if (initialTab === 'installed') return 'installed';
    if (initialTab === 'marketplace') return 'marketplace';
    return 'marketplace';
  }, [initialTab, gameKey]);

  const [activeTab, setActiveTab] = useState<AddonsManagerTab>(
    focusAddonId ? 'detail' : defaultTab
  );
  const [selectedAddonId, setSelectedAddonId] = useState<string | null>(focusAddonId ?? null);
  const [detailInitialSubTab, setDetailInitialSubTab] = useState<AddonDetailSubTab | undefined>(
    focusAddonId ? initialDetailSubTab : undefined
  );

  const [searchInput, setSearchInput] = useState('');
  const [committedSearch, setCommittedSearch] = useState('');
  const [selectedEngine, setSelectedEngine] = useState('');
  const [useGamePreFilter, setUseGamePreFilter] = useState(Boolean(gameKey));

  const latestSearchInputRef = useRef('');
  const isComposingRef = useRef(false);
  const emptyGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const gameTabRef = useRef<HTMLButtonElement | null>(null);
  const installedTabRef = useRef<HTMLButtonElement | null>(null);
  const installedActionBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const installedEmptyRef = useRef<HTMLDivElement | null>(null);

  const clearEmptyGrace = useCallback(() => {
    if (emptyGraceTimerRef.current !== null) {
      clearTimeout(emptyGraceTimerRef.current);
      emptyGraceTimerRef.current = null;
    }
  }, []);

  const clearSearchDebounce = useCallback(() => {
    if (searchDebounceTimerRef.current !== null) {
      clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearEmptyGrace();
      clearSearchDebounce();
    };
  }, [clearEmptyGrace, clearSearchDebounce]);

  useEffect(() => {
    if (!isOpen) return;
    if (focusAddonId) {
      setSelectedAddonId(focusAddonId);
      setActiveTab('detail');
      setDetailInitialSubTab(initialDetailSubTab);
    } else {
      setActiveTab(defaultTab);
      setSelectedAddonId(null);
      setDetailInitialSubTab(undefined);
    }
    setUseGamePreFilter(Boolean(gameKey));
    setSelectedEngine('');
    setSearchInput('');
    latestSearchInputRef.current = '';
    setCommittedSearch('');
    clearEmptyGrace();
    clearSearchDebounce();
  }, [
    isOpen,
    defaultTab,
    gameKey,
    focusAddonId,
    initialDetailSubTab,
    clearEmptyGrace,
    clearSearchDebounce,
  ]);

  const catalogAddons: readonly AddonManifest[] = useMemo(
    () => (manager.catalogState.status === 'ready' ? manager.catalogState.data.addons : []),
    [manager.catalogState]
  );

  const catalogById = useMemo(() => {
    const map = new Map<string, AddonManifest>();
    for (const addon of catalogAddons) {
      map.set(addon.id, addon);
    }
    return map;
  }, [catalogAddons]);

  const installedById = useMemo(() => {
    const map = new Map<string, InstalledAddonRecord>();
    for (const record of manager.installed) {
      map.set(record.id, record);
    }
    return map;
  }, [manager.installed]);

  const sortedInstalled = useMemo(
    () =>
      [...manager.installed].sort((a, b) => {
        const timeA = Date.parse(a.installedAt);
        const timeB = Date.parse(b.installedAt);
        if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
          return timeA - timeB;
        }
        return a.installedAt.localeCompare(b.installedAt);
      }),
    [manager.installed]
  );

  const availableEngines = useMemo(() => {
    const engines = new Set<string>();
    if (detectedGameEngine) {
      engines.add(detectedGameEngine);
    }
    for (const addon of catalogAddons) {
      for (const eng of extractManifestEngines(addon)) {
        engines.add(eng);
      }
    }
    return Array.from(engines).sort((a, b) => a.localeCompare(b));
  }, [catalogAddons, detectedGameEngine]);

  const catalogCompatibility =
    manager.catalogState.status === 'ready' ? manager.catalogState.data.compatibility : undefined;

  const filteredMarketplaceAddons = useMemo(() => {
    const query = committedSearch.trim().toLowerCase();
    return catalogAddons.filter((addon) => {
      if (useGamePreFilter && gameKey) {
        if (catalogCompatibility && addon.id in catalogCompatibility) {
          if (catalogCompatibility[addon.id] === 'incompatible') {
            return false;
          }
        } else if (detectedGameEngine && !matchesEngineSelection(addon, detectedGameEngine)) {
          return false;
        }
      }

      if (selectedEngine && !matchesEngineSelection(addon, selectedEngine)) {
        return false;
      }

      if (query) {
        const nameMatch = addon.name.toLowerCase().includes(query);
        const authorMatch = addon.author.toLowerCase().includes(query);
        const idMatch = addon.id.toLowerCase().includes(query);
        if (!nameMatch && !authorMatch && !idMatch) {
          return false;
        }
      }

      return true;
    });
  }, [
    catalogAddons,
    catalogCompatibility,
    committedSearch,
    detectedGameEngine,
    gameKey,
    selectedEngine,
    useGamePreFilter,
  ]);

  const selectedAddonName = useMemo(() => {
    if (!selectedAddonId) return '';
    return (
      installedById.get(selectedAddonId)?.manifest?.name ||
      catalogById.get(selectedAddonId)?.name ||
      selectedAddonId
    );
  }, [selectedAddonId, installedById, catalogById]);

  const handleSelectAddon = useCallback((addonId: string) => {
    setSelectedAddonId(addonId);
    setDetailInitialSubTab(undefined);
    setActiveTab('detail');
  }, []);

  const handleRowClick = useCallback(
    (e: React.MouseEvent<HTMLElement>, addonId: string) => {
      if ((e.target as Element).closest(INTERACTIVE_ROW_SELECTOR)) return;
      handleSelectAddon(addonId);
    },
    [handleSelectAddon]
  );

  const scheduleEmptyReset = useCallback(() => {
    clearEmptyGrace();
    emptyGraceTimerRef.current = setTimeout(() => {
      emptyGraceTimerRef.current = null;
      if (!isComposingRef.current && latestSearchInputRef.current.trim() === '') {
        setCommittedSearch('');
      }
    }, EMPTY_RESET_GRACE_MS);
  }, [clearEmptyGrace]);

  const scheduleSearchCommit = useCallback(
    (nextValue: string) => {
      clearSearchDebounce();
      searchDebounceTimerRef.current = setTimeout(() => {
        searchDebounceTimerRef.current = null;
        setCommittedSearch(nextValue);
      }, SEARCH_DEBOUNCE_MS);
    },
    [clearSearchDebounce]
  );

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    setSearchInput(nextValue);
    latestSearchInputRef.current = nextValue;

    if (nextValue.trim() === '') {
      clearSearchDebounce();
      scheduleEmptyReset();
    } else {
      clearEmptyGrace();
      scheduleSearchCommit(nextValue);
    }
  };

  const handleClearSearchImmediate = () => {
    clearEmptyGrace();
    clearSearchDebounce();
    setSearchInput('');
    latestSearchInputRef.current = '';
    setCommittedSearch('');
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const composing = Boolean(
      e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current
    );
    if (e.key === 'Enter') {
      if (composing) {
        e.preventDefault();
        return;
      }
      clearEmptyGrace();
      clearSearchDebounce();
      setCommittedSearch(searchInput);
    } else if (e.key === 'Escape') {
      if (composing) {
        e.preventDefault();
        return;
      }
      if (searchInput.length > 0 || committedSearch.length > 0) {
        e.preventDefault();
        handleClearSearchImmediate();
      }
    }
  };

  const handleUninstallWithFocus = async (addonId: string, listIndex?: number) => {
    if (manager.pendingById[addonId]) return;
    const neighbor =
      listIndex !== undefined
        ? sortedInstalled[listIndex + 1] ?? sortedInstalled[listIndex - 1]
        : undefined;
    const isLocalOnly = !catalogById.has(addonId);
    const wasSelectedInDetail = selectedAddonId === addonId;

    const removed = await manager.uninstallAddon(addonId);
    if (!removed) return;

    if (wasSelectedInDetail && isLocalOnly) {
      setSelectedAddonId(null);
      const targetTab: AddonsManagerTab = gameKey ? 'game' : 'installed';
      setActiveTab(targetTab);
      queueMicrotask(() => {
        if (gameKey) {
          gameTabRef.current?.focus();
        } else {
          installedTabRef.current?.focus();
        }
      });
      return;
    }

    if (listIndex !== undefined) {
      queueMicrotask(() => {
        if (neighbor) {
          installedActionBtnRefs.current.get(neighbor.id)?.focus();
        } else {
          installedEmptyRef.current?.focus();
        }
      });
    }
  };

  const handleInstallOrUpdate = async (addonId: string, mode: 'install' | 'update') => {
    if (manager.pendingById[addonId]) return;
    await manager.installAddon(addonId, mode);
  };

  const handleTogglePin = async (record: InstalledAddonRecord) => {
    if (manager.pendingById[record.id]) return;
    await manager.setPinned(record.id, !record.pinned);
  };

  const handleToggleAutoUpdate = async (record: InstalledAddonRecord) => {
    if (manager.pendingById[record.id]) return;
    await manager.setAutoUpdate(record.id, !record.autoUpdate);
  };

  const handleImportArchiveClick = async () => {
    if (manager.isImportingArchive) return;
    await manager.importLocalArchive();
  };

  const showPreFilterChip = Boolean(
    useGamePreFilter && gameKey && (detectedGameEngine || catalogCompatibility)
  );
  const preFilterChipLabel = detectedGameEngine
    ? formatTemplate(strings.addons_engine_prefilter_chip, { engine: detectedGameEngine })
    : gameDisplayName;

  return (
    <Modal
      modalType="addons-manager"
      isOpen={isOpen}
      onClose={onClose}
      title={strings.addons_manager_title}
      panelClassName="addons-modal-panel"
      fallbackFocusRef={fallbackFocusRef}
    >
      <Modal.Header>{strings.addons_manager_title}</Modal.Header>
      <div className="addons-modal-shell">
        <aside className="addons-sidebar">
          <nav className="addons-sidebar-nav" aria-label={strings.addons_sidebar_nav_aria}>
            <button
              type="button"
              className={`addons-sidebar-tab ${activeTab === 'marketplace' ? 'is-active' : ''}`}
              aria-current={activeTab === 'marketplace' ? 'page' : undefined}
              onClick={() => setActiveTab('marketplace')}
            >
              <span className="addons-sidebar-tab-label">{strings.addons_tab_marketplace}</span>
            </button>

            {gameKey && (
              <button
                ref={gameTabRef}
                type="button"
                className={`addons-sidebar-tab ${activeTab === 'game' ? 'is-active' : ''}`}
                aria-current={activeTab === 'game' ? 'page' : undefined}
                onClick={() => setActiveTab('game')}
              >
                <span className="addons-sidebar-tab-label">{gameDisplayName}</span>
              </button>
            )}

            <button
              ref={installedTabRef}
              type="button"
              className={`addons-sidebar-tab ${activeTab === 'installed' ? 'is-active' : ''}`}
              aria-current={activeTab === 'installed' ? 'page' : undefined}
              onClick={() => setActiveTab('installed')}
            >
              <span className="addons-sidebar-tab-label">{strings.addons_tab_installed}</span>
              {manager.installed.length > 0 && (
                <span className="addons-sidebar-badge">{manager.installed.length}</span>
              )}
            </button>

            {selectedAddonId && (
              <button
                type="button"
                className={`addons-sidebar-tab ${activeTab === 'detail' ? 'is-active' : ''}`}
                aria-current={activeTab === 'detail' ? 'page' : undefined}
                data-testid="addons-sidebar-detail-tab"
                onClick={() => setActiveTab('detail')}
              >
                <span className="addons-sidebar-tab-label">{selectedAddonName}</span>
              </button>
            )}
          </nav>

          <div className="addons-sidebar-footer">
            <button
              type="button"
              className={`addons-sidebar-tab ${activeTab === 'request' ? 'is-active' : ''}`}
              aria-current={activeTab === 'request' ? 'page' : undefined}
              onClick={() => setActiveTab('request')}
            >
              <span className="addons-sidebar-tab-label">{strings.addons_tab_request}</span>
            </button>
            <button
              type="button"
              className={`addons-sidebar-tab ${activeTab === 'sent-requests' ? 'is-active' : ''}`}
              aria-current={activeTab === 'sent-requests' ? 'page' : undefined}
              onClick={() => setActiveTab('sent-requests')}
            >
              <span className="addons-sidebar-tab-label">{strings.addons_tab_sent_requests}</span>
              {manager.sentRequests.length > 0 && (
                <span className="addons-sidebar-badge">{manager.sentRequests.length}</span>
              )}
            </button>
          </div>
        </aside>

        <section className="addons-content-pane">
          {manager.lastError && (
            <div className="addons-banner is-error" role="alert" data-testid="addons-error-banner">
              <span>{manager.lastError}</span>
              <button
                type="button"
                className="addons-btn"
                onClick={manager.clearLastError}
              >
                ×
              </button>
            </div>
          )}

          {activeTab === 'marketplace' && (
            <>
              <div className="addons-toolbar">
                <div className="addons-search-wrap">
                  <input
                    type="text"
                    className="addons-search-input"
                    aria-label={strings.addons_search_aria}
                    placeholder={strings.addons_search_placeholder}
                    value={searchInput}
                    onChange={handleSearchChange}
                    onCompositionStart={() => {
                      isComposingRef.current = true;
                      clearEmptyGrace();
                    }}
                    onCompositionEnd={(e) => {
                      isComposingRef.current = false;
                      const val = e.currentTarget.value;
                      latestSearchInputRef.current = val;
                      if (val.trim() === '') {
                        scheduleEmptyReset();
                      } else {
                        clearEmptyGrace();
                        scheduleSearchCommit(val);
                      }
                    }}
                    onKeyDown={handleSearchKeyDown}
                  />
                  {searchInput.length > 0 && (
                    <button
                      type="button"
                      className="addons-search-clear-btn"
                      aria-label={strings.addons_search_clear}
                      onClick={handleClearSearchImmediate}
                    >
                      ×
                    </button>
                  )}
                </div>

                <select
                  className="addons-engine-select"
                  aria-label={strings.addons_engine_filter_aria}
                  value={selectedEngine}
                  onChange={(e) => setSelectedEngine(e.target.value)}
                >
                  <option value="">{strings.addons_engine_filter_all}</option>
                  {availableEngines.map((engine) => (
                    <option key={engine} value={engine}>
                      {engine}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  className="addons-btn"
                  aria-disabled={manager.isImportingArchive}
                  onClick={() => void handleImportArchiveClick()}
                >
                  {manager.isImportingArchive
                    ? strings.addons_importing_archive
                    : strings.addons_import_local_archive}
                </button>
              </div>

              {showPreFilterChip && (
                <div className="addons-chip-row">
                  <span className="addons-filter-chip" data-testid="addons-engine-prefilter-chip">
                    <span>{preFilterChipLabel}</span>
                    <button
                      type="button"
                      className="addons-filter-chip-clear"
                      aria-label={strings.addons_engine_prefilter_clear}
                      onClick={() => setUseGamePreFilter(false)}
                    >
                      ×
                    </button>
                  </span>
                </div>
              )}

              {manager.catalogState.status === 'ready' && manager.catalogState.data.offline && (
                <div className="addons-banner" role="status" data-testid="addons-offline-banner">
                  <span>
                    {manager.catalogState.data.lastSyncedAt
                      ? formatTemplate(strings.addons_offline_banner_synced, {
                          time: manager.catalogState.data.lastSyncedAt,
                        })
                      : strings.addons_offline_banner}
                  </span>
                </div>
              )}

              {manager.catalogState.status === 'loading' && (
                <div
                  className="addons-skeleton-list"
                  role="status"
                  aria-label={strings.addons_loading}
                  data-testid="addons-skeleton-loading"
                >
                  <div className="addons-skeleton-row" />
                  <div className="addons-skeleton-row" />
                  <div className="addons-skeleton-row" />
                </div>
              )}

              {manager.catalogState.status === 'error' && (
                <div className="addons-banner is-error" role="alert">
                  <span>{manager.catalogState.message || strings.addons_load_error}</span>
                  <button
                    type="button"
                    className="addons-btn"
                    onClick={() => void manager.refreshCatalog(gameKey)}
                  >
                    {strings.addons_retry}
                  </button>
                </div>
              )}

              {manager.catalogState.status === 'ready' && (
                <div className="addons-list" data-testid="addons-marketplace-list">
                  {filteredMarketplaceAddons.length === 0 ? (
                    <div className="addons-empty-state">{strings.addons_empty_marketplace}</div>
                  ) : (
                    filteredMarketplaceAddons.map((addon) => {
                      const installedRecord = installedById.get(addon.id);
                      const hasUpdate = installedRecord
                        ? hasNewerCatalogVersion(installedRecord, addon)
                        : false;
                      const versionLocked = isAppVersionTooOld(
                        addon.minAppVersion,
                        manager.appVersion
                      );
                      const pendingAction = manager.pendingById[addon.id];
                      const isPending = Boolean(pendingAction);
                      const progress = manager.installProgressById[addon.id];
                      const downloadPercent =
                        progress &&
                        progress.status === 'downloading' &&
                        progress.percent !== null
                          ? Math.max(0, Math.min(100, Math.round(progress.percent)))
                          : null;

                      return (
                        <div
                          key={addon.id}
                          className="addons-row is-clickable"
                          data-testid={`marketplace-row-${addon.id}`}
                          onClick={(e) => handleRowClick(e, addon.id)}
                        >
                          <div className="addons-row-meta">
                            <div className="addons-row-header">
                              <span className="addons-row-title">{addon.name}</span>
                              <span className="addons-row-version">v{addon.version}</span>
                              <span className="addons-row-author">
                                {formatTemplate(strings.addons_by_author, { author: addon.author })}
                              </span>
                              {hasUpdate && (
                                <span className="addons-badge is-update">
                                  {strings.addons_new_version_badge}
                                </span>
                              )}
                              {installedRecord && !hasUpdate && (
                                <span className="addons-badge">{strings.addons_installed_badge}</span>
                              )}
                            </div>
                            <p className="addons-row-desc">{addon.description}</p>
                            {versionLocked && addon.minAppVersion && (
                              <span
                                className="addons-row-notice"
                                data-testid={`min-app-lock-${addon.id}`}
                              >
                                {formatTemplate(strings.addons_min_app_version_lock, {
                                  version: addon.minAppVersion,
                                })}
                              </span>
                            )}
                          </div>

                          <div className="addons-row-actions">
                            {downloadPercent !== null && (
                              <div className="addons-progress-wrap">
                                <div
                                  className="addons-progress-track"
                                  role="progressbar"
                                  aria-valuenow={downloadPercent}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                >
                                  <div
                                    className="addons-progress-fill"
                                    style={{ width: `${downloadPercent}%` }}
                                  />
                                </div>
                                <span className="addons-progress-label">{downloadPercent}%</span>
                              </div>
                            )}

                            {!installedRecord && (
                              <button
                                type="button"
                                className="addons-btn is-primary"
                                aria-disabled={isPending || versionLocked}
                                onClick={() => {
                                  if (isPending || versionLocked) return;
                                  void handleInstallOrUpdate(addon.id, 'install');
                                }}
                              >
                                {pendingAction === 'install'
                                  ? downloadPercent !== null
                                    ? formatTemplate(strings.addons_downloading_percent, {
                                        percent: String(downloadPercent),
                                      })
                                    : strings.addons_installing
                                  : strings.addons_install}
                              </button>
                            )}

                            {installedRecord && hasUpdate && (
                              <button
                                type="button"
                                className="addons-btn is-primary"
                                aria-disabled={isPending || versionLocked}
                                onClick={() => {
                                  if (isPending || versionLocked) return;
                                  void handleInstallOrUpdate(addon.id, 'update');
                                }}
                              >
                                {pendingAction === 'update'
                                  ? strings.addons_updating
                                  : strings.addons_update}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </>
          )}

          {activeTab === 'installed' && (
            <div className="addons-list" data-testid="addons-installed-list">
              {sortedInstalled.length === 0 ? (
                <div
                  ref={installedEmptyRef}
                  tabIndex={-1}
                  className="addons-empty-state"
                  data-testid="addons-installed-empty"
                >
                  {strings.addons_empty_installed}
                </div>
              ) : (
                sortedInstalled.map((record, index) => {
                  const catalogManifest = catalogById.get(record.id);
                  const displayName =
                    record.manifest?.name || catalogManifest?.name || record.id;
                  const author = record.manifest?.author || catalogManifest?.author;
                  const hasUpdate = hasNewerCatalogVersion(record, catalogManifest);
                  const versionLocked = isAppVersionTooOld(
                    catalogManifest?.minAppVersion,
                    manager.appVersion
                  );
                  const pendingAction = manager.pendingById[record.id];
                  const isPending = Boolean(pendingAction);

                  return (
                    <div
                      key={record.id}
                      className="addons-row is-clickable"
                      data-testid={`installed-row-${record.id}`}
                      onClick={(e) => handleRowClick(e, record.id)}
                    >
                      <div className="addons-row-meta">
                        <div className="addons-row-header">
                          <span className="addons-row-title">{displayName}</span>
                          <span className="addons-row-version">v{record.version}</span>
                          {author && (
                            <span className="addons-row-author">
                              {formatTemplate(strings.addons_by_author, { author })}
                            </span>
                          )}
                          {!catalogManifest && (
                            <span className="addons-badge">{strings.addons_local_badge}</span>
                          )}
                          {hasUpdate && (
                            <span className="addons-badge is-update">
                              {strings.addons_new_version_badge}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="addons-row-actions">
                        <label className="addons-checkbox-label" data-interactive="true">
                          <input
                            type="checkbox"
                            checked={record.autoUpdate}
                            aria-label={formatTemplate(strings.addons_auto_update_aria, {
                              name: displayName,
                            })}
                            onChange={() => void handleToggleAutoUpdate(record)}
                          />
                          <span>{strings.addons_auto_update}</span>
                        </label>

                        {hasUpdate && (
                          <button
                            type="button"
                            className="addons-btn is-primary"
                            aria-disabled={isPending || versionLocked}
                            onClick={() => {
                              if (isPending || versionLocked) return;
                              void handleInstallOrUpdate(record.id, 'update');
                            }}
                          >
                            {pendingAction === 'update'
                              ? strings.addons_updating
                              : strings.addons_update}
                          </button>
                        )}

                        <button
                          type="button"
                          className={`addons-btn ${record.pinned ? 'is-active' : ''}`}
                          aria-pressed={record.pinned}
                          aria-label={formatTemplate(
                            record.pinned ? strings.addons_unpin_aria : strings.addons_pin_aria,
                            { name: displayName }
                          )}
                          aria-disabled={isPending}
                          onClick={() => void handleTogglePin(record)}
                        >
                          {record.pinned ? strings.addons_unpin : strings.addons_pin}
                        </button>

                        <button
                          ref={(el) => {
                            if (el) {
                              installedActionBtnRefs.current.set(record.id, el);
                            } else {
                              installedActionBtnRefs.current.delete(record.id);
                            }
                          }}
                          type="button"
                          className="addons-btn is-danger"
                          aria-disabled={isPending}
                          onClick={() => void handleUninstallWithFocus(record.id, index)}
                        >
                          {pendingAction === 'uninstall'
                            ? strings.addons_uninstalling
                            : strings.addons_uninstall}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {activeTab === 'game' && gameKey && (
            renderGameTab ? (
              <div className="addons-list" data-testid="addons-game-tab-view">
                {renderGameTab({
                  gameKey,
                  gameName: gameDisplayName,
                  manager,
                  onSelectAddon: handleSelectAddon,
                })}
              </div>
            ) : (
              <AddonsGameTab
                gameKey={gameKey}
                gameName={gameDisplayName}
                isGameRunning={Boolean(resolvedGame?.isRunning)}
                gameAddons={resolvedGame?.addons ?? []}
                gameAddonsState={manager.gameAddonsState}
                catalogById={catalogById}
                appVersion={manager.appVersion}
                pendingById={manager.pendingById}
                electronAPI={api}
                showToast={showToast}
                strings={strings}
                onSelectAddon={handleSelectAddon}
                onOpenAddonSettings={(targetAddonId) => {
                  setSelectedAddonId(targetAddonId);
                  setDetailInitialSubTab('settings');
                  setActiveTab('detail');
                }}
                onToggleEnabled={(gk, addonId, nextEnabled) =>
                  manager.setGameAddonConfig(gk, { addonId, enabled: nextEnabled })
                }
                onTogglePin={handleTogglePin}
                onUpdateAddon={(addonId) => handleInstallOrUpdate(addonId, 'update')}
                onUninstallAddon={(addonId) => handleUninstallWithFocus(addonId)}
                onRetry={() => manager.refreshForGame(gameKey)}
              />
            )
          )}

          {activeTab === 'detail' && selectedAddonId && (
            renderAddonDetail ? (
              <div className="addons-list" data-testid="addons-detail-tab-view">
                {renderAddonDetail({
                  addonId: selectedAddonId,
                  gameKey,
                  manager,
                  onBack: () => {
                    setSelectedAddonId(null);
                    setActiveTab(gameKey ? 'game' : 'installed');
                  },
                })}
              </div>
            ) : (
              <AddonDetailView
                addonId={selectedAddonId}
                gameKey={gameKey}
                isGameRunning={Boolean(resolvedGame?.isRunning)}
                initialSubTab={detailInitialSubTab}
                catalogManifest={catalogById.get(selectedAddonId)}
                installedRecord={installedById.get(selectedAddonId)}
                gameAddonConfig={resolvedGame?.addons?.find((a) => a.addonId === selectedAddonId)}
                appVersion={manager.appVersion}
                pendingAction={manager.pendingById[selectedAddonId]}
                installProgress={manager.installProgressById[selectedAddonId]}
                electronAPI={api}
                strings={strings}
                onInstall={handleInstallOrUpdate}
                onUninstall={(id) => handleUninstallWithFocus(id)}
                onTogglePin={handleTogglePin}
                onToggleAutoUpdate={handleToggleAutoUpdate}
                onSaveSettings={async (gk, id, nextSettings) => {
                  const res = await manager.saveGameAddonSettings(gk, id, nextSettings);
                  return res !== null;
                }}
              />
            )
          )}

          {(activeTab === 'request' || activeTab === 'sent-requests') && (
            <AddonRequestView
              mode={activeTab}
              defaultTargetEngines={detectedGameEngine}
              sentRequests={manager.sentRequests}
              strings={strings}
              onCreateRequest={manager.createSentRequest}
              onUpdateIssueUrl={manager.updateSentRequestIssueUrl}
              onDeleteRequest={manager.deleteSentRequest}
              onOpenExternalUrl={api?.openExternalUrl}
              onShowToast={showToast}
            />
          )}
        </section>
      </div>
    </Modal>
  );
}
