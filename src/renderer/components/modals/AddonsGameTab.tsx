import React, { useMemo, useState } from 'react';
import type { AddonManifest, GameAddonConfig, InstalledAddonRecord } from '@yumeshelf/addons';
import type { GameAddonCompatibilityIpcEntry } from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import {
  hasNewerCatalogVersion,
  isAppVersionTooOld,
  type AddonPendingAction,
  type GameAddonsFetchState,
} from '../../hooks/useAddonsManager';

const INTERACTIVE_ROW_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [data-interactive]';

export interface AddonsGameTabProps {
  readonly gameKey: string;
  readonly gameName: string;
  readonly isGameRunning: boolean;
  readonly gameAddons: readonly GameAddonConfig[];
  readonly gameAddonsState: GameAddonsFetchState;
  readonly catalogById: ReadonlyMap<string, AddonManifest>;
  readonly appVersion: string | null;
  readonly pendingById: Readonly<Record<string, AddonPendingAction>>;
  readonly strings: LocaleStrings;
  readonly onSelectAddon: (addonId: string) => void;
  readonly onToggleEnabled: (gameKey: string, addonId: string, nextEnabled: boolean) => Promise<unknown>;
  readonly onTogglePin: (record: InstalledAddonRecord) => Promise<unknown>;
  readonly onUpdateAddon: (addonId: string) => Promise<unknown>;
  readonly onUninstallAddon: (addonId: string) => Promise<unknown>;
  readonly onRetry: () => Promise<unknown>;
}

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

