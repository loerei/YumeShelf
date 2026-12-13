import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  AddonTaskEvent,
  AddonTaskListSnapshot,
  AddonTaskRecord,
} from '@yumeshelf/addons';
import type { AddonTasksElectronAPI } from '../hooks/useAddonTasks';
import { FloatingTaskDrawer } from './FloatingTaskDrawer';

function createTask(
  overrides: Partial<AddonTaskRecord> & { status: AddonTaskRecord['status'] }
): AddonTaskRecord {
  const base = {
    taskId: 'task-1',
    seq: 1,
    gameKey: 'game-1',
    gameName: 'Sample Game',
    addonId: 'addon-1',
    addonName: 'RPGM Translator',
    actionId: 'translate',
    actionLabel: 'Pre-Translate',
    mutatesGameFiles: true,
    cancellable: true,
    createdAt: 1000,
  };
  if (overrides.status === 'running') {
    return {
      ...base,
      startedAt: 1100,
      percent: 40,
      step: 'Processing map 1',
      ...overrides,
    } as AddonTaskRecord;
  }
  if (overrides.status === 'completed') {
    return {
      ...base,
      startedAt: 1100,
      finishedAt: 1200,
      ...overrides,
    } as AddonTaskRecord;
  }
  if (overrides.status === 'failed') {
    return {
      ...base,
      finishedAt: 1200,
      errorMessage: 'Process exited with code 1',
      ...overrides,
    } as AddonTaskRecord;
  }
  if (overrides.status === 'cancelled') {
    return {
      ...base,
      finishedAt: 1200,
      ...overrides,
    } as AddonTaskRecord;
  }
  return {
    ...base,
    ...overrides,
  } as AddonTaskRecord;
}

function createDrawerApi(
  initialSnapshot: AddonTaskListSnapshot,
  cancelImpl?: (taskId: string) => Promise<boolean>
) {
  let listener: ((event: AddonTaskEvent) => void) | null = null;
  const api: AddonTasksElectronAPI = {
    listAddonTasks: vi.fn(async () => initialSnapshot),
    cancelAddonTask: vi.fn(cancelImpl ?? (async () => true)),
    onAddonTaskEvent: vi.fn((cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    }),
  };
  return {
    api,
    emit: (event: AddonTaskEvent) => {
      listener?.(event);
    },
  };
}

