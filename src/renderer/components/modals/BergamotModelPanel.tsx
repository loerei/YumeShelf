import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  BergamotDownloadProgressEvent,
  BergamotModelListItem,
  BergamotRuntimeStatus,
} from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import type { BergamotPairPendingAction } from './useBergamotModels';
import { BergamotLanguageCombobox } from './BergamotLanguageCombobox';

export interface BergamotModelPanelProps {
  strings: LocaleStrings;
  uiLanguage?: string;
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

const COMMON_CJK_PAIRS = ['ja-en', 'en-ja', 'zh-en', 'en-zh', 'ko-en', 'en-ko'] as const;
const BATCH_DOWNLOAD_CONCURRENCY = 2;

type BatchPresetKind = 'common' | 'all';

interface BatchDownloadState {
  readonly kind: BatchPresetKind;
  readonly total: number;
  readonly completed: number;
  readonly isCancelling: boolean;
}

function normalizeUiLanguage(lang: string | undefined): string {
  if (!lang) return 'en';
  return lang.trim().toLowerCase().split(/[-_]/)[0] || 'en';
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
  uiLanguage,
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
  const [confirmingDeleteKey, setConfirmingDeleteKey] = useState<string | null>(null);
  const [isInstalledExpanded, setIsInstalledExpanded] = useState(false);
  const [fromLang, setFromLang] = useState<string>('');
  const [toLang, setToLang] = useState<string>('');
  const [recentlyDeletedPairIds, setRecentlyDeletedPairIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [batchState, setBatchState] = useState<BatchDownloadState | null>(null);

  const primaryActionRefs = useRef(new Map<string, HTMLButtonElement>());
  const confirmDeleteRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusedRowKeyRef = useRef<string | null>(null);
  const prevStateByPairRef = useRef(new Map<string, string>());
  const isMountedRef = useRef(true);
  const batchCancelledRef = useRef(false);
  const batchStoppedOnErrorRef = useRef(false);
  const batchActivePairsRef = useRef(new Set<string>());
  const prevActionErrorRef = useRef<string | null>(actionError);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      actionError &&
      actionError !== prevActionErrorRef.current &&
      batchActivePairsRef.current.size > 0
    ) {
      batchStoppedOnErrorRef.current = true;
    }
    prevActionErrorRef.current = actionError;
  }, [actionError]);

  const availableFromLangs = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const model of models) {
      if (!seen.has(model.from)) {
        seen.add(model.from);
        list.push(model.from);
      }
    }
    return list;
  }, [models]);

  const availableToLangs = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const model of models) {
      if (!seen.has(model.to)) {
        seen.add(model.to);
        list.push(model.to);
      }
    }
    return list;
  }, [models]);

  useEffect(() => {
    if (models.length === 0) return;
    if (!fromLang || !availableFromLangs.includes(fromLang)) {
      setFromLang(models[0].from);
    }
    if (!toLang || !availableToLangs.includes(toLang)) {
      setToLang(models[0].to);
    }
  }, [models, fromLang, toLang, availableFromLangs, availableToLangs]);

  useEffect(() => {
    if (!isOpen) {
      setConfirmingDeleteKey(null);
      setIsInstalledExpanded(false);
      setRecentlyDeletedPairIds(new Set());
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
      const focusedKey = focusedRowKeyRef.current;
      if (
        prevState !== undefined &&
        prevState !== effectiveState &&
        (prevState === 'downloading' || effectiveState === 'downloading') &&
        focusedKey !== null &&
        focusedKey.endsWith(`:${model.pairId}`) &&
        isFocusEvicted()
      ) {
        primaryActionRefs.current.get(focusedKey)?.focus();
      }
    }
    prevStateByPairRef.current = nextStates;
  }, [models, pendingActionByPair]);

  const focusPrimaryActionIfOwned = (rowKey: string, wasOwned: boolean) => {
    if (!wasOwned) return;
    queueMicrotask(() => {
      if (isFocusEvicted() || document.activeElement === primaryActionRefs.current.get(rowKey)) {
        primaryActionRefs.current.get(rowKey)?.focus();
      }
    });
  };

  const isRowPrimaryFocused = (rowKey: string) =>
    typeof document !== 'undefined' &&
    document.activeElement !== null &&
    document.activeElement === primaryActionRefs.current.get(rowKey);

  const handleStartDownload = async (pairId: string, rowKey: string) => {
    if (pendingActionByPair[pairId]) return;
    const wasFocused = isRowPrimaryFocused(rowKey);
    const downloadPromise = onDownloadModel(pairId);
    focusPrimaryActionIfOwned(rowKey, wasFocused);
    await downloadPromise;
  };

  const handleCancelDownload = async (pairId: string, rowKey: string) => {
    if (pendingActionByPair[pairId] === 'cancelling') return;
    const wasFocused = isRowPrimaryFocused(rowKey);
    await onCancelDownload(pairId);
    focusPrimaryActionIfOwned(rowKey, wasFocused);
  };

  const handleRequestDelete = (rowKey: string) => {
    setConfirmingDeleteKey(rowKey);
    queueMicrotask(() => confirmDeleteRefs.current.get(rowKey)?.focus());
  };

  const handleCancelDelete = (pairId: string, rowKey: string) => {
    if (pendingActionByPair[pairId] === 'deleting') return;
    setConfirmingDeleteKey(null);
    queueMicrotask(() => primaryActionRefs.current.get(rowKey)?.focus());
  };

  const handleConfirmDelete = async (pairId: string, rowKey: string) => {
    if (pendingActionByPair[pairId] === 'deleting') return;
    setRecentlyDeletedPairIds((prev) => {
      const next = new Set(prev);
      next.add(pairId);
      return next;
    });
    await onDeleteModel(pairId);
    setConfirmingDeleteKey((prev) => (prev === rowKey ? null : prev));
    queueMicrotask(() => primaryActionRefs.current.get(rowKey)?.focus());
  };

  const setPrimaryActionRef = (rowKey: string) => (el: HTMLButtonElement | null) => {
    if (el) {
      primaryActionRefs.current.set(rowKey, el);
    } else {
      primaryActionRefs.current.delete(rowKey);
    }
  };

  const setConfirmDeleteRef = (rowKey: string) => (el: HTMLButtonElement | null) => {
    if (el) {
      confirmDeleteRefs.current.set(rowKey, el);
    } else {
      confirmDeleteRefs.current.delete(rowKey);
    }
  };

  const isLoaded = Boolean(runtimeStatus?.loaded);
  const loadedPairs = runtimeStatus?.loadedPairs ?? [];
  const idleMinutes = formatIdleMinutes(runtimeStatus?.idleTimeoutMs ?? 300_000);

  const modelsByPairId = useMemo(() => {
    const map = new Map<string, BergamotModelListItem>();
    for (const model of models) {
      map.set(model.pairId, model);
    }
    return map;
  }, [models]);

  const effectiveFrom = fromLang || models[0]?.from || '';
  const effectiveTo = toLang || models[0]?.to || '';
  const isSameLanguage = Boolean(effectiveFrom && effectiveTo && effectiveFrom === effectiveTo);

  const selectedRouteModels = useMemo(() => {
    if (!effectiveFrom || !effectiveTo || effectiveFrom === effectiveTo) {
      return [];
    }
    const direct = modelsByPairId.get(`${effectiveFrom}-${effectiveTo}`);
    if (direct) {
      return [direct];
    }
    if (effectiveFrom !== 'en' && effectiveTo !== 'en') {
      const hop1 = modelsByPairId.get(`${effectiveFrom}-en`);
      const hop2 = modelsByPairId.get(`en-${effectiveTo}`);
      const hops: BergamotModelListItem[] = [];
      if (hop1) hops.push(hop1);
      if (hop2) hops.push(hop2);
      return hops;
    }
    return [];
  }, [effectiveFrom, effectiveTo, modelsByPairId]);

  const installedAndActiveModels = useMemo(() => {
    return models.filter(
      (model) =>
        model.state.kind === 'installed' ||
        model.state.kind === 'downloading' ||
        Boolean(pendingActionByPair[model.pairId]) ||
        recentlyDeletedPairIds.has(model.pairId)
    );
  }, [models, pendingActionByPair, recentlyDeletedPairIds]);

  const installedActiveCount = useMemo(() => {
    return models.filter(
      (model) =>
        model.state.kind === 'installed' ||
        model.state.kind === 'downloading' ||
        Boolean(pendingActionByPair[model.pairId])
    ).length;
  }, [models, pendingActionByPair]);

  const commonModels = useMemo(() => {
    const pairIds: string[] = [...COMMON_CJK_PAIRS];
    const primaryUiLang = normalizeUiLanguage(uiLanguage);
    if (primaryUiLang !== 'en') {
      const pivotTargetPair = `en-${primaryUiLang}`;
      if (!pairIds.includes(pivotTargetPair)) {
        pairIds.push(pivotTargetPair);
      }
    }
    return pairIds
      .map((pairId) => modelsByPairId.get(pairId))
      .filter((model): model is BergamotModelListItem => Boolean(model));
  }, [modelsByPairId, uiLanguage]);

  const missingCommonModels = useMemo(
    () => commonModels.filter((model) => model.state.kind !== 'installed'),
    [commonModels]
  );

  const missingAllModels = useMemo(
    () => models.filter((model) => model.state.kind !== 'installed'),
    [models]
  );

  const missingCommonBytes = useMemo(
    () => missingCommonModels.reduce((sum, model) => sum + model.totalBytes, 0),
    [missingCommonModels]
  );

  const missingAllBytes = useMemo(
    () => missingAllModels.reduce((sum, model) => sum + model.totalBytes, 0),
    [missingAllModels]
  );

  const commonPairsTooltip = useMemo(
    () => commonModels.map((m) => `${m.from.toUpperCase()} -> ${m.to.toUpperCase()}`).join(', '),
    [commonModels]
  );

  const handleStartBatch = async (
    kind: BatchPresetKind,
    targetModels: readonly BergamotModelListItem[]
  ) => {
    if (batchState) return;
    const queue = targetModels
      .filter(
        (model) =>
          model.state.kind !== 'installed' &&
          model.state.kind !== 'downloading' &&
          !pendingActionByPair[model.pairId]
      )
      .map((model) => model.pairId);
    if (queue.length === 0) return;

    batchCancelledRef.current = false;
    batchStoppedOnErrorRef.current = false;
    batchActivePairsRef.current.clear();

    const total = queue.length;
    let cursor = 0;
    let completed = 0;
    setBatchState({ kind, total, completed: 0, isCancelling: false });

    const runWorker = async () => {
      while (cursor < queue.length) {
        if (batchCancelledRef.current || batchStoppedOnErrorRef.current || !isMountedRef.current) {
          return;
        }
        const pairId = queue[cursor++];
        batchActivePairsRef.current.add(pairId);
        try {
          await onDownloadModel(pairId);
          completed += 1;
          if (isMountedRef.current) {
            setBatchState((prev) => (prev ? { ...prev, completed } : null));
          }
        } catch {
          batchStoppedOnErrorRef.current = true;
        } finally {
          batchActivePairsRef.current.delete(pairId);
        }
      }
    };

    const workerCount = Math.min(BATCH_DOWNLOAD_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    if (isMountedRef.current) {
      setBatchState(null);
    }
  };

  const handleCancelBatch = async () => {
    if (!batchState || batchState.isCancelling) return;
    batchCancelledRef.current = true;
    setBatchState((prev) => (prev ? { ...prev, isCancelling: true } : null));
    const activePairs = Array.from(batchActivePairsRef.current);
    await Promise.all(activePairs.map((pairId) => onCancelDownload(pairId)));
  };

  const handleFromLangChange = (next: string) => {
    setFromLang(next);
    setRecentlyDeletedPairIds(new Set());
  };

  const handleToLangChange = (next: string) => {
    setToLang(next);
    setRecentlyDeletedPairIds(new Set());
  };

  const renderModelRow = (model: BergamotModelListItem, section: 'route' | 'installed') => {
    const rowKey = `${section}:${model.pairId}`;
    const pending = pendingActionByPair[model.pairId];
    const progressEvent = downloadProgressByPair[model.pairId];
    const isDownloading =
      pending === 'downloading' ||
      pending === 'cancelling' ||
      model.state.kind === 'downloading';
    const isVerifying = isDownloading && progressEvent?.status === 'verifying';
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
    const isConfirmingDelete = confirmingDeleteKey === rowKey;
    const isDeleting = pending === 'deleting';
    const isCancelling = pending === 'cancelling';

    return (
      <div key={rowKey} className="bergamot-model-row">
        <div className="bergamot-model-meta">
          <div className="bergamot-model-title-row">
            <span className="bergamot-model-pair">
              {model.from.toUpperCase()} -&gt; {model.to.toUpperCase()}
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
              ref={setPrimaryActionRef(rowKey)}
              type="button"
              className="secondary-btn"
              aria-disabled={isCancelling}
              onFocus={() => {
                focusedRowKeyRef.current = rowKey;
              }}
              onClick={() => void handleCancelDownload(model.pairId, rowKey)}
            >
              {isCancelling
                ? strings.setting_save_editor_bergamot_cancelling || 'Cancelling...'
                : strings.setting_save_editor_bergamot_cancel || 'Cancel'}
            </button>
          ) : isInstalled ? (
            isConfirmingDelete ? (
              <>
                <button
                  ref={setConfirmDeleteRef(rowKey)}
                  type="button"
                  className="secondary-btn"
                  aria-disabled={isDeleting}
                  onClick={() => void handleConfirmDelete(model.pairId, rowKey)}
                >
                  {isDeleting
                    ? strings.setting_save_editor_bergamot_deleting || 'Deleting...'
                    : strings.setting_save_editor_bergamot_confirm_delete || 'Confirm'}
                </button>
                <button
                  type="button"
                  className="secondary-btn"
                  aria-disabled={isDeleting}
                  onClick={() => handleCancelDelete(model.pairId, rowKey)}
                >
                  {strings.setting_save_editor_bergamot_cancel || 'Cancel'}
                </button>
              </>
            ) : (
              <button
                ref={setPrimaryActionRef(rowKey)}
                type="button"
                className="secondary-btn"
                aria-disabled={isDeleting}
                onFocus={() => {
                  focusedRowKeyRef.current = rowKey;
                }}
                onClick={() => handleRequestDelete(rowKey)}
              >
                {strings.setting_save_editor_bergamot_delete || 'Delete'}
              </button>
            )
          ) : (
            <button
              ref={setPrimaryActionRef(rowKey)}
              type="button"
              className="secondary-btn"
              aria-disabled={Boolean(pending)}
              onFocus={() => {
                focusedRowKeyRef.current = rowKey;
              }}
              onClick={() => void handleStartDownload(model.pairId, rowKey)}
            >
              {strings.setting_save_editor_bergamot_download || 'Download'}
            </button>
          )}
        </div>
      </div>
    );
  };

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

      <div className="setting-item">
        <label htmlFor="bergamot-source-lang">
          {strings.setting_save_editor_bergamot_models_label || 'Offline Language Models'}
        </label>
        <div className="setting-control-zone setting-field-group bergamot-lang-filter">
          <BergamotLanguageCombobox
            id="bergamot-source-lang"
            ariaLabel={strings.setting_save_editor_bergamot_from_label || 'Source language'}
            value={effectiveFrom}
            options={availableFromLangs}
            disabled={availableFromLangs.length === 0}
            align="left"
            onChange={handleFromLangChange}
          />
          <span className="bergamot-lang-arrow" aria-hidden="true">
            -&gt;
          </span>
          <BergamotLanguageCombobox
            id="bergamot-target-lang"
            ariaLabel={strings.setting_save_editor_bergamot_to_label || 'Target language'}
            value={effectiveTo}
            options={availableToLangs}
            disabled={availableToLangs.length === 0}
            align="right"
            onChange={handleToLangChange}
          />
        </div>
      </div>

      {isLoading && models.length === 0 ? (
        <p className="settings-save-editor-provider-hint">
          {strings.setting_save_editor_bergamot_loading || 'Loading offline models...'}
        </p>
      ) : isSameLanguage ? (
        <p className="settings-save-editor-provider-hint">
          {strings.setting_save_editor_bergamot_same_lang ||
            'Source and target languages are the same. No model download needed.'}
        </p>
      ) : selectedRouteModels.length > 0 ? (
        <div className="bergamot-model-list">
          {selectedRouteModels.map((model) => renderModelRow(model, 'route'))}
        </div>
      ) : null}

      {models.length > 0 && (
        <div className="setting-item setting-item-field bergamot-quick-install">
          <div className="bergamot-quick-install-header">
            <span className="setting-label">
              {strings.setting_save_editor_bergamot_quick_install_label || 'Quick Install'}
            </span>
            {batchState && (
              <div className="bergamot-quick-install-status">
                <span className="bergamot-model-badge">
                  {(
                    strings.setting_save_editor_bergamot_batch_progress ||
                    'Downloading {completed}/{total}...'
                  )
                    .replace('{completed}', String(batchState.completed))
                    .replace('{total}', String(batchState.total))}
                </span>
                <button
                  type="button"
                  className="secondary-btn"
                  aria-disabled={batchState.isCancelling}
                  onClick={() => void handleCancelBatch()}
                >
                  {batchState.isCancelling
                    ? strings.setting_save_editor_bergamot_cancelling || 'Cancelling...'
                    : strings.setting_save_editor_bergamot_cancel || 'Cancel'}
                </button>
              </div>
            )}
          </div>
          <div className="bergamot-quick-install-actions">
            {commonModels.length > 0 && (
              <button
                type="button"
                className="secondary-btn bergamot-quick-install-btn"
                data-tooltip={commonPairsTooltip || undefined}
                disabled={Boolean(batchState) || missingCommonModels.length === 0}
                onClick={() => void handleStartBatch('common', commonModels)}
              >
                <span>
                  {strings.setting_save_editor_bergamot_install_common ||
                    'Install Common Models (Recommended)'}
                </span>
                <span className="bergamot-quick-install-size">
                  {missingCommonModels.length === 0
                    ? strings.setting_save_editor_bergamot_batch_installed || 'All Installed'
                    : `~${formatSizeMb(missingCommonBytes)}`}
                </span>
              </button>
            )}
            <button
              type="button"
              className="secondary-btn bergamot-quick-install-btn"
              disabled={Boolean(batchState) || missingAllModels.length === 0}
              onClick={() => void handleStartBatch('all', models)}
            >
              <span>
                {strings.setting_save_editor_bergamot_install_all || 'I Pay for the Storage'}
              </span>
              <span className="bergamot-quick-install-size">
                {missingAllModels.length === 0
                  ? strings.setting_save_editor_bergamot_batch_installed || 'All Installed'
                  : `~${formatSizeMb(missingAllBytes)}`}
              </span>
            </button>
          </div>
        </div>
      )}

      <div className="setting-item setting-item-field">
        <button
          type="button"
          className="setting-label bergamot-installed-toggle"
          aria-expanded={isInstalledExpanded}
          aria-controls="bergamot-installed-models-list"
          onClick={() => {
            setIsInstalledExpanded((prev) => {
              if (prev) {
                setRecentlyDeletedPairIds(new Set());
              }
              return !prev;
            });
          }}
        >
          <span className="bergamot-installed-chevron" aria-hidden="true">
            {isInstalledExpanded ? '▾' : '▸'}
          </span>
          <span>
            {strings.setting_save_editor_bergamot_installed_models_label ||
              'Installed & Active Models'}
          </span>
          <span className="bergamot-model-badge">{installedActiveCount}</span>
        </button>

        {isInstalledExpanded && (
          <div id="bergamot-installed-models-list" className="bergamot-model-list">
            {installedAndActiveModels.length > 0 ? (
              installedAndActiveModels.map((model) => renderModelRow(model, 'installed'))
            ) : (
              <p className="settings-save-editor-provider-hint">
                {strings.setting_save_editor_bergamot_empty || 'No offline models available.'}
              </p>
            )}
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
