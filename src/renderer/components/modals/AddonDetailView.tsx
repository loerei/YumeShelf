import React, { useEffect, useRef, useState } from 'react';
import type { AddonManifest, GameAddonConfig, InstalledAddonRecord } from '@yumeshelf/addons';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type { AddonDocType, AddonInstallProgressEvent, ElectronAPI } from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import {
  hasNewerCatalogVersion,
  isAppVersionTooOld,
  type AddonPendingAction,
} from '../../hooks/useAddonsManager';
import { MarkdownLite } from '../MarkdownLite';
import { AddonCredentialsSection } from './AddonCredentialsSection';
import { isValidHttpOrHttpsUrl } from './AddonRequestView';
import { AddonSettingsForm, type AddonSettingsMap } from './AddonSettingsForm';

export type AddonDetailSubTab = 'details' | 'settings' | 'changelog' | 'license';

const DOC_SUBTAB_MAP: Partial<Record<AddonDetailSubTab, AddonDocType>> = {
  details: 'readme',
  changelog: 'changelog',
  license: 'license',
};

type DocFetchState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly content: string | null }
  | { readonly status: 'error'; readonly error: string; readonly isRetrying?: boolean };

const SAFE_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;

export function getSafeAddonIconDataUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return SAFE_RASTER_DATA_URI_RE.test(trimmed) ? trimmed : null;
}

function getSafeHttpsUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) ? trimmed : null;
  } catch {
    return null;
  }
}

export interface AddonDetailViewProps {
  readonly addonId: string;
  readonly gameKey?: string;
  readonly isGameRunning?: boolean;
  readonly initialSubTab?: AddonDetailSubTab;
  readonly catalogManifest?: AddonManifest;
  readonly installedRecord?: InstalledAddonRecord;
  readonly gameAddonConfig?: GameAddonConfig;
  readonly iconDataUrl?: string | null;
  readonly appVersion: string | null;
  readonly pendingAction?: AddonPendingAction;
  readonly installProgress?: AddonInstallProgressEvent;
  readonly electronAPI?: Partial<ElectronAPI>;
  readonly strings: LocaleStrings;
  readonly onInstall: (addonId: string, mode: 'install' | 'update') => Promise<unknown>;
  readonly onUninstall: (addonId: string) => Promise<unknown>;
  readonly onTogglePin: (record: InstalledAddonRecord) => Promise<unknown>;
  readonly onToggleAutoUpdate: (record: InstalledAddonRecord) => Promise<unknown>;
  readonly onPickExternalExecutable?: (addonId: string) => Promise<boolean>;
  readonly onClearExternalExecutable?: (addonId: string) => Promise<boolean>;
  readonly onSaveSettings: (
    gameKey: string,
    addonId: string,
    settings: AddonSettingsMap
  ) => Promise<boolean>;
}

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