describe('FloatingTaskDrawer', () => {
  it('renders nothing when there are no active, queued, or recent tasks', async () => {
    const { api } = createDrawerApi({ active: null, queued: [], recent: [] });
    const { container } = render(<FloatingTaskDrawer electronAPI={api} />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(container.firstChild).toBeNull();
  });

  it('retains focus with aria-disabled="true" during pending cancel, blocks duplicate clicks, resets in finally, and surfaces sanitized errors', async () => {
    let rejectCancel!: (err: Error) => void;
    const cancelPromise = new Promise<boolean>((_resolve, reject) => {
      rejectCancel = reject;
    });

    const showToast = vi.fn();
    const { api } = createDrawerApi(
      {
        active: createTask({
          taskId: 'active-1',
          seq: 1,
          status: 'running',
          percent: null,
          step: 'Working...',
        }) as AddonTaskRecord & { status: 'running' },
        queued: [],
        recent: [],
      },
      () => cancelPromise
    );

    render(<FloatingTaskDrawer electronAPI={api} showToast={showToast} />);

    await act(async () => {
      await Promise.resolve();
    });

    const cancelBtn = screen.getByTestId('cancel-active-active-1') as HTMLButtonElement;
    cancelBtn.focus();
    expect(document.activeElement).toBe(cancelBtn);
    expect(cancelBtn.disabled).toBe(false);
    expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');

    // Click Cancel -> pending state uses aria-disabled="true", never native disabled, retains focus
    fireEvent.click(cancelBtn);
    expect(cancelBtn.disabled).toBe(false);
    expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(cancelBtn);
    expect(api.cancelAddonTask).toHaveBeenCalledTimes(1);

    // Duplicate click while pending is ignored
    fireEvent.click(cancelBtn);
    expect(api.cancelAddonTask).toHaveBeenCalledTimes(1);

    // Reject with a raw user path -> sanitized error surfaced, aria-disabled reset to "false"
    await act(async () => {
      rejectCancel(new Error('Failed to kill C:\\Users\\alice\\Games\\game.exe'));
      await Promise.resolve();
    });

    expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');
    expect(showToast).toHaveBeenCalledTimes(1);
    const toastMsg = showToast.mock.calls[0][0] as string;
    expect(toastMsg).toContain('<USER_DIR>');
    expect(toastMsg).not.toContain('alice');
    expect(screen.getByRole('alert').textContent).toContain('<USER_DIR>');
  });

  it('transfers focus deterministically via queueMicrotask to k+1, k-1, then drawer toggle when queued tasks are cancelled', async () => {
    const q1 = createTask({ taskId: 'q-1', seq: 1, status: 'queued', gameKey: 'g1', gameName: 'Game 1' });
    const q2 = createTask({ taskId: 'q-2', seq: 2, status: 'queued', gameKey: 'g2', gameName: 'Game 2' });
    const q3 = createTask({ taskId: 'q-3', seq: 3, status: 'queued', gameKey: 'g3', gameName: 'Game 3' });

    const apiHolder = createDrawerApi(
      {
        active: createTask({ taskId: 'a-1', seq: 0, status: 'running' }) as AddonTaskRecord & {
          status: 'running';
        },
        queued: [
          q1 as AddonTaskRecord & { status: 'queued' },
          q2 as AddonTaskRecord & { status: 'queued' },
          q3 as AddonTaskRecord & { status: 'queued' },
        ],
        recent: [],
      },
      async (taskId) => {
        apiHolder.emit({
          seq: 100 + Math.floor(Math.random() * 1000),
          task: createTask({ taskId, seq: 999, status: 'cancelled' }),
        });
        return true;
      }
    );

    render(<FloatingTaskDrawer electronAPI={apiHolder.api} />);

    await act(async () => {
      await Promise.resolve();
    });

    // Focus middle queued task (q-2) and cancel -> focus moves to next neighbor (q-3)
    const btnQ2 = screen.getByTestId('cancel-queued-q-2');
    btnQ2.focus();
    expect(document.activeElement).toBe(btnQ2);

    await act(async () => {
      fireEvent.click(btnQ2);
      await Promise.resolve();
      await Promise.resolve();
    });

    const btnQ3 = screen.getByTestId('cancel-queued-q-3');
    expect(document.activeElement).toBe(btnQ3);

    // Cancel last queued task (q-3) -> focus moves to previous neighbor (q-1)
    await act(async () => {
      fireEvent.click(btnQ3);
      await Promise.resolve();
      await Promise.resolve();
    });

    const btnQ1 = screen.getByTestId('cancel-queued-q-1');
    expect(document.activeElement).toBe(btnQ1);

    // Cancel final remaining queued task (q-1) -> focus moves to drawer header toggle
    await act(async () => {
      fireEvent.click(btnQ1);
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggleBtn = screen.getByRole('button', { name: /Collapse tasks/i });
    expect(document.activeElement).toBe(toggleBtn);
  });

  it('transfers focus to fallbackFocusRef (setting tabindex="-1" if non-focusable) when dismissing finished tasks hides the drawer', async () => {
    const { api } = createDrawerApi({
      active: null,
      queued: [],
      recent: [
        createTask({
          taskId: 'done-1',
          seq: 1,
          status: 'failed',
          errorMessage: 'Network error',
        }) as AddonTaskRecord & { status: 'failed' },
      ],
    });

    function Harness() {
      const fallbackRef = React.useRef<HTMLDivElement | null>(null);
      return (
        <>
          <div ref={fallbackRef} data-testid="library-grid-fallback">
            Library
          </div>
          <FloatingTaskDrawer electronAPI={api} fallbackFocusRef={fallbackRef} />
        </>
      );
    }

    render(<Harness />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText('Network error')).toBeTruthy();

    const dismissBtn = screen.getByTestId('task-drawer-dismiss');
    dismissBtn.focus();
    expect(document.activeElement).toBe(dismissBtn);

    await act(async () => {
      fireEvent.click(dismissBtn);
      await Promise.resolve();
    });

    expect(screen.queryByTestId('floating-task-drawer')).toBeNull();
    const fallbackEl = screen.getByTestId('library-grid-fallback');
    expect(fallbackEl.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(fallbackEl);
  });

  it('renders a 256-character step label and 20 queued tasks with truncation classes and visible action buttons', async () => {
    const longStep = 'S'.repeat(256);
    const queued = Array.from({ length: 20 }, (_, i) =>
      createTask({
        taskId: `q-${i + 1}`,
        seq: i + 2,
        gameKey: `game-${i + 1}`,
        gameName: `Very Long Game Title ${i + 1}`,
        status: 'queued',
      })
    ) as (AddonTaskRecord & { status: 'queued' })[];

    const { api } = createDrawerApi({
      active: createTask({
        taskId: 'active-long',
        seq: 1,
        status: 'running',
        percent: 55,
        step: longStep,
      }) as AddonTaskRecord & { status: 'running' },
      queued,
      recent: [],
    });

    render(<FloatingTaskDrawer electronAPI={api} />);

    await act(async () => {
      await Promise.resolve();
    });

    const drawer = screen.getByTestId('floating-task-drawer');
    expect(drawer.className).toContain('addons-task-drawer');
    expect(screen.getByText(longStep).className).toContain('addons-task-step');
    expect(screen.getByTestId('cancel-queued-q-20')).toBeTruthy();
    expect(drawer.querySelectorAll('.addons-task-actions').length).toBe(21);
  });
});
