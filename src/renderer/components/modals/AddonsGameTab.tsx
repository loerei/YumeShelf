import React, { useMemo, useRef, useState } from 'react';
import type {
  AddonActionSpec,
  AddonManifest,
  GameAddonConfig,
  InstalledAddonRecord,
} from '@yumeshelf/addons';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type { ElectronAPI, GameAddonCompatibilityIpcEntry } from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import {
  hasNewerCatalogVersion,
  isAppVersionTooOld,
  type AddonPendingAction,
  type GameAddonsFetchState,
} from '../../hooks/useAddonsManager';
import { useOptionalOverlay } from '../../providers/OverlayProvider';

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
  readonly electronAPI?: Partial<ElectronAPI>;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly strings: LocaleStrings;
  readonly onSelectAddon: (addonId: string) => void;
  readonly onOpenAddonSettings?: (addonId: string) => void;
  readonly onToggleEnabled: (gameKey: string, addonId: string, nextEnabled: boolean) => Promise<unknown>;
  readonly onTogglePin: (record: InstalledAddonRecord) => Promise<unknown>;
  readonly onUpdateAddon: (addonId: string) => Promise<unknown>;
  readonly onUninstallAddon: (addonId: string) => Promise<unknown>;
  readonly onRetry: () => Promise<unknown>;
  readonly headerActions?: React.ReactNode;
  readonly topBanner?: React.ReactNode;
}

function extractTaskErrorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  for (const known of [
    'CREDENTIAL_MISSING',
    'TASK_GAME_ACTIVE_CONFLICT',
    'TASK_QUEUE_FULL',
    'TASK_INVALID_INPUT',
  ]) {
    if (msg.includes(known)) return known;
  }
  return null;
}

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