export function AddonsGameTab({
  gameKey,
  isGameRunning,
  gameAddons,
  gameAddonsState,
  catalogById,
  appVersion,
  pendingById,
  strings,
  onSelectAddon,
  onToggleEnabled,
  onTogglePin,
  onUpdateAddon,
  onUninstallAddon,
  onRetry,
}: AddonsGameTabProps): React.ReactElement {
  const [showIncompatible, setShowIncompatible] = useState(false);

  const enabledMap = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const cfg of gameAddons) {
      map.set(cfg.addonId, Boolean(cfg.enabled));
    }
    return map;
  }, [gameAddons]);

  const visibleEntries: readonly GameAddonCompatibilityIpcEntry[] = useMemo(() => {
    if (gameAddonsState.status !== 'ready') return [];
    if (showIncompatible) {
      return gameAddonsState.entries;
    }
    return gameAddonsState.entries.filter((entry) => entry.compatibility !== 'incompatible');
  }, [gameAddonsState, showIncompatible]);

  const handleRowClick = (e: React.MouseEvent<HTMLElement>, addonId: string) => {
    if ((e.target as Element).closest(INTERACTIVE_ROW_SELECTOR)) return;
    onSelectAddon(addonId);
  };

  return (
    <div className="addons-list" data-testid="addons-game-tab-view">
      <div className="addons-toolbar">
        <label className="addons-checkbox-label" data-interactive="true">
          <input
            type="checkbox"
            checked={showIncompatible}
            onChange={(e) => setShowIncompatible(e.target.checked)}
          />
          <span>{strings.addons_show_incompatible_toggle}</span>
        </label>
      </div>

      {isGameRunning && (
        <div
          className="addons-banner"
          role="status"
          data-testid="addons-game-running-lock-banner"
        >
          <span>{strings.addons_game_running_lock}</span>
        </div>
      )}

      {gameAddonsState.status === 'loading' && (
        <div
          className="addons-skeleton-list"
          role="status"
          aria-label={strings.addons_loading}
          data-testid="addons-game-tab-loading"
        >
          <div className="addons-skeleton-row" />
          <div className="addons-skeleton-row" />
        </div>
      )}

      {gameAddonsState.status === 'error' && (
        <div className="addons-banner is-error" role="alert">
          <span>{gameAddonsState.message || strings.addons_load_error}</span>
          <button type="button" className="addons-btn" onClick={() => void onRetry()}>
            {strings.addons_retry}
          </button>
        </div>
      )}

      {gameAddonsState.status === 'ready' && visibleEntries.length === 0 && (
        <div className="addons-empty-state" data-testid="addons-game-tab-empty">
          {strings.addons_game_tab_empty}
        </div>
      )}

      {gameAddonsState.status === 'ready' &&
        visibleEntries.map((entry) => {
          const { record, compatibility } = entry;
          const catalogManifest = catalogById.get(record.id);
          const displayName = record.manifest?.name || catalogManifest?.name || record.id;
          const author = record.manifest?.author || catalogManifest?.author;
          const isEnabled = enabledMap.get(record.id) ?? false;
          const hasUpdate = hasNewerCatalogVersion(record, catalogManifest);
          const versionLocked = isAppVersionTooOld(catalogManifest?.minAppVersion, appVersion);
          const pendingAction = pendingById[record.id];
          const isPending = Boolean(pendingAction);

          return (
            <div
              key={record.id}
              className="addons-row is-clickable"
              data-testid={`game-addon-row-${record.id}`}
              onClick={(e) => handleRowClick(e, record.id)}
            >
              <label
                className="addons-checkbox-label"
                data-interactive="true"
                title={isGameRunning ? strings.addons_game_running_lock : undefined}
              >
                <input
                  type="checkbox"
                  checked={isEnabled}
                  disabled={isGameRunning}
                  aria-label={formatTemplate(strings.addons_enable_addon_aria, {
                    name: displayName,
                  })}
                  title={isGameRunning ? strings.addons_game_running_lock : undefined}
                  onChange={() => {
                    if (isGameRunning) return;
                    void onToggleEnabled(gameKey, record.id, !isEnabled);
                  }}
                />
              </label>

              <div className="addons-row-meta">
                <div className="addons-row-header">
                  <span className="addons-row-title">{displayName}</span>
                  <span className="addons-row-version">v{record.version}</span>
                  {author && (
                    <span className="addons-row-author">
                      {formatTemplate(strings.addons_by_author, { author })}
                    </span>
                  )}
                  {compatibility === 'partial-unverified' && (
                    <span
                      className="addons-badge is-warning"
                      data-testid={`partial-badge-${record.id}`}
                    >
                      {strings.addons_partial_unverified_badge}
                    </span>
                  )}
                  {compatibility === 'incompatible' && (
                    <span
                      className="addons-badge is-lock"
                      data-testid={`incompatible-badge-${record.id}`}
                    >
                      {strings.addons_incompatible_badge}
                    </span>
                  )}
                  {hasUpdate && (
                    <span className="addons-badge is-update">
                      {strings.addons_new_version_badge}
                    </span>
                  )}
                </div>
              </div>

              <div className="addons-row-actions">
                {hasUpdate && (
                  <button
                    type="button"
                    className="addons-btn is-primary"
                    aria-disabled={isPending || versionLocked}
                    onClick={() => {
                      if (isPending || versionLocked) return;
                      void onUpdateAddon(record.id);
                    }}
                  >
                    {pendingAction === 'update' ? strings.addons_updating : strings.addons_update}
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
                  onClick={() => {
                    if (isPending) return;
                    void onTogglePin(record);
                  }}
                >
                  {record.pinned ? strings.addons_unpin : strings.addons_pin}
                </button>

                <button
                  type="button"
                  className="addons-btn is-danger"
                  aria-disabled={isPending || isGameRunning}
                  title={isGameRunning ? strings.addons_game_running_lock : undefined}
                  onClick={() => {
                    if (isPending || isGameRunning) return;
                    void onUninstallAddon(record.id);
                  }}
                >
                  {pendingAction === 'uninstall'
                    ? strings.addons_uninstalling
                    : strings.addons_uninstall}
                </button>
              </div>
            </div>
          );
        })}
    </div>
  );
}