export function AddonDetailView({
  addonId,
  gameKey,
  isGameRunning = false,
  initialSubTab,
  catalogManifest,
  installedRecord,
  gameAddonConfig,
  iconDataUrl,
  appVersion,
  pendingAction,
  installProgress,
  electronAPI,
  strings,
  onInstall,
  onUninstall,
  onTogglePin,
  onToggleAutoUpdate,
  onPickExternalExecutable,
  onClearExternalExecutable,
  onSaveSettings,
}: AddonDetailViewProps): React.ReactElement {
  const api: Partial<ElectronAPI> | undefined =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);

  const [activeSubTab, setActiveSubTab] = useState<AddonDetailSubTab>(initialSubTab ?? 'details');
  const [docReloadCount, setDocReloadCount] = useState(0);
  const [docState, setDocState] = useState<DocFetchState>({ status: 'idle' });
  const browseBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (initialSubTab) {
      setActiveSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  const manifest = installedRecord?.manifest ?? catalogManifest;
  const displayName = manifest?.name || addonId;
  const displayVersion = installedRecord?.version || catalogManifest?.version || '';
  const author = manifest?.author || '';
  const description = manifest?.description || catalogManifest?.description || '';
  const safeIconUrl = getSafeAddonIconDataUrl(iconDataUrl);
  const safeAuthorUrl = getSafeHttpsUrl(
    installedRecord?.manifest?.authorUrl ?? catalogManifest?.authorUrl
  );
  const safeRepositoryUrl = getSafeHttpsUrl(
    installedRecord?.manifest?.repositoryUrl ?? catalogManifest?.repositoryUrl
  );
  const safeReadmeUrl =
    manifest?.readmeUrl && isValidHttpOrHttpsUrl(manifest.readmeUrl)
      ? manifest.readmeUrl.trim()
      : null;

  const hasUpdate = installedRecord
    ? hasNewerCatalogVersion(installedRecord, catalogManifest)
    : false;
  const versionLocked = isAppVersionTooOld(catalogManifest?.minAppVersion, appVersion);
  const isPending = Boolean(pendingAction);
  const externalExeSpec = installedRecord?.manifest?.externalExecutable;
  const boundExternalExe = installedRecord?.externalExecutablePath;

  const handleClearExternalExe = async () => {
    if (isPending || !boundExternalExe) return;
    const cleared = await onClearExternalExecutable?.(addonId);
    if (cleared) {
      queueMicrotask(() => {
        browseBtnRef.current?.focus();
      });
    }
  };
  const downloadPercent =
    installProgress && installProgress.status === 'downloading' && installProgress.percent !== null
      ? Math.max(0, Math.min(100, Math.round(installProgress.percent)))
      : null;

  useEffect(() => {
    const docType = DOC_SUBTAB_MAP[activeSubTab];
    if (!docType) {
      return;
    }
    if (!api?.getAddonDoc) {
      setDocState({ status: 'ready', content: null });
      return;
    }

    let cancelled = false;
    setDocState((prev) =>
      prev.status === 'error'
        ? { status: 'error', error: prev.error, isRetrying: true }
        : { status: 'loading' }
    );

    const run = async () => {
      try {
        const content = await api.getAddonDoc!(addonId, docType);
        if (cancelled) return;
        setDocState({ status: 'ready', content: typeof content === 'string' ? content : null });
      } catch (err) {
        if (cancelled) return;
        const safeError = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
        console.error('[AddonDetailView] Failed to load addon doc:', {
          addonId: sanitizeUserPaths(addonId),
          docType,
          error: safeError,
        });
        setDocState({ status: 'error', error: safeError, isRetrying: false });
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [addonId, activeSubTab, docReloadCount, api]);

  const handleOpenExternalUrl = (url: string) => {
    if (!isValidHttpOrHttpsUrl(url)) return;
    return api?.openExternalUrl?.(url);
  };

  const handleRetryDoc = () => {
    if (docState.status === 'error' && docState.isRetrying) return;
    setDocReloadCount((c) => c + 1);
  };

  return (
    <div className="addons-list" data-testid="addons-detail-tab-view">
      {downloadPercent !== null && (
        <div className="addons-progress-wrap is-detail-banner">
          <div
            className="addons-progress-track"
            role="progressbar"
            aria-valuenow={downloadPercent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="addons-progress-fill" style={{ width: `${downloadPercent}%` }} />
          </div>
          <span className="addons-progress-label">{downloadPercent}%</span>
        </div>
      )}

      <div className="addons-detail-header">
        <div className="addons-detail-identity">
          <div className="addons-detail-icon" data-testid="addon-detail-icon">
            {safeIconUrl ? (
              <img src={safeIconUrl} alt="" />
            ) : (
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect width="7" height="7" x="3" y="3" rx="1" />
                <rect width="7" height="7" x="14" y="3" rx="1" />
                <rect width="7" height="7" x="3" y="14" rx="1" />
                <path d="M17.5 14v7" />
                <path d="M14 17.5h7" />
              </svg>
            )}
          </div>

          <div className="addons-row-meta">
            <div className="addons-row-header">
              {safeRepositoryUrl ? (
                <a
                  href={safeRepositoryUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="addons-row-title addons-row-link"
                  data-testid="addon-detail-repo-link"
                  onClick={(e) => {
                    e.preventDefault();
                    void handleOpenExternalUrl(safeRepositoryUrl);
                  }}
                >
                  {displayName}
                </a>
              ) : (
                <span className="addons-row-title">{displayName}</span>
              )}
              {displayVersion && <span className="addons-row-version">v{displayVersion}</span>}
              {author &&
                (safeAuthorUrl ? (
                  <a
                    href={safeAuthorUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="addons-row-author addons-row-link"
                    data-testid="addon-detail-author-link"
                    onClick={(e) => {
                      e.preventDefault();
                      void handleOpenExternalUrl(safeAuthorUrl);
                    }}
                  >
                    {formatTemplate(strings.addons_by_author, { author })}
                  </a>
                ) : (
                  <span className="addons-row-author">
                    {formatTemplate(strings.addons_by_author, { author })}
                  </span>
                ))}
              {safeReadmeUrl && (
                <a
                  href={safeReadmeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="addons-row-url addons-detail-doc-link"
                  data-testid="addon-detail-readme-link"
                  onClick={(e) => {
                    e.preventDefault();
                    void handleOpenExternalUrl(safeReadmeUrl);
                  }}
                >
                  {strings.addons_detail_readme_link}
                </a>
              )}
            </div>
            {description && (
              <p className="addons-detail-desc" data-testid="addon-detail-description">
                {description}
              </p>
            )}
          </div>
        </div>

        <div className="addons-row-actions">
          {!installedRecord && (
            <button
              type="button"
              className="addons-btn is-primary"
              aria-disabled={isPending || versionLocked}
              onClick={() => {
                if (isPending || versionLocked) return;
                void onInstall(addonId, 'install');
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
                void onInstall(addonId, 'update');
              }}
            >
              {pendingAction === 'update' ? strings.addons_updating : strings.addons_update}
            </button>
          )}

          {installedRecord && (
            <>
              <label className="addons-checkbox-label" data-interactive="true">
                <input
                  type="checkbox"
                  checked={installedRecord.autoUpdate}
                  aria-label={formatTemplate(strings.addons_auto_update_aria, {
                    name: displayName,
                  })}
                  onChange={() => {
                    if (isPending) return;
                    void onToggleAutoUpdate(installedRecord);
                  }}
                />
                <span>{strings.addons_auto_update}</span>
              </label>

              <button
                type="button"
                className={`addons-btn ${installedRecord.pinned ? 'is-active' : ''}`}
                aria-pressed={installedRecord.pinned}
                aria-label={formatTemplate(
                  installedRecord.pinned ? strings.addons_unpin_aria : strings.addons_pin_aria,
                  { name: displayName }
                )}
                aria-disabled={isPending}
                onClick={() => {
                  if (isPending) return;
                  void onTogglePin(installedRecord);
                }}
              >
                {installedRecord.pinned ? strings.addons_unpin : strings.addons_pin}
              </button>

              <button
                type="button"
                className="addons-btn is-danger"
                aria-disabled={isPending}
                onClick={() => {
                  if (isPending) return;
                  void onUninstall(addonId);
                }}
              >
                {pendingAction === 'uninstall'
                  ? strings.addons_uninstalling
                  : strings.addons_uninstall}
              </button>
            </>
          )}
        </div>
      </div>

      {installedRecord && externalExeSpec && (
        <div className="addons-external-exe-section" data-testid="addon-external-exe-section">
          <div className="addons-external-exe-header">
            <span className="addons-external-exe-label">{externalExeSpec.label}</span>
            {externalExeSpec.description && (
              <p className="addons-external-exe-desc">{externalExeSpec.description}</p>
            )}
          </div>
          <div className="addons-external-exe-row">
            {boundExternalExe ? (
              <span
                className="addons-external-exe-path"
                title={boundExternalExe}
                data-testid="addon-external-exe-path"
              >
                {boundExternalExe}
              </span>
            ) : externalExeSpec.required !== false ? (
              <span
                className="addons-badge is-warning"
                data-testid="addon-external-exe-missing"
              >
                {strings.addons_external_exe_not_configured}
              </span>
            ) : (
              <span
                className="addons-external-exe-path"
                data-testid="addon-external-exe-optional"
              >
                {strings.addons_external_exe_optional_not_configured}
              </span>
            )}
            <div className="addons-row-actions">
              <button
                ref={browseBtnRef}
                type="button"
                className="addons-btn"
                aria-disabled={isPending}
                data-testid="addon-external-exe-browse"
                onClick={() => {
                  if (isPending) return;
                  void onPickExternalExecutable?.(addonId);
                }}
              >
                {strings.addons_external_exe_browse}
              </button>
              {boundExternalExe && (
                <button
                  type="button"
                  className="addons-btn"
                  aria-disabled={isPending}
                  data-testid="addon-external-exe-clear"
                  onClick={() => {
                    void handleClearExternalExe();
                  }}
                >
                  {strings.addons_external_exe_clear}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="addons-detail-subtabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'details'}
          className={`addons-detail-subtab ${activeSubTab === 'details' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('details')}
        >
          {strings.addons_detail_tab_details}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'settings'}
          className={`addons-detail-subtab ${activeSubTab === 'settings' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('settings')}
        >
          {strings.addons_detail_tab_settings}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'changelog'}
          className={`addons-detail-subtab ${activeSubTab === 'changelog' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('changelog')}
        >
          {strings.addons_detail_tab_changelog}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'license'}
          className={`addons-detail-subtab ${activeSubTab === 'license' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('license')}
        >
          {strings.addons_detail_tab_license}
        </button>
      </div>

      {DOC_SUBTAB_MAP[activeSubTab] && (
        <div data-testid={`addon-doc-${activeSubTab}`}>
          {docState.status === 'loading' && (
            <div className="addons-empty-state" role="status">
              {strings.addons_detail_doc_loading}
            </div>
          )}

          {docState.status === 'error' && (
            <div className="addons-banner is-error" role="alert" data-testid="addon-doc-error">
              <span>{docState.error || strings.addons_detail_doc_error}</span>
              <button
                type="button"
                className="addons-btn"
                aria-disabled={Boolean(docState.isRetrying)}
                onClick={handleRetryDoc}
              >
                {strings.addons_retry}
              </button>
            </div>
          )}

          {docState.status === 'ready' && (
            docState.content ? (
              <MarkdownLite
                markdown={docState.content}
                className="addons-detail-markdown"
                onOpenExternalUrl={handleOpenExternalUrl}
              />
            ) : activeSubTab === 'details' && manifest?.description ? (
              <MarkdownLite
                markdown={manifest.description}
                className="addons-detail-markdown"
                onOpenExternalUrl={handleOpenExternalUrl}
              />
            ) : (
              <div className="addons-empty-state">
                {activeSubTab === 'details'
                  ? strings.addons_detail_doc_empty
                  : activeSubTab === 'changelog'
                    ? strings.addons_detail_changelog_empty
                    : strings.addons_detail_license_empty}
              </div>
            )
          )}
        </div>
      )}

      {activeSubTab === 'settings' && (
        <div className="addons-settings-container" data-testid="addon-settings-tab-content">
          {manifest?.credentialsSchema && manifest.credentialsSchema.length > 0 && (
            <AddonCredentialsSection
              key={addonId}
              addonId={addonId}
              credentialsSchema={manifest.credentialsSchema}
              electronAPI={api}
              strings={strings}
            />
          )}
          <AddonSettingsForm
            addonId={addonId}
            gameKey={gameKey}
            isGameRunning={isGameRunning}
            configSchema={manifest?.configSchema}
            initialSettings={gameAddonConfig?.settings}
            strings={strings}
            onSaveSettings={async (nextSettings) => {
              if (!gameKey) return false;
              return onSaveSettings(gameKey, addonId, nextSettings);
            }}
          />
        </div>
      )}
    </div>
  );
}
