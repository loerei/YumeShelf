import React from 'react';
import type { LocaleStrings } from '../../i18n/locale-strings';

export type AppUpdateCheckStatus =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up-to-date' }
  | { kind: 'available'; version: string }
  | { kind: 'offline' }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'error' };

export interface SettingsUpdatesTabProps {
  language: string;
  strings: LocaleStrings;
  appUpdateMode: string;
  langPackUpdateMode: string;
  onAppUpdateModeChange: (nextMode: string) => void;
  onLangPackUpdateModeChange: (nextMode: string) => void;
  appUpdateCheckStatus?: AppUpdateCheckStatus;
  onCheckForAppUpdate?: () => void;
  onOpenAppUpdateDownloadPage?: () => void;
}

function getUpdateCheckStatusText(
  status: AppUpdateCheckStatus,
  strings: LocaleStrings
): string {
  switch (status.kind) {
    case 'checking':
      return strings.checking_for_updates || 'Checking...';
    case 'up-to-date':
      return strings.app_update_check_up_to_date || 'You are up to date.';
    case 'available': {
      const template =
        strings.app_update_check_available || 'Update available (v{version}).';
      return status.version
        ? template.replace('{version}', status.version)
        : strings.boot_app_update_available || 'New app update available';
    }
    case 'offline':
      return strings.app_update_check_offline || 'You are offline.';
    case 'unsupported':
      return (
        strings.app_update_check_unsupported ||
        'Automatic updates are not available in this build.'
      );
    case 'error':
      return strings.app_update_check_failed || 'Could not check for updates.';
    default:
      return '';
  }
}

export function SettingsUpdatesTab({
  language,
  strings,
  appUpdateMode,
  langPackUpdateMode,
  onAppUpdateModeChange,
  onLangPackUpdateModeChange,
  appUpdateCheckStatus = { kind: 'idle' },
  onCheckForAppUpdate,
  onOpenAppUpdateDownloadPage,
}: SettingsUpdatesTabProps): React.JSX.Element {
  const isChecking = appUpdateCheckStatus.kind === 'checking';
  const statusText = getUpdateCheckStatusText(appUpdateCheckStatus, strings);

  return (
    <div
      id="settings-panel-updates"
      role="tabpanel"
      aria-labelledby="settings-tab-updates"
      className="settings-tab-panel"
    >
      <div className="setting-item">
        <label htmlFor="app-updates-select">
          {strings.app_updates_label || 'App Updates'}
        </label>
        <div className="setting-control-zone setting-field-group">
          <button
            type="button"
            id="check-app-updates-btn"
            className="small-btn secondary-btn"
            disabled={isChecking}
            onClick={() => onCheckForAppUpdate?.()}
          >
            {isChecking
              ? strings.checking_for_updates || 'Checking...'
              : strings.check_for_updates || 'Check for updates'}
          </button>
          <select
            id="app-updates-select"
            value={appUpdateMode}
            onChange={(e) => onAppUpdateModeChange(e.target.value)}
          >
            <option value="automatic">
              {strings.update_mode_automatic || 'Automatic'}
            </option>
            <option value="notify">
              {language === 'en'
                ? 'Notify Only'
                : strings.update_mode_notify || 'Notify Only'}
            </option>
            <option value="off">{strings.update_mode_off || 'Off'}</option>
          </select>
        </div>
      </div>

      {appUpdateCheckStatus.kind !== 'idle' && (
        <div
          className="setting-update-check-feedback"
          role="status"
          aria-live="polite"
        >
          <span
            className={`setting-update-check-message is-${appUpdateCheckStatus.kind}`}
          >
            {statusText}
          </span>
          {appUpdateCheckStatus.kind === 'unsupported' &&
            onOpenAppUpdateDownloadPage && (
              <button
                type="button"
                className="setting-update-releases-link"
                onClick={() => onOpenAppUpdateDownloadPage()}
              >
                {strings.app_update_open_releases || 'Open Releases'}
              </button>
            )}
        </div>
      )}

      <div className="setting-item">
        <label htmlFor="lang-pack-updates-select">
          {strings.language_pack_updates_label || 'Language Pack Updates'}
        </label>
        <div className="setting-control-zone">
          <select
            id="lang-pack-updates-select"
            value={langPackUpdateMode}
            onChange={(e) => onLangPackUpdateModeChange(e.target.value)}
          >
            <option value="automatic">
              {strings.update_mode_automatic || 'Automatic'}
            </option>
            <option value="notify">
              {language === 'en'
                ? 'Notify Only'
                : strings.update_mode_notify || 'Notify Only'}
            </option>
            <option value="off">{strings.update_mode_off || 'Off'}</option>
          </select>
        </div>
      </div>
    </div>
  );
}
