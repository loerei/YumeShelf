import React from 'react';
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  AddonTaskEvent,
  AddonTaskListSnapshot,
  AddonTaskRecord,
} from '@yumeshelf/addons';
import {
  MAX_RECENT_TASK_HISTORY,
  useAddonTasks,
  useBlockingAddonGameKeys,
  type AddonTasksElectronAPI,
  type UseAddonTasksResult,
} from './useAddonTasks';

function createTask(
  overrides: Partial<AddonTaskRecord> & { status: AddonTaskRecord['status'] }
): AddonTaskRecord {
  const base = {
    taskId: 'task-1',
    seq: 1,
    gameKey: 'game-1',
    gameName: 'Sample Game',
    addonId: 'addon-1',
    addonName: 'Translator',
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
      percent: 0,
      step: null,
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
      errorMessage: 'Failed',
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

function createMockTaskApi(initialSnapshot?: AddonTaskListSnapshot) {
  let listener: ((event: AddonTaskEvent) => void) | null = null;
  const unsubscribe = vi.fn(() => {
    listener = null;
  });
  let resolveList!: (snapshot: AddonTaskListSnapshot) => void;
  const deferredList = new Promise<AddonTaskListSnapshot>((resolve) => {
    resolveList = resolve;
  });

  const api: AddonTasksElectronAPI = {
    listAddonTasks: vi.fn(() =>
      initialSnapshot ? Promise.resolve(initialSnapshot) : deferredList
    ),
    cancelAddonTask: vi.fn(async () => true),
    onAddonTaskEvent: vi.fn((cb) => {
      listener = cb;
      return unsubscribe;
    }),
  };

  return {
    api,
    unsubscribe,
    resolveList,
    emit: (event: AddonTaskEvent) => {
      listener?.(event);
    },
  };
}

describe('useAddonTasks & useBlockingAddonGameKeys', () => {
  it('does not overwrite a higher-seq live event when a stale listAddonTasks hydration resolves later', async () => {
    const mock = createMockTaskApi();
    let latest!: UseAddonTasksResult;

    function Probe() {
      latest = useAddonTasks(mock.api);
      return null;
    }

    render(React.createElement(Probe));

    // Live event arrives BEFORE listAddonTasks() resolves
    act(() => {
      mock.emit({
        seq: 10,
        task: createTask({
          taskId: 'task-1',
          seq: 10,
          status: 'running',
          percent: 65,
          step: 'Translating maps',
        }),
      });
    });

    expect(latest.active?.percent).toBe(65);
    expect(latest.active?.step).toBe('Translating maps');

    // Stale hydration resolves with older seq=4 for task-1 and a queued task-2
    await act(async () => {
      mock.resolveList({
        active: createTask({
          taskId: 'task-1',
          seq: 4,
          status: 'running',
          percent: 10,
          step: 'Old step',
        }) as AddonTaskRecord & { status: 'running' },
        queued: [
          createTask({
            taskId: 'task-2',
            seq: 5,
            gameKey: 'game-2',
            status: 'queued',
          }) as AddonTaskRecord & { status: 'queued' },
        ],
        recent: [],
      });
      await Promise.resolve();
    });

    // Live state for task-1 is preserved; task-2 from hydration is merged
    expect(latest.active?.percent).toBe(65);
    expect(latest.active?.step).toBe('Translating maps');
    expect(latest.queued).toHaveLength(1);
    expect(latest.queued[0].taskId).toBe('task-2');
  });

  it('preserves blockingGameKeys reference identity and causes 0 re-renders on running progress ticks', async () => {
    const mock = createMockTaskApi({
      active: createTask({
        taskId: 'task-1',
        seq: 2,
        gameKey: 'game-1',
        status: 'running',
        percent: 10,
        step: 'Step 1',
        mutatesGameFiles: true,
      }) as AddonTaskRecord & { status: 'running' },
      queued: [
        createTask({
          taskId: 'task-ro',
          seq: 3,
          gameKey: 'game-readonly',
          status: 'queued',
          mutatesGameFiles: false,
        }) as AddonTaskRecord & { status: 'queued' },
      ],
      recent: [],
    });

    const blockingRenderSnapshots: ReadonlySet<string>[] = [];
    let blockingRenderCount = 0;
    let latestTasks!: UseAddonTasksResult;

    function BlockingConsumer() {
      const keys = useBlockingAddonGameKeys(mock.api);
      blockingRenderCount += 1;
      blockingRenderSnapshots.push(keys);
      return null;
    }

    function TasksConsumer() {
      latestTasks = useAddonTasks(mock.api);
      return null;
    }

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(BlockingConsumer),
        React.createElement(TasksConsumer)
      )
    );

    // Wait for initial hydration
    await act(async () => {
      await Promise.resolve();
    });

    // Single subscription shared across both hooks
    expect(mock.api.listAddonTasks).toHaveBeenCalledTimes(1);
    expect(mock.api.onAddonTaskEvent).toHaveBeenCalledTimes(1);

    const initialBlocking = blockingRenderSnapshots[blockingRenderSnapshots.length - 1];
    expect(initialBlocking.has('game-1')).toBe(true);
    expect(initialBlocking.has('game-readonly')).toBe(false);
    const rendersAfterHydration = blockingRenderCount;

    // Emit multiple progress-only ticks for the same active task
    act(() => {
      mock.emit({
        seq: 4,
        task: createTask({
          taskId: 'task-1',
          seq: 4,
          gameKey: 'game-1',
          status: 'running',
          percent: 45,
          step: 'Step 2',
          mutatesGameFiles: true,
        }),
      });
      mock.emit({
        seq: 5,
        task: createTask({
          taskId: 'task-1',
          seq: 5,
          gameKey: 'game-1',
          status: 'running',
          percent: 80,
          step: 'Step 3',
          mutatesGameFiles: true,
        }),
      });
    });

    expect(latestTasks.active?.percent).toBe(80);
    expect(blockingRenderCount).toBe(rendersAfterHydration);
    expect(
      Object.is(
        initialBlocking,
        blockingRenderSnapshots[blockingRenderSnapshots.length - 1]
      )
    ).toBe(true);
  });

  it('unsubscribes and resets on last unmount and discards late in-flight hydration', async () => {
    const mock = createMockTaskApi();

    function Consumer() {
      useAddonTasks(mock.api);
      return null;
    }

    const { unmount } = render(React.createElement(Consumer));
    expect(mock.api.onAddonTaskEvent).toHaveBeenCalledTimes(1);

    // Unmount before listAddonTasks() resolves
    unmount();
    expect(mock.unsubscribe).toHaveBeenCalledTimes(1);

    // Resolve stale in-flight hydration after unmount
    await act(async () => {
      mock.resolveList({
        active: createTask({
          taskId: 'stale-task',
          seq: 1,
          status: 'running',
          percent: 50,
          step: 'Should be discarded',
        }) as AddonTaskRecord & { status: 'running' },
        queued: [],
        recent: [],
      });
      await Promise.resolve();
    });

    // Re-mount with a fresh consumer: state must start clean (empty), not stale
    let remounted!: UseAddonTasksResult;
    mock.api.listAddonTasks = vi.fn(() => new Promise<AddonTaskListSnapshot>(() => {}));

    function RemountConsumer() {
      remounted = useAddonTasks(mock.api);
      return null;
    }

    render(React.createElement(RemountConsumer));
    expect(remounted.active).toBeNull();
    expect(remounted.queued).toHaveLength(0);
    expect(remounted.recent).toHaveLength(0);
  });

  it('caps recent history at 20 entries and clears recent via dismissFinished', () => {
    const mock = createMockTaskApi({ active: null, queued: [], recent: [] });
    let latest!: UseAddonTasksResult;

    function Consumer() {
      latest = useAddonTasks(mock.api);
      return null;
    }

    render(React.createElement(Consumer));

    act(() => {
      for (let i = 1; i <= MAX_RECENT_TASK_HISTORY + 5; i += 1) {
        mock.emit({
          seq: i,
          task: createTask({
            taskId: `task-${i}`,
            seq: i,
            status: 'completed',
          }),
        });
      }
    });

    expect(latest.recent).toHaveLength(MAX_RECENT_TASK_HISTORY);
    expect(latest.recent[0].taskId).toBe(`task-${MAX_RECENT_TASK_HISTORY + 5}`);

    act(() => {
      latest.dismissFinished();
    });
    expect(latest.recent).toHaveLength(0);
  });
});
