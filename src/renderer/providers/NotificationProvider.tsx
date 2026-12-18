import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type React from 'react';
import { createPortal } from 'react-dom';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';
import type { ElectronAPI } from '../../shared/types/ipc';
import { ToastPill } from '../components/ToastPill';
import {
  UpdateInstallOverlay,
  useUpdateInstallPhaseSequence,
  waitForNextPaint,
} from '../components/UpdateInstallOverlay';
import { UpdateNotificationCard } from '../components/UpdateNotificationCard';
import { useOptionalOverlay } from './OverlayProvider';

export type AppUpdatePhase = 'available' | 'downloading' | 'ready' | 'error';

export type AppUpdateNotification =
  | {
      readonly phase: 'available';
      readonly releaseName?: string;
      readonly releaseNotes?: string;
      readonly releaseUrl?: string;
      readonly downloadable?: boolean;
    }
  | {
      readonly phase: 'downloading';
      readonly releaseName?: string;
      readonly releaseNotes?: string;
      readonly releaseUrl?: string;
      readonly progress?: number;
    }
  | {
      readonly phase: 'ready';
      readonly releaseName?: string;
      readonly releaseNotes?: string;
      readonly releaseUrl?: string;
    }
  | {
      readonly phase: 'error';
      readonly releaseName?: string;
      readonly releaseNotes?: string;
      readonly releaseUrl?: string;
      readonly error: string;
    };

export interface RawAppUpdatePayload {
  phase:
    | 'update-available'
    | 'download-started'
    | 'download-progress'
    | 'download-ready'
    | 'download-failed'
    | 'install-preparing'
    | 'install-deferred'
    | 'install-handoff';
  update?: {
    releaseName?: string;
    releaseNotes?: string;
    releaseUrl?: string;
    downloadable?: boolean;
    downloadReady?: boolean;
  };
  progress?: number;
  downloaded?: number;
  total?: number;
  error?: string;
  reason?: string;
}

export function clampProgress(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
  return Math.max(0, Math.min(1, val));
}

export function parseAppUpdatePayload(raw: unknown): AppUpdateNotification | null {
  if (!raw || typeof raw !== 'object' || !('phase' in raw)) return null;
  const payload = raw as RawAppUpdatePayload;
  const update = payload.update;
  switch (payload.phase) {
    case 'update-available':
      return {
        phase: 'available',
        releaseName: update?.releaseName,
        releaseNotes: update?.releaseNotes,
        releaseUrl: update?.releaseUrl,
        downloadable: update?.downloadable !== false,
      };
    case 'download-started':
    case 'download-progress': {
      const directProgress = clampProgress(payload.progress);
      const calculatedProgress =
        typeof payload.downloaded === 'number' &&
        typeof payload.total === 'number' &&
        Number.isFinite(payload.downloaded) &&
        Number.isFinite(payload.total) &&
        payload.total > 0 &&
        payload.downloaded >= 0
          ? clampProgress(payload.downloaded / payload.total)
          : undefined;
      const progress = directProgress ?? calculatedProgress;
      return {
        phase: 'downloading',
        releaseName: update?.releaseName,
        releaseNotes: update?.releaseNotes,
        releaseUrl: update?.releaseUrl,
        progress,
      };
    }
    case 'download-ready':
    case 'install-deferred':
    case 'install-preparing':
    case 'install-handoff':
      return {
        phase: 'ready',
        releaseName: update?.releaseName,
        releaseNotes: update?.releaseNotes,
        releaseUrl: update?.releaseUrl,
      };
    case 'download-failed':
      return {
        phase: 'error',
        releaseName: update?.releaseName,
        releaseNotes: update?.releaseNotes,
        releaseUrl: update?.releaseUrl,
        error:
          payload.error || payload.reason
            ? sanitizeUserPaths(String(payload.error || payload.reason))
            : 'Update download failed',
      };
    default:
      return null;
  }
}

export interface NotificationContextValue {
  showToast: (message: string, durationMs?: number) => void;
  activeUpdate: AppUpdateNotification | null;
  dismissUpdate: () => void;
  startUpdateDownload: () => Promise<void>;
  openUpdateDownloadPage: () => Promise<void>;
  restartAndInstallUpdate: () => Promise<void>;
  scheduleInstallOnNextLaunch: () => Promise<void>;
  setFallbackFocusTarget: (target: HTMLElement | null) => void;
}

export interface NotificationProviderProps {
  children: ReactNode;
  electronAPI?: ElectronAPI;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

export function useNotification(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotification must be used within a NotificationProvider');
  }
  return ctx;
}

