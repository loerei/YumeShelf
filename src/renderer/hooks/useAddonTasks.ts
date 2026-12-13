import { useCallback, useSyncExternalStore } from 'react';
import type {
  AddonTaskEvent,
  AddonTaskListSnapshot,
  AddonTaskRecord,
} from '@yumeshelf/addons';
import type { ElectronAPI } from '../../shared/types/ipc';

export const MAX_RECENT_TASK_HISTORY = 20;

export type AddonTasksElectronAPI = Pick<
  Partial<ElectronAPI>,
  'listAddonTasks' | 'cancelAddonTask' | 'onAddonTaskEvent'
>;

export type ActiveAddonTask = AddonTaskRecord & { readonly status: 'running' };
export type QueuedAddonTask = AddonTaskRecord & { readonly status: 'queued' };
export type RecentAddonTask = AddonTaskRecord & {
  readonly status: 'completed' | 'failed' | 'cancelled';
};

export interface AddonTasksSnapshot {
  readonly active: ActiveAddonTask | null;
  readonly queued: readonly QueuedAddonTask[];
  readonly recent: readonly RecentAddonTask[];
}

export interface UseAddonTasksResult {
  readonly active: ActiveAddonTask | null;
  readonly queued: readonly QueuedAddonTask[];
  readonly recent: readonly RecentAddonTask[];
  readonly cancelTask: (taskId: string) => Promise<boolean>;
  readonly dismissFinished: () => void;
}

const EMPTY_SNAPSHOT: AddonTasksSnapshot = Object.freeze({
  active: null,
  queued: Object.freeze([]),
  recent: Object.freeze([]),
});

const EMPTY_BLOCKING_KEYS: ReadonlySet<string> = new Set<string>();

function computeBlockingGameKeys(snapshot: AddonTasksSnapshot): ReadonlySet<string> {
  const keys = new Set<string>();
  if (snapshot.active && snapshot.active.mutatesGameFiles !== false) {
    keys.add(snapshot.active.gameKey);
  }
  for (const task of snapshot.queued) {
    if (task.mutatesGameFiles !== false) {
      keys.add(task.gameKey);
    }
  }
  return keys;
}

function areSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false;
    }
  }
  return true;
}

function isTerminalTask(task: AddonTaskRecord): task is RecentAddonTask {
  return task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';
}

class AddonTaskStore {
  private readonly listeners = new Set<() => void>();
  private snapshot: AddonTasksSnapshot = EMPTY_SNAPSHOT;
  private blockingGameKeys: ReadonlySet<string> = EMPTY_BLOCKING_KEYS;
  private lastSeqByTaskId = new Map<string, number>();
  private unsubscribeEvent: (() => void) | null = null;
  private generation = 0;

  constructor(private readonly api: AddonTasksElectronAPI | null) {}

