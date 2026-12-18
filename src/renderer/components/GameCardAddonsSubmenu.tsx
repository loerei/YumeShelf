import React, { useMemo } from 'react';
import type {
  AddonActionSpec,
  AddonCredentialField,
  GameAddonConfig,
} from '@yumeshelf/addons';
import type { GameAddonCompatibilityIpcEntry } from '../../shared/types/ipc';
import type { LocaleStrings } from '../i18n/locale-strings';
import { MarqueeText } from './MarqueeText';

export interface GameCardAddonsSubmenuProps {
  readonly isGameRunning: boolean;
  readonly gameAddons: readonly GameAddonConfig[];
  readonly pinnedAddons: readonly GameAddonCompatibilityIpcEntry[] | null;
  readonly isLoadingPinnedAddons: boolean;
  readonly strings: LocaleStrings;
  readonly onManageAddons: () => void;
  readonly onToggleAddon: (addonId: string, nextEnabled: boolean) => void;
  readonly onTriggerTaskAction?: (
    addonId: string,
    addonName: string,
    action: AddonActionSpec,
    credentialsSchema?: readonly AddonCredentialField[]
  ) => void;
}

export function GameCardAddonsSubmenu({
  isGameRunning,
  gameAddons,
  pinnedAddons,
  isLoadingPinnedAddons,
  strings,
  onManageAddons,
  onToggleAddon,
  onTriggerTaskAction,
}: GameCardAddonsSubmenuProps): React.ReactElement {
  const enabledById = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const cfg of gameAddons) {
      map.set(cfg.addonId, Boolean(cfg.enabled));
    }
    return map;
  }, [gameAddons]);

  const compatiblePinned = useMemo(() => {
    if (!pinnedAddons) return [];
    return pinnedAddons.filter(
      (entry) => entry.record.pinned && entry.compatibility !== 'incompatible'
    );
  }, [pinnedAddons]);

  const isLoading = isLoadingPinnedAddons || pinnedAddons === null;
  const pinnedSectionLabel = strings.action_pinned_addons || 'Pinned Add-ons';

  return (
    <>
      <button
        type="button"
        role="menuitem"
        className="dropdown-item action-manage-addons marquee-host"
        onClick={(e) => {
          e.preventDefault();
          onManageAddons();
        }}
      >
        <svg
          className="dropdown-item-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <rect width="7" height="7" x="3" y="3" rx="1" />
          <rect width="7" height="7" x="14" y="3" rx="1" />
          <rect width="7" height="7" x="3" y="14" rx="1" />
          <path d="M17.5 14v7" />
          <path d="M14 17.5h7" />
        </svg>
        <MarqueeText text={strings.action_manage_addons || 'Manage Add-ons'} />
      </button>

      <div className="addons-menu-divider" role="separator" />

      <div className="addons-pinned-section-header" data-testid="pinned-addons-header">
        <span>{pinnedSectionLabel}</span>
        {!isLoading && compatiblePinned.length > 0 && (
          <span className="addons-pinned-count-badge" data-testid="pinned-addons-count">
            {compatiblePinned.length}
          </span>
        )}
      </div>

      <div
        className="addons-pinned-list"
        role="group"
        aria-label={pinnedSectionLabel}
        data-testid="pinned-addons-list"
      >
        {isLoading ? (
          <button
            type="button"
            role="menuitem"
            disabled
            className="dropdown-item is-empty-state"
            data-testid="pinned-addons-loading"
          >
            <span>{strings.action_pinned_addons_loading || 'Loading pinned add-ons...'}</span>
          </button>
        ) : compatiblePinned.length === 0 ? (
          <button
            type="button"
            role="menuitem"
            disabled
            className="dropdown-item is-empty-state"
            data-testid="pinned-addons-empty"
          >
            <span>{strings.action_pinned_addons_empty || 'No pinned add-ons'}</span>
          </button>
        ) : (
          compatiblePinned.flatMap((entry) => {
            const addonId = entry.record.id;
            const name = entry.record.manifest?.name || addonId;

            if (entry.record.manifest?.strategy === 'task') {
              const credsSchema = entry.record.manifest.credentialsSchema;
              return entry.record.manifest.actions.map((action) => {
                const isMutating = action.mutatesGameFiles !== false;
                const isLocked = isGameRunning && isMutating;
                const label = `${name}: ${action.label}`;
                const tooltip = isLocked
                  ? strings.addons_game_running_lock
                  : action.description
                    ? `${label} - ${action.description}`
                    : label;

                return (
                  <button
                    key={`${addonId}:${action.id}`}
                    type="button"
                    role="menuitem"
                    aria-disabled={isLocked || undefined}
                    disabled={isLocked}
                    title={tooltip}
                    className={`dropdown-item action-pinned-addon-item action-pinned-task-item marquee-host${isLocked ? ' disabled' : ''}`}
                    data-testid={`pinned-addon-task-${addonId}-${action.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      if (isLocked) return;
                      onTriggerTaskAction?.(addonId, name, action, credsSchema);
                    }}
                  >
                    <svg
                      className="dropdown-item-icon"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <polygon points="5 3 19 12 5 21 5 3" />
                    </svg>
                    <MarqueeText text={label} />
                  </button>
                );
              });
            }

            const isEnabled = enabledById.get(addonId) ?? false;

            return [
              <button
                key={addonId}
                type="button"
                role="menuitemcheckbox"
                aria-checked={isEnabled}
                aria-disabled={isGameRunning || undefined}
                disabled={isGameRunning}
                title={isGameRunning ? strings.addons_game_running_lock : name}
                className={`dropdown-item action-pinned-addon-item marquee-host${isGameRunning ? ' disabled' : ''}`}
                data-testid={`pinned-addon-item-${addonId}`}
                onClick={(e) => {
                  e.preventDefault();
                  if (isGameRunning) return;
                  onToggleAddon(addonId, !isEnabled);
                }}
              >
                <svg
                  className="dropdown-item-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  {isEnabled ? (
                    <>
                      <polyline points="9 11 12 14 22 4" />
                      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
                    </>
                  ) : (
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  )}
                </svg>
                <MarqueeText text={name} />
              </button>,
            ];
          })
        )}
      </div>
    </>
  );
}
