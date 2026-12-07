import React, { useEffect, useRef, useState } from 'react';
import type {
  BergamotDownloadProgressEvent,
  BergamotModelListItem,
  BergamotRuntimeStatus,
} from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import type { BergamotPairPendingAction } from './useBergamotModels';

export interface BergamotModelPanelProps {
  strings: LocaleStrings;
  isOpen: boolean;
  models: readonly BergamotModelListItem[];
  downloadProgressByPair: Readonly<Record<string, BergamotDownloadProgressEvent>>;
  runtimeStatus: BergamotRuntimeStatus | null;
  isLoading: boolean;
  loadError: string | null;
  actionError: string | null;
  pendingActionByPair: Readonly<Record<string, BergamotPairPendingAction>>;
  isUnloading: boolean;
  onRefresh: () => Promise<void>;
  onDownloadModel: (pairId: string) => Promise<void>;
  onCancelDownload: (pairId: string) => Promise<void>;
  onDeleteModel: (pairId: string) => Promise<void>;
  onUnloadWorker: () => Promise<void>;
}

function formatSizeMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(0)} MB` : `${mb.toFixed(1)} MB`;
}

function formatIdleMinutes(idleTimeoutMs: number): number {
  return Math.max(1, Math.round(idleTimeoutMs / 60_000));
}

export function BergamotModelPanel({
  strings,
  isOpen,
  models,
  downloadProgressByPair,
  runtimeStatus,
  isLoading,
  loadError,
  actionError,
  pendingActionByPair,
  isUnloading,
  onRefresh,
  onDownloadModel,
  onCancelDownload,
  onDeleteModel,
  onUnloadWorker,
}: BergamotModelPanelProps): React.JSX.Element {
  const [confirmingDeletePairId, setConfirmingDeletePairId] = useState<string | null>(null);

  const primaryActionRefs = useRef(new Map<string, HTMLButtonElement>());
  const confirmDeleteRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusedPairRef = useRef<string | null>(null);
  const prevStateByPairRef = useRef(new Map<string, string>());

  useEffect(() => {
    if (!isOpen) {
      setConfirmingDeletePairId(null);
    }
  }, [isOpen]);

  const isFocusEvicted = () => {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement;
    return active === document.body || active === document.documentElement || active === null;
  };

  useEffect(() => {
    const nextStates = new Map<string, string>();
    for (const model of models) {
      const pending = pendingActionByPair[model.pairId];
      const effectiveState =
        pending === 'downloading' || pending === 'cancelling' || model.state.kind === 'downloading'
          ? 'downloading'
          : model.state.kind;
      nextStates.set(model.pairId, effectiveState);

      const prevState = prevStateByPairRef.current.get(model.pairId);
      if (
        prevState !== undefined &&
        prevState !== effectiveState &&
        (prevState === 'downloading' || effectiveState === 'downloading') &&
        focusedPairRef.current === model.pairId &&
        isFocusEvicted()
      ) {
        primaryActionRefs.current.get(model.pairId)?.focus();
      }
    }
    prevStateByPairRef.current = nextStates;
  }, [models, pendingActionByPair]);

  const focusPrimaryActionIfOwned = (pairId: string, wasOwned: boolean) => {
    if (!wasOwned) return;
    queueMicrotask(() => {
      if (isFocusEvicted() || document.activeElement === primaryActionRefs.current.get(pairId)) {
        primaryActionRefs.current.get(pairId)?.focus();
      }
    });
  };

  const isRowPrimaryFocused = (pairId: string) =>
    typeof document !== 'undefined' &&
    document.activeElement !== null &&
    document.activeElement === primaryActionRefs.current.get(pairId);

  const handleStartDownload = async (pairId: string) => {
    if (pendingActionByPair[pairId]) return;
    const wasFocused = isRowPrimaryFocused(pairId);
    const downloadPromise = onDownloadModel(pairId);
    focusPrimaryActionIfOwned(pairId, wasFocused);
    await downloadPromise;
  };

  const handleCancelDownload = async (pairId: string) => {
    if (pendingActionByPair[pairId] === 'cancelling') return;
    const wasFocused = isRowPrimaryFocused(pairId);
    await onCancelDownload(pairId);
    focusPrimaryActionIfOwned(pairId, wasFocused);
  };

  const handleRequestDelete = (pairId: string) => {
    setConfirmingDeletePairId(pairId);
    queueMicrotask(() => confirmDeleteRefs.current.get(pairId)?.focus());
  };

  const handleCancelDelete = (pairId: string) => {
    if (pendingActionByPair[pairId] === 'deleting') return;
    setConfirmingDeletePairId(null);
    queueMicrotask(() => primaryActionRefs.current.get(pairId)?.focus());
  };

  const handleConfirmDelete = async (pairId: string) => {
    if (pendingActionByPair[pairId] === 'deleting') return;
    await onDeleteModel(pairId);
    setConfirmingDeletePairId((prev) => (prev === pairId ? null : prev));
    queueMicrotask(() => primaryActionRefs.current.get(pairId)?.focus());
  };

  const setPrimaryActionRef = (pairId: string) => (el: HTMLButtonElement | null) => {
    if (el) {
      primaryActionRefs.current.set(pairId, el);
    } else {
      primaryActionRefs.current.delete(pairId);
    }
  };

  const setConfirmDeleteRef = (pairId: string) => (el: HTMLButtonElement | null) => {
    if (el) {
      confirmDeleteRefs.current.set(pairId, el);
    } else {
      confirmDeleteRefs.current.delete(pairId);
    }
  };

  const isLoaded = Boolean(runtimeStatus?.loaded);
  const loadedPairs = runtimeStatus?.loadedPairs ?? [];
  const idleMinutes = formatIdleMinutes(runtimeStatus?.idleTimeoutMs ?? 300_000);

  return (
    <>
      <p className="settings-save-editor-provider-hint">
        {strings.setting_save_editor_bergamot_pivot_notice ||
          'Non-English target pairs translate through English (for example, ja-en + en-vi for JA -> VI). Both pair models must be installed. Optimized for short game labels; offline quality may vary on complex sentences.'}
      </p>

      {loadError && (
        <div className="settings-save-editor-feedback bergamot-load-error-banner" role="alert">
          <span>{loadError}</span>
          <button type="button" className="secondary-btn" onClick={() => void onRefresh()}>
            {strings.setting_save_editor_bergamot_retry || 'Retry'}
          </button>
        </div>
      )}

      {actionError && (
        <div className="settings-save-editor-feedback" role="alert">
          {actionError}
        </div>
      )}

      <div className="setting-item setting-item-field">
        <span className="setting-label">
          {strings.setting_save_editor_bergamot_models_label || 'Offline Language Models'}
        </span>

        {isLoading && models.length === 0 ? (
          <p className="settings-save-editor-provider-hint">
            {strings.setting_save_editor_bergamot_loading || 'Loading offline models...'}
          </p>
        ) : (
          <div className="bergamot-model-list">
            {models.map((model) => {
              const pending = pendingActionByPair[model.pairId];
              const progressEvent = downloadProgressByPair[model.pairId];
              const isDownloading =
                pending === 'downloading' ||
                pending === 'cancelling' ||
                model.state.kind === 'downloading';
              const isVerifying =
                isDownloading && progressEvent?.status === 'verifying';
              const rawPercent =
                progressEvent &&
                (progressEvent.status === 'downloading' || progressEvent.status === 'verifying')
                  ? progressEvent.percent
                  : model.state.kind === 'downloading'
                    ? model.state.percent
                    : 0;
              const percent = Math.min(100, Math.max(0, Math.round(rawPercent)));
              const isInstalled = !isDownloading && model.state.kind === 'installed';
              const displaySizeBytes =
                isInstalled && model.state.kind === 'installed'
                  ? model.state.sizeBytes
                  : model.totalBytes;
              const isConfirmingDelete = confirmingDeletePairId === model.pairId;
              const isDeleting = pending === 'deleting';
              const isCancelling = pending === 'cancelling';

              return (
                <div key={model.pairId} className="bergamot-model-row">
                  <div className="bergamot-model-meta">
                    <div className="bergamot-model-title-row">
                      <span className="bergamot-model-pair">
                        {model.from.toUpperCase()} -&gt; {model.to.toUpperCase()} ({model.pairId})
                      </span>
                      <span className="bergamot-model-size">{formatSizeMb(displaySizeBytes)}</span>
                      {isInstalled && (
                        <span className="bergamot-model-badge">
                          {strings.setting_save_editor_bergamot_installed || 'Installed'}
                        </span>
                      )}
                    </div>

                    {isDownloading && (
                      <>
                        <div
                          className="bergamot-model-progress-track"
                          role="progressbar"
                          aria-valuenow={percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label={(
                            strings.setting_save_editor_bergamot_progress_aria ||
                            'Downloading {pair} model'
                          ).replace('{pair}', model.pairId)}
                        >
                          <div
                            className="bergamot-model-progress-fill"
                            style={{ width: `${percent}%` }}
                          />
                        </div>
                        <span className="bergamot-model-progress-label">
                          {isVerifying
                            ? strings.setting_save_editor_bergamot_verifying ||
                              'Verifying integrity...'
                            : (
                                strings.setting_save_editor_bergamot_downloading ||
                                'Downloading ({percent}%)'
                              ).replace('{percent}', String(percent))}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="settings-save-editor-actions bergamot-model-actions">
                    {isDownloading ? (
                      <button
                        ref={setPrimaryActionRef(model.pairId)}
                        type="button"
                        className="secondary-btn"
                        aria-disabled={isCancelling}
                        onFocus={() => {
                          focusedPairRef.current = model.pairId;
                        }}
                        onClick={() => void handleCancelDownload(model.pairId)}
                      >
                        {isCancelling
                          ? strings.setting_save_editor_bergamot_cancelling || 'Cancelling...'
                          : strings.setting_save_editor_bergamot_cancel || 'Cancel'}
                      </button>
                    ) : isInstalled ? (
                      isConfirmingDelete ? (
                        <>
                          <button
                            ref={setConfirmDeleteRef(model.pairId)}
                            type="button"
                            className="secondary-btn"
                            aria-disabled={isDeleting}
                            onClick={() => void handleConfirmDelete(model.pairId)}
                          >
                            {isDeleting
                              ? strings.setting_save_editor_bergamot_deleting || 'Deleting...'
                              : strings.setting_save_editor_bergamot_confirm_delete || 'Confirm'}
                          </button>
                          <button
                            type="button"
                            className="secondary-btn"
                            aria-disabled={isDeleting}
                            onClick={() => handleCancelDelete(model.pairId)}
                          >
                            {strings.setting_save_editor_bergamot_cancel || 'Cancel'}
                          </button>
                        </>
                      ) : (
                        <button
                          ref={setPrimaryActionRef(model.pairId)}
                          type="button"
                          className="secondary-btn"
                          aria-disabled={isDeleting}
                          onFocus={() => {
                            focusedPairRef.current = model.pairId;
                          }}
                          onClick={() => handleRequestDelete(model.pairId)}
                        >
                          {strings.setting_save_editor_bergamot_delete || 'Delete'}
                        </button>
                      )
                    ) : (
                      <button
                        ref={setPrimaryActionRef(model.pairId)}
                        type="button"
                        className="secondary-btn"
                        aria-disabled={Boolean(pending)}
                        onFocus={() => {
                          focusedPairRef.current = model.pairId;
                        }}
                        onClick={() => void handleStartDownload(model.pairId)}
                      >
                        {strings.setting_save_editor_bergamot_download || 'Download'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="setting-item">
        <div className="bergamot-model-meta">
          <div className="bergamot-model-title-row">
            <span className="setting-label">
              {strings.setting_save_editor_bergamot_runtime_label || 'Offline Runtime'}
            </span>
            <span className="bergamot-model-badge">
              {isLoaded
                ? strings.setting_save_editor_bergamot_runtime_loaded || 'Loaded'
                : strings.setting_save_editor_bergamot_runtime_unloaded || 'Unloaded'}
            </span>
            {loadedPairs.map((pairId) => (
              <span key={pairId} className="bergamot-model-badge">
                {pairId}
              </span>
            ))}
          </div>
          <span className="bergamot-model-size">
            {(
              strings.setting_save_editor_bergamot_idle_notice ||
              'Auto-unloads after {minutes} min idle to release memory.'
            ).replace('{minutes}', String(idleMinutes))}
          </span>
        </div>
        <div className="setting-control-zone settings-save-editor-actions bergamot-model-actions">
          <button
            type="button"
            className="secondary-btn"
            aria-disabled={!isLoaded || isUnloading}
            onClick={() => {
              if (!isLoaded || isUnloading) return;
              void onUnloadWorker();
            }}
          >
            {isUnloading
              ? strings.setting_save_editor_bergamot_unloading || 'Unloading...'
              : strings.setting_save_editor_bergamot_unload || 'Unload Model'}
          </button>
        </div>
      </div>
    </>
  );
}