  public subscribe = (listener: () => void): (() => void) => {
    const wasEmpty = this.listeners.size === 0;
    this.listeners.add(listener);

    if (wasEmpty) {
      this.start();
    }

    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stopAndReset();
      }
    };
  };

  public getSnapshot = (): AddonTasksSnapshot => this.snapshot;

  public getBlockingGameKeys = (): ReadonlySet<string> => this.blockingGameKeys;

  public cancelTask = async (taskId: string): Promise<boolean> => {
    if (!this.api?.cancelAddonTask) {
      return false;
    }
    return this.api.cancelAddonTask(taskId);
  };

  public dismissFinished = (): void => {
    if (this.snapshot.recent.length === 0) {
      return;
    }
    this.updateSnapshot({
      active: this.snapshot.active,
      queued: this.snapshot.queued,
      recent: [],
    });
  };

  private start(): void {
    const currentGen = ++this.generation;

    if (typeof this.api?.onAddonTaskEvent === 'function') {
      this.unsubscribeEvent = this.api.onAddonTaskEvent((event) => {
        if (this.generation !== currentGen) {
          return;
        }
        this.applyEvent(event);
      });
    }

    if (typeof this.api?.listAddonTasks === 'function') {
      void Promise.resolve(this.api.listAddonTasks())
        .then((hydrated) => {
          if (this.generation !== currentGen || !hydrated) {
            return;
          }
          this.applyHydration(hydrated);
        })
        .catch(() => {
          // Hydration errors are non-fatal; live events will still update the drawer
        });
    }
  }

  private stopAndReset(): void {
    this.generation += 1;
    const unsub = this.unsubscribeEvent;
    this.unsubscribeEvent = null;
    if (typeof unsub === 'function') {
      try {
        unsub();
      } catch {
        // Ignore unsubscribe errors during teardown
      }
    }
    this.lastSeqByTaskId.clear();
    this.snapshot = EMPTY_SNAPSHOT;
    this.blockingGameKeys = EMPTY_BLOCKING_KEYS;
  }

  private applyEvent(event: AddonTaskEvent): void {
    if (!event || !event.task || typeof event.task.taskId !== 'string') {
      return;
    }
    const { task } = event;
    const effectiveSeq = Math.max(
      typeof event.seq === 'number' ? event.seq : 0,
      typeof task.seq === 'number' ? task.seq : 0
    );
    const prevSeq = this.lastSeqByTaskId.get(task.taskId);
    if (prevSeq !== undefined && effectiveSeq <= prevSeq) {
      return;
    }
    this.lastSeqByTaskId.set(task.taskId, effectiveSeq);

    let nextActive =
      this.snapshot.active?.taskId === task.taskId ? null : this.snapshot.active;
    const nextQueued = this.snapshot.queued.filter((item) => item.taskId !== task.taskId);
    const nextRecent = this.snapshot.recent.filter((item) => item.taskId !== task.taskId);

    if (task.status === 'running') {
      nextActive = task;
    } else if (task.status === 'queued') {
      nextQueued.push(task);
    } else if (isTerminalTask(task)) {
      nextRecent.unshift(task);
      if (nextRecent.length > MAX_RECENT_TASK_HISTORY) {
        nextRecent.length = MAX_RECENT_TASK_HISTORY;
      }
    }

    this.updateSnapshot({
      active: nextActive,
      queued: nextQueued,
      recent: nextRecent,
    });
  }

  private applyHydration(hydrated: AddonTaskListSnapshot): void {
    let nextActive = this.snapshot.active;
    const queuedMap = new Map<string, QueuedAddonTask>();
    for (const q of this.snapshot.queued) {
      queuedMap.set(q.taskId, q);
    }
    const recentList: RecentAddonTask[] = [...this.snapshot.recent];
    const recentIds = new Set(recentList.map((r) => r.taskId));
    let changed = false;

    const considerTask = (task: AddonTaskRecord): boolean => {
      const prevSeq = this.lastSeqByTaskId.get(task.taskId);
      if (prevSeq !== undefined && task.seq <= prevSeq) {
        return false;
      }
      this.lastSeqByTaskId.set(task.taskId, task.seq);
      return true;
    };

    if (hydrated.active && considerTask(hydrated.active)) {
      queuedMap.delete(hydrated.active.taskId);
      if (!nextActive || nextActive.taskId === hydrated.active.taskId || hydrated.active.seq > nextActive.seq) {
        nextActive = hydrated.active;
      }
      changed = true;
    }

    if (Array.isArray(hydrated.queued)) {
      for (const task of hydrated.queued) {
        if (considerTask(task)) {
          queuedMap.set(task.taskId, task);
          changed = true;
        }
      }
    }

    if (Array.isArray(hydrated.recent)) {
      for (const task of hydrated.recent) {
        if (considerTask(task) && !recentIds.has(task.taskId)) {
          recentList.push(task);
          recentIds.add(task.taskId);
          changed = true;
        }
      }
    }

    if (!changed) {
      return;
    }

    if (recentList.length > MAX_RECENT_TASK_HISTORY) {
      recentList.length = MAX_RECENT_TASK_HISTORY;
    }

    this.updateSnapshot({
      active: nextActive,
      queued: [...queuedMap.values()],
      recent: recentList,
    });
  }

  private updateSnapshot(next: AddonTasksSnapshot): void {
    this.snapshot = next;
    const nextBlocking = computeBlockingGameKeys(next);
    if (!areSetsEqual(this.blockingGameKeys, nextBlocking)) {
      this.blockingGameKeys = nextBlocking;
    }
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

const storesByApi = new WeakMap<AddonTasksElectronAPI, AddonTaskStore>();
const noopStore = new AddonTaskStore(null);

function getStoreForApi(api: AddonTasksElectronAPI | undefined): AddonTaskStore {
  if (!api) {
    return noopStore;
  }
  let store = storesByApi.get(api);
  if (!store) {
    store = new AddonTaskStore(api);
    storesByApi.set(api, store);
  }
  return store;
}

export function useAddonTasks(electronAPI?: AddonTasksElectronAPI): UseAddonTasksResult {
  const resolvedApi =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
  const store = getStoreForApi(resolvedApi);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const cancelTask = useCallback(
    (taskId: string) => store.cancelTask(taskId),
    [store]
  );

  const dismissFinished = useCallback(() => {
    store.dismissFinished();
  }, [store]);

  return {
    active: snapshot.active,
    queued: snapshot.queued,
    recent: snapshot.recent,
    cancelTask,
    dismissFinished,
  };
}

export function useBlockingAddonGameKeys(
  electronAPI?: AddonTasksElectronAPI
): ReadonlySet<string> {
  const resolvedApi =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
  const store = getStoreForApi(resolvedApi);
  return useSyncExternalStore(
    store.subscribe,
    store.getBlockingGameKeys,
    store.getBlockingGameKeys
  );
}
