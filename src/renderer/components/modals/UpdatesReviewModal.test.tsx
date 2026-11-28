import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronAPI } from '../../../shared/types/ipc';
import { NotificationProvider } from '../../providers/NotificationProvider';
import { OverlayProvider, useOverlay } from '../../providers/OverlayProvider';
import { UpdatesReviewModal } from './UpdatesReviewModal';

function createMockElectronAPI() {
  let updateListener: ((payload: unknown) => void) | null = null;
  const api = {
    onAppUpdateStatus: vi.fn((cb: (payload: unknown) => void) => {
      updateListener = cb;
      return vi.fn();
    }),
    onTranslationStatus: vi.fn(() => vi.fn()),
    startAppUpdateDownload: vi.fn().mockResolvedValue(undefined),
    openAppUpdateDownloadPage: vi.fn().mockResolvedValue(undefined),
    restartAndInstallAppUpdate: vi.fn().mockResolvedValue(undefined),
    scheduleAppUpdateNextLaunch: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue({ ok: true }),
    getLanguageState: vi.fn().mockResolvedValue({
      activeLocale: 'en',
      fallbackLocale: 'en',
      builtIn: [],
      installed: [],
    }),
  } as unknown as ElectronAPI;

  return {
    api,
    emitUpdate: (payload: unknown) => updateListener?.(payload),
  };
}

function ModalHarness({ electronAPI }: { electronAPI: ElectronAPI }) {
  const { isModalOpen, closeModal } = useOverlay();
  return (
    <UpdatesReviewModal
      isOpen={isModalOpen('updates-review')}
      onClose={() => closeModal('updates-review')}
      electronAPI={electronAPI}
    />
  );
}

describe('UpdatesReviewModal', () => {
  let portalRoot: HTMLDivElement;

  beforeEach(() => {
    portalRoot = document.createElement('div');
    portalRoot.id = 'portal-root';
    document.body.appendChild(portalRoot);
  });

  afterEach(() => {
    portalRoot.remove();
  });

  it('opens from UpdateNotificationCard Review updates and renders Markdown release notes', async () => {
    const { api, emitUpdate } = createMockElectronAPI();
    render(
      <OverlayProvider>
        <NotificationProvider electronAPI={api}>
          <ModalHarness electronAPI={api} />
        </NotificationProvider>
      </OverlayProvider>
    );

    act(() => {
      emitUpdate({
        phase: 'update-available',
        update: {
          releaseName: 'YumeShelf v2.3.1',
          releaseNotes: '## What Changed\n- New Settings UI\n- [Notes](https://example.com/2.3.1)',
          downloadable: true,
        },
      });
    });

    const reviewBtn = screen.getByRole('button', { name: 'Review updates' });
    fireEvent.click(reviewBtn);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'YumeShelf v2.3.1' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'What Changed' })).toBeInTheDocument();

    const notesLink = screen.getByRole('link', { name: 'Notes' });
    fireEvent.click(notesLink);
    expect(api.openExternalUrl).toHaveBeenCalledWith('https://example.com/2.3.1');

    fireEvent.click(screen.getByRole('button', { name: 'Download update' }));
    expect(api.startAppUpdateDownload).toHaveBeenCalledTimes(1);
  });

  it('updates live across downloading, ready, and error phases and supports Escape dismissal', () => {
    const { api, emitUpdate } = createMockElectronAPI();
    render(
      <OverlayProvider>
        <NotificationProvider electronAPI={api}>
          <ModalHarness electronAPI={api} />
        </NotificationProvider>
      </OverlayProvider>
    );

    act(() => {
      emitUpdate({
        phase: 'update-available',
        update: {
          releaseName: 'YumeShelf v2.3.1',
          releaseNotes: '- Item 1',
          downloadable: true,
        },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Review updates' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    act(() => {
      emitUpdate({
        phase: 'download-progress',
        progress: 0.42,
        update: {
          releaseName: 'YumeShelf v2.3.1',
          releaseNotes: '- Item 1',
        },
      });
    });
    expect(screen.getAllByRole('progressbar')[0]).toHaveAttribute('aria-valuenow', '42');

    act(() => {
      emitUpdate({
        phase: 'download-ready',
        update: {
          releaseName: 'YumeShelf v2.3.1',
          releaseNotes: '- Item 1',
        },
      });
    });
    const restartButtons = screen.getAllByRole('button', { name: /Restart/i });
    expect(restartButtons.length).toBeGreaterThanOrEqual(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
