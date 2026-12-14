import React, { useMemo, useRef, useState } from 'react';
import { useSubmenuDirection } from '../hooks/useSubmenuDirection';
import type {
  AddonActionSpec,
  AddonCredentialField,
  GameAddonConfig,
} from '@yumeshelf/addons';
import type { GameAddonCompatibilityIpcEntry } from '../../shared/types/ipc';
import type { LocaleStrings } from '../i18n/locale-strings';

export interface GameCardAddonsSubmenuProps {
  readonly isGameRunning: boolean;
  readonly gameAddons: readonly GameAddonConfig[];
  readonly pinnedAddons: readonly GameAddonCompatibilityIpcEntry[] | null;
  readonly isLoadingPinnedAddons: boolean;
  readonly parentOpenLeft?: boolean;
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
  parentOpenLeft = false,
  strings,
  onManageAddons,
  onToggleAddon,
  onTriggerTaskAction,
}: GameCardAddonsSubmenuProps): React.ReactElement {
  const [isPinnedOpen, setIsPinnedOpen] = useState(false);
  const pinnedTriggerRef = useRef<HTMLDivElement | null>(null);
  const pinnedSubmenuRef = useRef<HTMLDivElement | null>(null);
  const pinnedOpenLeft = useSubmenuDirection(
    isPinnedOpen,
    pinnedTriggerRef,
    pinnedSubmenuRef,
    parentOpenLeft
  );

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

  return (
    <>
      <button
        type="button"
        role="menuitem"
        className="dropdown-item action-manage-addons"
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
          <path d="M12 2l3 3h4a1 1 0 0 1 1 1v4l2 2-2 2v4a1 1 0 0 1-1 1h-4l-3 3-3-3H5a1 1 0 0 1-1-1v-4l-2-2 2-2V6a1 1 0 0 1 1-1h4l3-3z" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
        <span>{strings.action_manage_addons || 'Manage Add-ons'}</span>
      </button>

      <div
        ref={pinnedTriggerRef}
        role="menuitem"
        tabIndex={0}
        aria-haspopup="menu"
        aria-expanded={isPinnedOpen}
        className={`dropdown-item has-submenu action-pinned-addons-group${isPinnedOpen ? ' submenu-open' : ''}`}
        onMouseEnter={() => setIsPinnedOpen(true)}
        onMouseLeave={() => setIsPinnedOpen(false)}
        onClick={(e) => {
          if (
            e.target === e.currentTarget ||
            !(e.target as HTMLElement).closest('.dropdown-submenu')
          ) {
            e.preventDefault();
            setIsPinnedOpen((prev) => !prev);
          }
        }}
        onKeyDown={(e) => {
          const openKey = pinnedOpenLeft ? 'ArrowLeft' : 'ArrowRight';
          const closeKey = pinnedOpenLeft ? 'ArrowRight' : 'ArrowLeft';
          if (e.key === 'Enter' || e.key === ' ' || e.key === openKey) {
            e.preventDefault();
            setIsPinnedOpen(true);
          } else if (e.key === closeKey) {
            e.preventDefault();
            setIsPinnedOpen(false);
          }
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
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
        <span>{strings.action_pinned_addons || 'Pinned Add-ons'}</span>

        <div
          ref={pinnedSubmenuRef}
          className={`dropdown-submenu${isPinnedOpen ? ' show' : ''}${pinnedOpenLeft ? ' open-left' : ''}`}
          role="menu"
          aria-label={strings.action_pinned_addons || 'Pinned Add-ons'}
        >
          {isLoadingPinnedAddons || pinnedAddons === null ? (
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

                  return (
                    <button
                      key={`${addonId}:${action.id}`}
                      type="button"
                      role="menuitem"
                      aria-disabled={isLocked || undefined}
                      disabled={isLocked}
                      title={isLocked ? strings.addons_game_running_lock : action.description}
                      className={`dropdown-item action-pinned-addon-item action-pinned-task-item${isLocked ? ' disabled' : ''}`}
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
                      <span>{`${name}: ${action.label}`}</span>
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
                  title={isGameRunning ? strings.addons_game_running_lock : undefined}
                  className={`dropdown-item action-pinned-addon-item${isGameRunning ? ' disabled' : ''}`}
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
                  <span>{name}</span>
                </button>,
              ];
            })
          )}
        </div>
      </div>

      <div className="addons-menu-divider" role="separator" />
    </>
  );
}