function serializeRawPayload(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

export function NotificationProvider({
  children,
  electronAPI,
  fallbackFocusRef,
}: NotificationProviderProps) {
  const overlay = useOptionalOverlay();
  const api = electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);

  const [toast, setToast] = useState<{ message: string; durationMs?: number; id: number } | null>(null);
  const [activeUpdate, setActiveUpdate] = useState<AppUpdateNotification | null>(null);
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);
  const installPhase = useUpdateInstallPhaseSequence(isInstallingUpdate);

  const toastCounterRef = useRef(0);
  const dynamicFallbackRef = useRef<HTMLElement | null>(null);
  const effectiveFallbackFocusRef = fallbackFocusRef ?? dynamicFallbackRef;

  const showToast = useCallback((message: string, durationMs?: number) => {
    toastCounterRef.current += 1;
    setToast({ message, durationMs, id: toastCounterRef.current });
  }, []);

  const dismissToast = useCallback(() => {
    setToast(null);
  }, []);

  const dismissUpdate = useCallback(() => {
    setActiveUpdate(null);
  }, []);

  const setFallbackFocusTarget = useCallback((target: HTMLElement | null) => {
    dynamicFallbackRef.current = target;
  }, []);

  useEffect(() => {
    const unsubUpdate = api?.onAppUpdateStatus?.((raw: unknown) => {
      const parsed = parseAppUpdatePayload(raw);
      if (!parsed) {
        console.warn(
          '[NotificationProvider] Dropped unparseable update payload:',
          sanitizeUserPaths(serializeRawPayload(raw))
        );
        return;
      }
      setActiveUpdate(parsed);
    });

    return () => {
      unsubUpdate?.();
    };
  }, [api]);

  const startUpdateDownload = useCallback(async () => {
    try {
      await api?.startAppUpdateDownload?.();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const sanitizedMsg = sanitizeUserPaths(rawMsg);
      const sanitizedStack = err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined;
      console.error('[NotificationProvider] Failed to start update download:', {
        error: sanitizedMsg,
        stack: sanitizedStack,
      });
      showToast(`Update download failed: ${sanitizedMsg}`);
    }
  }, [api, showToast]);

  const openUpdateDownloadPage = useCallback(async () => {
    try {
      await api?.openAppUpdateDownloadPage?.();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const sanitizedMsg = sanitizeUserPaths(rawMsg);
      const sanitizedStack = err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined;
      console.error('[NotificationProvider] Failed to open update download page:', {
        error: sanitizedMsg,
        stack: sanitizedStack,
      });
      showToast(`Failed to open download page: ${sanitizedMsg}`);
    }
  }, [api, showToast]);

  const restartAndInstallUpdate = useCallback(async () => {
    setIsInstallingUpdate(true);
    try {
      await waitForNextPaint();
      const result = await api?.restartAndInstallAppUpdate?.();
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
        setIsInstallingUpdate(false);
        const detail =
          'error' in result && typeof result.error === 'string' && result.error
            ? sanitizeUserPaths(result.error)
            : 'Failed to install update';
        showToast(detail);
      }
    } catch (err) {
      setIsInstallingUpdate(false);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const sanitizedMsg = sanitizeUserPaths(rawMsg);
      const sanitizedStack = err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined;
      console.error('[NotificationProvider] Failed to install update:', {
        error: sanitizedMsg,
        stack: sanitizedStack,
      });
      showToast(`Failed to install update: ${sanitizedMsg}`);
    }
  }, [api, showToast]);

  const scheduleInstallOnNextLaunch = useCallback(async () => {
    try {
      await api?.scheduleAppUpdateNextLaunch?.();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const sanitizedMsg = sanitizeUserPaths(rawMsg);
      const sanitizedStack = err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined;
      console.error('[NotificationProvider] Failed to schedule update install on next launch:', {
        error: sanitizedMsg,
        stack: sanitizedStack,
      });
      showToast(`Failed to schedule update: ${sanitizedMsg}`);
    }
  }, [api, showToast]);

  const value = useMemo<NotificationContextValue>(
    () => ({
      showToast,
      activeUpdate,
      dismissUpdate,
      startUpdateDownload,
      openUpdateDownloadPage,
      restartAndInstallUpdate,
      scheduleInstallOnNextLaunch,
      setFallbackFocusTarget,
    }),
    [
      showToast,
      activeUpdate,
      dismissUpdate,
      startUpdateDownload,
      openUpdateDownloadPage,
      restartAndInstallUpdate,
      scheduleInstallOnNextLaunch,
      setFallbackFocusTarget,
    ]
  );

  const portalTarget =
    typeof document !== 'undefined'
      ? document.getElementById('portal-root') ?? document.body
      : null;

  return (
    <NotificationContext.Provider value={value}>
      {children}
      {portalTarget &&
        createPortal(
          <>
            {activeUpdate && (
              <div className="update-notification-host">
                <UpdateNotificationCard
                  update={activeUpdate}
                  onDismiss={dismissUpdate}
                  onStartDownload={startUpdateDownload}
                  onOpenDownloadPage={openUpdateDownloadPage}
                  onInstall={restartAndInstallUpdate}
                  onReviewUpdates={
                    overlay ? () => overlay.openModal('updates-review') : undefined
                  }
                  onOptOut={
                    activeUpdate.phase === 'ready'
                      ? async () => {
                          await scheduleInstallOnNextLaunch();
                          dismissUpdate();
                        }
                      : undefined
                  }
                  fallbackFocusRef={effectiveFallbackFocusRef}
                  electronAPI={api}
                />
              </div>
            )}
            <ToastPill
              message={toast?.message ?? null}
              durationMs={toast?.durationMs}
              toastId={toast?.id}
              onDismiss={dismissToast}
            />
            {isInstallingUpdate && <UpdateInstallOverlay phase={installPhase} />}
          </>,
          portalTarget
        )}
    </NotificationContext.Provider>
  );
}
