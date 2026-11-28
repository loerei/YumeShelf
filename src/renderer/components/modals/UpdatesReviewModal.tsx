import React, { useState } from 'react';
import { Modal } from './Modal';
import { MarkdownLite } from '../MarkdownLite';
import {
  useNotification,
  type AppUpdateNotification,
} from '../../providers/NotificationProvider';
import { useLocaleStrings, type LocaleStrings } from '../../i18n/locale-strings';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type { ElectronAPI } from '../../../shared/types/ipc';
import type { UiStorageAdapter } from '../../state/ui-runtime-state';

export interface UpdatesReviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  electronAPI?: ElectronAPI;
  storage?: UiStorageAdapter;
}

function getStatusText(
  update: AppUpdateNotification,
  strings: LocaleStrings
): string {
  switch (update.phase) {
    case 'downloading':
      return (
        strings.app_update_review_status_downloading ||
        'Downloading and verifying the new build...'
      );
    case 'ready':
      return (
        strings.app_update_review_status_ready ||
        'The update is verified and ready. Click Restart and Update to apply it now.'
      );
    case 'error':
      return (
        update.error ||
        strings.app_update_review_error_generic ||
        'The app update could not be completed right now.'
      );
    case 'available':
      return update.downloadable
        ? strings.app_update_review_status_available ||
            'Review the release notes below, then click Update when you are ready.'
        : strings.app_update_review_status_manual ||
            'This update cannot be installed in place here. You can still open the download page.';
  }
}

export const UpdatesReviewModal: React.FC<UpdatesReviewModalProps> = ({
  isOpen,
  onClose,
  fallbackFocusRef,
  electronAPI,
  storage,
}) => {
  const {
    activeUpdate,
    startUpdateDownload,
    openUpdateDownloadPage,
    restartAndInstallUpdate,
    scheduleInstallOnNextLaunch,
    dismissUpdate,
  } = useNotification();
  const [isActionPending, setIsActionPending] = useState(false);

  const api =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
  const store =
    storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
  const strings = useLocaleStrings(store, api ?? null);

  const modalTitle = strings.updates_review_title || 'Review updates';

  const runAction = async (label: string, action: () => Promise<void>) => {
    if (isActionPending) return;
    setIsActionPending(true);
    try {
      await action();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error(`[UpdatesReviewModal] ${label}:`, {
        error: sanitizeUserPaths(rawMsg),
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
      });
    } finally {
      setIsActionPending(false);
    }
  };

  const handleOpenExternalUrl = (url: string) => {
    if (api?.openExternalUrl) {
      return api.openExternalUrl(url);
    }
    window.open(url, '_blank', 'noopener,noreferrer');
    return undefined;
  };

  const renderPrimaryAction = (update: AppUpdateNotification) => {
    if (update.phase === 'downloading') {
      return (
        <button
          type="button"
          className="small-btn"
          aria-disabled="true"
          style={{ pointerEvents: 'none' }}
        >
          {strings.app_update_review_status_downloading ||
            'Downloading and verifying the new build...'}
        </button>
      );
    }
    if (update.phase === 'ready') {
      return (
        <button
          type="button"
          className="small-btn"
          aria-disabled={isActionPending}
          style={isActionPending ? { pointerEvents: 'none' } : undefined}
          onClick={() => void runAction('Failed to install update', restartAndInstallUpdate)}
        >
          {strings.update_notification_restart_and_update || 'Restart and Update'}
        </button>
      );
    }
    if (update.phase === 'error') {
      return (
        <button
          type="button"
          className="small-btn"
          aria-disabled={isActionPending}
          style={isActionPending ? { pointerEvents: 'none' } : undefined}
          onClick={() => void runAction('Failed to retry update download', startUpdateDownload)}
        >
          {strings.app_update_review_action || 'Update'}
        </button>
      );
    }
    if (update.downloadable) {
      return (
        <button
          type="button"
          className="small-btn"
          aria-disabled={isActionPending}
          style={isActionPending ? { pointerEvents: 'none' } : undefined}
          onClick={() => void runAction('Failed to start update download', startUpdateDownload)}
        >
          {strings.update_notification_download || 'Download update'}
        </button>
      );
    }
    return (
      <button
        type="button"
        className="small-btn"
        aria-disabled={isActionPending}
        style={isActionPending ? { pointerEvents: 'none' } : undefined}
        onClick={() => void runAction('Failed to open download page', openUpdateDownloadPage)}
      >
        {strings.update_notification_open_download_page || 'Open download page'}
      </button>
    );
  };

  const progressPercent =
    activeUpdate?.phase === 'downloading'
      ? Math.round((activeUpdate.progress ?? 0) * 100)
      : 0;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      modalType="updates-review"
      fallbackFocusRef={fallbackFocusRef}
      className="settings-overlay"
      panelClassName="updates-review-panel"
      title={modalTitle}
    >
      <Modal.Header className="settings-header">{modalTitle}</Modal.Header>
      <Modal.Body className="updates-review-body">
        {!activeUpdate ? (
          <p className="updates-review-empty">
            {strings.app_update_review_notes_unavailable ||
              'Release notes are unavailable right now.'}
          </p>
        ) : (
          <section className="app-update-review-card">
            <div className="app-update-review-copy">
              <div className="app-update-review-eyebrow">
                {strings.app_update_review_eyebrow || 'App update'}
              </div>
              <h3>{activeUpdate.releaseName || strings.title || 'YumeShelf'}</h3>
              <p
                role={activeUpdate.phase === 'error' ? 'alert' : undefined}
                className={
                  activeUpdate.phase === 'error'
                    ? 'update-notification-error'
                    : undefined
                }
              >
                {getStatusText(activeUpdate, strings)}
              </p>
            </div>

            {activeUpdate.phase === 'downloading' && (
              <div className="app-update-progress-container">
                <div
                  className="loading-progress-track"
                  role="progressbar"
                  aria-valuenow={progressPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="loading-progress-bar"
                    style={{ width: `${progressPercent}%`, animation: 'none' }}
                  />
                </div>
              </div>
            )}

            <div className="app-update-review-notes">
              {activeUpdate.releaseNotes ? (
                <MarkdownLite
                  markdown={activeUpdate.releaseNotes}
                  onOpenExternalUrl={handleOpenExternalUrl}
                />
              ) : (
                <p>
                  {strings.app_update_review_notes_unavailable ||
                    'Release notes are unavailable right now.'}
                </p>
              )}
            </div>

            <div className="app-update-review-actions">
              {activeUpdate.phase === 'ready' && (
                <button
                  type="button"
                  className="text-btn app-update-review-opt-out-btn"
                  aria-disabled={isActionPending}
                  style={isActionPending ? { pointerEvents: 'none' } : undefined}
                  onClick={() =>
                    void runAction('Failed to defer update', async () => {
                      await scheduleInstallOnNextLaunch();
                      dismissUpdate();
                      onClose();
                    })
                  }
                >
                  {strings.post_update_notification_opt_out || "Don't show again"}
                </button>
              )}
              <button
                type="button"
                className="small-btn secondary-btn"
                aria-disabled={isActionPending}
                style={isActionPending ? { pointerEvents: 'none' } : undefined}
                onClick={() => {
                  if (!isActionPending) onClose();
                }}
              >
                {strings.update_notification_later || 'Remind later'}
              </button>
              {renderPrimaryAction(activeUpdate)}
            </div>
          </section>
        )}
      </Modal.Body>
    </Modal>
  );
};
