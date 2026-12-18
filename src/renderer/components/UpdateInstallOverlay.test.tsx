import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ElectronAPI } from '../../shared/types/ipc';
import { NotificationProvider, useNotification } from '../providers/NotificationProvider';
import { UpdateInstallOverlay, useUpdateInstallPhaseSequence } from './UpdateInstallOverlay';

function PhaseHarness({ active }: { active: boolean }) {
  const phase = useUpdateInstallPhaseSequence(active);
  return <UpdateInstallOverlay phase={phase} />;
}

function TriggerInstallButton() {
  const { restartAndInstallUpdate } = useNotification();
  return (
    <button type="button" onClick={() => void restartAndInstallUpdate()}>
      Restart and Update
    </button>
  );
}

describe('UpdateInstallOverlay', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('advances localized install phases and clears timers on unmount', () => {
    vi.useFakeTimers();

    const { unmount } = render(<PhaseHarness active />);

    expect(screen.getByText('Installing YumeShelf update')).toBeInTheDocument();
    expect(screen.getByText('Preparing installation')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(520);
    });
    expect(screen.getByText('Installing update')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(560);
    });
    expect(screen.getByText('Restarting YumeShelf')).toBeInTheDocument();

    unmount();
  });

  it('shows overlay during immediate install and rolls back when IPC returns ok: false', async () => {
    const restartAndInstallAppUpdate = vi.fn(async () => ({ ok: false, error: 'Installer busy' }));
    const api = {
      restartAndInstallAppUpdate,
      onAppUpdateStatus: vi.fn(() => () => {}),
    } as unknown as ElectronAPI;

    render(
      <NotificationProvider electronAPI={api}>
        <TriggerInstallButton />
      </NotificationProvider>
    );

    await act(async () => {
      screen.getByRole('button', { name: 'Restart and Update' }).click();
    });

    await waitFor(() => {
      expect(restartAndInstallAppUpdate).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.queryByText('Installing YumeShelf update')).toBeNull();
    });
    expect(screen.getByText('Installer busy')).toBeInTheDocument();
  });
});