export function AddonsGameTab({
  gameKey,
  gameName,
  isGameRunning,
  gameAddons,
  gameAddonsState,
  catalogById,
  appVersion,
  pendingById,
  electronAPI,
  showToast,
  strings,
  onSelectAddon,
  onOpenAddonSettings,
  onToggleEnabled,
  onTogglePin,
  onUpdateAddon,
  onUninstallAddon,
  onRetry,
  headerActions,
  topBanner,
}: AddonsGameTabProps): React.ReactElement {
  const api: Partial<ElectronAPI> | undefined =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
  const overlay = useOptionalOverlay();

  const [showIncompatible, setShowIncompatible] = useState(false);
  const [dispatchingActionKey, setDispatchingActionKey] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [missingCredPrompt, setMissingCredPrompt] = useState<{
    readonly addonId: string;
    readonly addonName: string;
    readonly missingLabels: readonly string[];
  } | null>(null);

  const dispatchingRef = useRef<string | null>(null);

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

  const handleOpenSettingsForAddon = (addonId: string) => {
    setMissingCredPrompt(null);
    if (onOpenAddonSettings) {
      onOpenAddonSettings(addonId);
      return;
    }
    overlay?.openModal('addons-manager', {
      gameKey,
      focusAddonId: addonId,
      initialDetailSubTab: 'settings',
    });
  };

  const handleTriggerTaskAction = async (
    record: InstalledAddonRecord,
    displayName: string,
    action: AddonActionSpec
  ) => {
    const isMutating = action.mutatesGameFiles !== false;
    if (isGameRunning && isMutating) return;

    const actionKey = `${record.id}:${action.id}`;
    if (dispatchingRef.current === actionKey) return;

    setTaskError(null);
    setMissingCredPrompt(null);

    if (action.inputSchema && action.inputSchema.length > 0) {
      overlay?.openModal('addon-task-input', {
        gameKey,
        gameName,
        addonId: record.id,
        addonName: displayName,
        action,
        credentialsSchema: record.manifest?.credentialsSchema,
      });
      return;
    }

    const requiredCreds = (record.manifest?.credentialsSchema ?? []).filter((f) => f.required);
    if (requiredCreds.length > 0 && api?.getAddonCredentialsStatus) {
      dispatchingRef.current = actionKey;
      setDispatchingActionKey(actionKey);
      try {
        const status = await api.getAddonCredentialsStatus(record.id);
        const configured = status?.configured ?? {};
        const missing = requiredCreds.filter((f) => !configured[f.key]).map((f) => f.label);
        if (missing.length > 0) {
          setMissingCredPrompt({
            addonId: record.id,
            addonName: displayName,
            missingLabels: missing,
          });
          return;
        }
      } catch {
        // Proceed to runAddonTask so backend enforces authoritative credential check
      } finally {
        dispatchingRef.current = null;
        setDispatchingActionKey(null);
      }
    }

    if (!api?.runAddonTask) return;

    dispatchingRef.current = actionKey;
    setDispatchingActionKey(actionKey);
    try {
      await api.runAddonTask({
        gameKey,
        addonId: record.id,
        actionId: action.id,
      });
      showToast?.(
        formatTemplate(strings.addons_task_started_toast, {
          action: action.label,
          game: gameName || gameKey,
        })
      );
    } catch (err) {
      const code = extractTaskErrorCode(err);
      if (code === 'CREDENTIAL_MISSING') {
        setMissingCredPrompt({
          addonId: record.id,
          addonName: displayName,
          missingLabels: [],
        });
      } else if (code === 'TASK_GAME_ACTIVE_CONFLICT') {
        setTaskError(strings.addons_task_error_game_active);
      } else if (code === 'TASK_QUEUE_FULL') {
        setTaskError(strings.addons_task_error_queue_full);
      } else if (code === 'TASK_INVALID_INPUT') {
        setTaskError(strings.addons_task_error_invalid_input);
      } else {
        const safeErr = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
        setTaskError(
          formatTemplate(strings.addons_task_error_generic, {
            error: safeErr || 'Unknown error',
          })
        );
      }
    } finally {
      dispatchingRef.current = null;
      setDispatchingActionKey(null);
    }
  };

  return (
    <div className="addons-game-tab" data-testid="addons-game-tab-view">
      <div className="addons-toolbar addons-pane-header" data-testid="addons-pane-header">
        <label className="addons-checkbox-label" data-interactive="true">
          <input
            type="checkbox"
            checked={showIncompatible}
            onChange={(e) => setShowIncompatible(e.target.checked)}
          />
          <span>{strings.addons_show_incompatible_toggle}</span>
        </label>
        {headerActions && <div className="addons-toolbar-actions">{headerActions}</div>}
      </div>

      <div className="addons-content-body">
        <div className="addons-list">
          {topBanner}

      {isGameRunning && (
        <div
          className="addons-banner"
          role="status"
          data-testid="addons-game-running-lock-banner"
        >
          <span>{strings.addons_game_running_lock}</span>
        </div>
      )}

      {missingCredPrompt && (
        <div
          className="addons-banner is-error"
          role="alert"
          data-testid="addons-game-tab-missing-credentials"
        >
          <span>
            {missingCredPrompt.missingLabels.length > 0
              ? formatTemplate(strings.addons_task_modal_missing_credentials, {
                  fields: missingCredPrompt.missingLabels.join(', '),
                })
              : strings.addons_task_modal_missing_credentials_generic}
          </span>
          <button
            type="button"
            className="addons-btn is-primary"
            data-testid="addons-game-tab-open-credentials-btn"
            onClick={() => handleOpenSettingsForAddon(missingCredPrompt.addonId)}
          >
            {strings.addons_task_modal_open_settings}
          </button>
        </div>
      )}

      {taskError && (
        <div
          className="addons-banner is-error"
          role="alert"
          data-testid="addons-game-tab-task-error"
        >
          <span>{taskError}</span>
          <button
            type="button"
            className="addons-btn"
            onClick={() => setTaskError(null)}
          >
            ×
          </button>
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
          const taskActions =
            record.manifest?.strategy === 'task' ? record.manifest.actions : null;

          return (
            <div
              key={record.id}
              className="addons-row is-clickable"
              data-testid={`game-addon-row-${record.id}`}
              onClick={(e) => handleRowClick(e, record.id)}
            >
              {!taskActions && (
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
              )}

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
                {taskActions && taskActions.length > 0 && (
                  <div className="addons-task-action-group">
                    {taskActions.map((action) => {
                      const isMutating = action.mutatesGameFiles !== false;
                      const isLocked = isGameRunning && isMutating;
                      const actionKey = `${record.id}:${action.id}`;
                      const isDispatching = dispatchingActionKey === actionKey;

                      return (
                        <button
                          key={action.id}
                          type="button"
                          className="addons-btn is-primary"
                          data-testid={`task-action-btn-${record.id}-${action.id}`}
                          aria-label={formatTemplate(strings.addons_task_action_run_aria, {
                            action: action.label,
                            addon: displayName,
                          })}
                          aria-disabled={isLocked || isDispatching}
                          title={isLocked ? strings.addons_game_running_lock : action.description}
                          onClick={() => {
                            if (isLocked || isDispatching) return;
                            void handleTriggerTaskAction(record, displayName, action);
                          }}
                        >
                          {action.label}
                        </button>
                      );
                    })}
                  </div>
                )}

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
      </div>
    </div>
  );
}
