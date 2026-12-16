import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { AddonManifest, GameAddonConfig, InstalledAddonRecord } from '@yumeshelf/addons';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';
import type {
  AddonCatalogIpcResult,
  AddonInstallProgressEvent,
  CreateSentAddonRequestIpcInput,
  CreateSentRequestIpcResult,
  ElectronAPI,
  GameAddonCompatibilityIpcEntry,
  SentAddonRequestIpcRecord,
  UninstallAddonIpcOptions,
} from '../../shared/types/ipc';
import { LibraryStoreContext } from '../context/LibraryStateContext';
import type { LocaleStrings } from '../i18n/locale-strings';

export type CatalogFetchState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: AddonCatalogIpcResult }
  | { readonly status: 'error'; readonly message: string };

export type GameAddonsFetchState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly entries: readonly GameAddonCompatibilityIpcEntry[] }
  | { readonly status: 'error'; readonly message: string };

export type AddonPendingAction =
  | 'install'
  | 'update'
  | 'uninstall'
  | 'pin'
  | 'autoUpdate'
  | 'externalExe';

export interface UseAddonsManagerOptions {
  readonly isOpen: boolean;
  readonly gameKey?: string;
  readonly electronAPI?: Partial<ElectronAPI>;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly strings?: Partial<LocaleStrings>;
}

export interface UseAddonsManagerResult {
  readonly catalogState: CatalogFetchState;
  readonly lastCatalogData: AddonCatalogIpcResult | null;
  readonly gameAddonsState: GameAddonsFetchState;
  readonly installed: readonly InstalledAddonRecord[];
  readonly sentRequests: readonly SentAddonRequestIpcRecord[];
  readonly appVersion: string | null;
  readonly pendingById: Readonly<Record<string, AddonPendingAction>>;
  readonly isImportingArchive: boolean;
  readonly isCheckingUpdates: boolean;
  readonly installProgressById: Readonly<Record<string, AddonInstallProgressEvent>>;
  readonly lastError: string | null;
  readonly clearLastError: () => void;
  readonly refreshCatalog: (targetGameKey?: string) => Promise<void>;
  readonly checkForUpdates: (targetGameKey?: string) => Promise<void>;
  readonly refreshInstalled: () => Promise<void>;
  readonly refreshForGame: (targetGameKey: string) => Promise<void>;
  readonly refreshSentRequests: () => Promise<void>;
  readonly installAddon: (addonId: string, mode?: 'install' | 'update') => Promise<InstalledAddonRecord | null>;
  readonly importLocalArchive: () => Promise<InstalledAddonRecord | null>;
  readonly uninstallAddon: (addonId: string, options?: UninstallAddonIpcOptions) => Promise<boolean>;
  readonly setPinned: (addonId: string, pinned: boolean) => Promise<boolean>;
  readonly setAutoUpdate: (addonId: string, autoUpdate: boolean) => Promise<boolean>;
  readonly pickExternalExecutable: (addonId: string) => Promise<boolean>;
  readonly clearExternalExecutable: (addonId: string) => Promise<boolean>;
  readonly setGameAddonConfig: (targetGameKey: string, config: GameAddonConfig) => Promise<GameAddonConfig[] | null>;
  readonly saveGameAddonSettings: (
    targetGameKey: string,
    addonId: string,
    settings: Readonly<Record<string, string | number | boolean>>
  ) => Promise<GameAddonConfig[] | null>;
  readonly removeGameAddonConfig: (targetGameKey: string, addonId: string) => Promise<GameAddonConfig[] | null>;
  readonly createSentRequest: (input: CreateSentAddonRequestIpcInput) => Promise<CreateSentRequestIpcResult | null>;
  readonly updateSentRequestIssueUrl: (id: string, issueUrl: string | null) => Promise<SentAddonRequestIpcRecord | null>;
  readonly deleteSentRequest: (id: string) => Promise<boolean>;
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('-')[0];
  const parts = cleaned.split('.');
  if (parts.length < 2 || parts.length > 3) {
    return null;
  }
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const patch = parts.length === 3 ? Number(parts[2]) : 0;
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  if (major < 0 || minor < 0 || patch < 0) {
    return null;
  }
  return [major, minor, patch];
}

export function compareSemverLite(a: string, b: string): number {
  const parsedA = parseSemverTuple(a);
  const parsedB = parseSemverTuple(b);
  if (!parsedA || !parsedB) {
    return a.localeCompare(b);
  }
  for (let i = 0; i < 3; i++) {
    if (parsedA[i] !== parsedB[i]) {
      return parsedA[i] > parsedB[i] ? 1 : -1;
    }
  }
  return 0;
}

export function isAppVersionTooOld(minAppVersion: string | undefined, currentAppVersion: string | null): boolean {
  if (!minAppVersion || !currentAppVersion) {
    return false;
  }
  return compareSemverLite(currentAppVersion, minAppVersion) < 0;
}

export function hasNewerCatalogVersion(
  installedRecord: InstalledAddonRecord,
  catalogManifest: AddonManifest | undefined
): boolean {
  if (!catalogManifest) {
    return false;
  }
  return compareSemverLite(catalogManifest.version, installedRecord.version) > 0;
}

function formatTemplate(template: string | undefined, fallback: string, vars: Record<string, string>): string {
  const base = typeof template === 'string' && template.length > 0 ? template : fallback;
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    base
  );
}

function sanitizeErrorDetails(err: unknown): { message: string; stack?: string } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = sanitizeUserPaths(rawMessage);
  const stack = err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined;
  return { message, stack };
}

export function useAddonsManager({
  isOpen,
  gameKey,
  electronAPI,
  showToast,
  strings,
}: UseAddonsManagerOptions): UseAddonsManagerResult {
  const api: Partial<ElectronAPI> | undefined =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
  const store = useContext(LibraryStoreContext);

  const [catalogState, setCatalogState] = useState<CatalogFetchState>({ status: 'idle' });
  const [lastCatalogData, setLastCatalogData] = useState<AddonCatalogIpcResult | null>(null);
  const [gameAddonsState, setGameAddonsState] = useState<GameAddonsFetchState>({ status: 'idle' });
  const [installed, setInstalled] = useState<readonly InstalledAddonRecord[]>([]);
  const [sentRequests, setSentRequests] = useState<readonly SentAddonRequestIpcRecord[]>([]);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [pendingById, setPendingById] = useState<Readonly<Record<string, AddonPendingAction>>>({});
  const [isImportingArchive, setIsImportingArchive] = useState(false);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [installProgressById, setInstallProgressById] = useState<
    Readonly<Record<string, AddonInstallProgressEvent>>
  >({});
  const [lastError, setLastError] = useState<string | null>(null);

  const catalogSeqRef = useRef(0);
  const gameSeqRef = useRef(0);
  const installedSeqRef = useRef(0);
  const requestsSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const configQueueMapRef = useRef<Map<string, Promise<unknown>>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setPendingAction = useCallback((id: string, action: AddonPendingAction | null) => {
    setPendingById((prev) => {
      if (action === null) {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: action };
    });
  }, []);

  const clearLastError = useCallback(() => {
    setLastError(null);
  }, []);

  const reportError = useCallback(
    (context: string, err: unknown, toastTemplate: string | undefined, fallbackTemplate: string) => {
      const { message, stack } = sanitizeErrorDetails(err);
      console.error(`[useAddonsManager] ${context}: ${message}${stack ? `\n${stack}` : ''}`);
      const userMessage = formatTemplate(toastTemplate, fallbackTemplate, { error: message });
      if (mountedRef.current) {
        setLastError(userMessage);
      }
      showToast?.(userMessage);
      return userMessage;
    },
    [showToast]
  );

  const refreshInstalled = useCallback(async () => {
    if (!api?.listInstalledAddons) return;
    const seq = ++installedSeqRef.current;
    try {
      const records = await api.listInstalledAddons();
      if (!mountedRef.current || seq !== installedSeqRef.current) return;
      setInstalled(records);
    } catch (err) {
      if (!mountedRef.current || seq !== installedSeqRef.current) return;
      const { message, stack } = sanitizeErrorDetails(err);
      console.error('[useAddonsManager] Failed to load installed add-ons:', {
        error: message,
        stack,
      });
    }
  }, [api]);

  const refreshForGame = useCallback(
    async (targetGameKey: string, options?: { readonly silent?: boolean }) => {
      if (!api?.listAddonsForGame) return;
      const seq = ++gameSeqRef.current;
      if (!options?.silent) {
        setGameAddonsState({ status: 'loading' });
      }
      try {
        const entries = await api.listAddonsForGame(targetGameKey);
        if (!mountedRef.current || seq !== gameSeqRef.current) return;
        setGameAddonsState({ status: 'ready', entries });
      } catch (err) {
        if (!mountedRef.current || seq !== gameSeqRef.current) return;
        const { message, stack } = sanitizeErrorDetails(err);
        console.error('[useAddonsManager] Failed to load game add-ons:', {
          error: message,
          stack,
        });
        setGameAddonsState({ status: 'error', message });
      }
    },
    [api]
  );

  const fetchCatalogAndSync = useCallback(
    async (
      targetGameKey?: string
    ): Promise<
      | { readonly status: 'ready'; readonly result: AddonCatalogIpcResult }
      | { readonly status: 'error'; readonly error: unknown }
      | { readonly status: 'stale' }
    > => {
      if (!api?.listAddonCatalog) return { status: 'stale' };
      const seq = ++catalogSeqRef.current;
      setCatalogState({ status: 'loading' });
      try {
        const result = await api.listAddonCatalog(targetGameKey);
        if (!mountedRef.current || seq !== catalogSeqRef.current) {
          return { status: 'stale' };
        }
        setLastCatalogData(result);
        setCatalogState({ status: 'ready', data: result });
        // syncRegistryAndAutoUpdate() inside listAddonCatalog may auto-update add-ons on disk
        if (!result.offline) {
          void refreshInstalled();
          if (targetGameKey) {
            void refreshForGame(targetGameKey, { silent: true });
          }
        }
        return { status: 'ready', result };
      } catch (err) {
        if (!mountedRef.current || seq !== catalogSeqRef.current) {
          return { status: 'stale' };
        }
        const { message, stack } = sanitizeErrorDetails(err);
        console.error('[useAddonsManager] Failed to load add-ons catalog:', {
          error: message,
          stack,
        });
        setCatalogState({ status: 'error', message });
        return { status: 'error', error: err };
      }
    },
    [api, refreshForGame, refreshInstalled]
  );

  const refreshCatalog = useCallback(
    async (targetGameKey?: string) => {
      await fetchCatalogAndSync(targetGameKey);
    },
    [fetchCatalogAndSync]
  );

  const checkForUpdates = useCallback(
    async (targetGameKey?: string) => {
      if (!api?.listAddonCatalog) return;
      setLastError(null);
      setIsCheckingUpdates(true);
      try {
        const outcome = await fetchCatalogAndSync(targetGameKey);
        if (!mountedRef.current || outcome.status === 'stale') return;
        if (outcome.status === 'error') {
          reportError(
            'Failed to check add-on updates',
            outcome.error,
            strings?.addons_toast_check_updates_failed,
            'Failed to check for updates: {error}'
          );
          return;
        }
        if (outcome.result.offline) {
          showToast?.(
            strings?.addons_toast_check_updates_offline ??
              'Offline mode: unable to check for updates.'
          );
          return;
        }
        const summary = outcome.result.updateSummary;
        const updatedCount = summary?.updatedAddonIds.length ?? 0;
        const availableCount = summary?.availableAddonIds.length ?? 0;

        if (updatedCount > 0 && availableCount > 0) {
          const applied = formatTemplate(
            strings?.addons_toast_updates_applied,
            'Updated {count} add-on(s).',
            { count: String(updatedCount) }
          );
          const avail = formatTemplate(
            strings?.addons_toast_updates_available,
            '{count} update(s) available.',
            { count: String(availableCount) }
          );
          showToast?.(`${applied} ${avail}`);
        } else if (updatedCount > 0) {
          showToast?.(
            formatTemplate(
              strings?.addons_toast_updates_applied,
              'Updated {count} add-on(s).',
              { count: String(updatedCount) }
            )
          );
        } else if (availableCount > 0) {
          showToast?.(
            formatTemplate(
              strings?.addons_toast_updates_available,
              '{count} update(s) available.',
              { count: String(availableCount) }
            )
          );
        } else {
          showToast?.(strings?.addons_toast_up_to_date ?? 'All add-ons are up to date.');
        }
      } finally {
        if (mountedRef.current) {
          setIsCheckingUpdates(false);
        }
      }
    },
    [api, fetchCatalogAndSync, reportError, showToast, strings]
  );

  const refreshSentRequests = useCallback(async () => {
    if (!api?.listSentAddonRequests) return;
    const seq = ++requestsSeqRef.current;
    try {
      const records = await api.listSentAddonRequests();
      if (!mountedRef.current || seq !== requestsSeqRef.current) return;
      setSentRequests(records);
    } catch (err) {
      if (!mountedRef.current || seq !== requestsSeqRef.current) return;
      const { message, stack } = sanitizeErrorDetails(err);
      console.error('[useAddonsManager] Failed to load sent requests:', {
        error: message,
        stack,
      });
    }
  }, [api]);

  useEffect(() => {
    if (!isOpen) return;

    void refreshCatalog(gameKey);
    void refreshInstalled();
    void refreshSentRequests();

    if (gameKey) {
      void refreshForGame(gameKey);
    } else {
      gameSeqRef.current += 1;
      setGameAddonsState({ status: 'idle' });
    }

    if (api?.getAppVersion) {
      let active = true;
      void api
        .getAppVersion()
        .then((ver) => {
          if (active && mountedRef.current && typeof ver === 'string') {
            setAppVersion(ver);
          }
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }
    return undefined;
  }, [isOpen, gameKey, api, refreshCatalog, refreshInstalled, refreshForGame, refreshSentRequests]);

  useEffect(() => {
    if (!isOpen || !api?.onAddonInstallProgress) return;
    const unsubscribe = api.onAddonInstallProgress((payload) => {
      if (!mountedRef.current) return;
      setInstallProgressById((prev) => {
        if (payload.status === 'completed' || payload.status === 'error') {
          if (!(payload.addonId in prev)) return prev;
          const next = { ...prev };
          delete next[payload.addonId];
          return next;
        }
        return { ...prev, [payload.addonId]: payload };
      });
    });
    return () => {
      unsubscribe?.();
    };
  }, [isOpen, api]);

  const installAddon = useCallback(
    async (addonId: string, mode: 'install' | 'update' = 'install'): Promise<InstalledAddonRecord | null> => {
      if (!api?.installAddon) return null;
      setPendingAction(addonId, mode);
      setLastError(null);
      try {
        const record = await api.installAddon(addonId);
        if (mountedRef.current) {
          setInstalled((prev) => {
            const exists = prev.some((item) => item.id === record.id);
            if (exists) {
              return prev.map((item) => (item.id === record.id ? record : item));
            }
            return [...prev, record];
          });
          setInstallProgressById((prev) => {
            if (!(addonId in prev)) return prev;
            const next = { ...prev };
            delete next[addonId];
            return next;
          });
        }
        if (gameKey) {
          void refreshForGame(gameKey);
        }
        const displayName = record.manifest?.name || record.id;
        showToast?.(
          formatTemplate(
            mode === 'update' ? strings?.addons_toast_update_success : strings?.addons_toast_install_success,
            mode === 'update' ? 'Updated {name}.' : 'Installed {name}.',
            { name: displayName }
          )
        );
        return record;
      } catch (err) {
        reportError(
          mode === 'update' ? `Failed to update add-on ${addonId}` : `Failed to install add-on ${addonId}`,
          err,
          mode === 'update' ? strings?.addons_toast_update_failed : strings?.addons_toast_install_failed,
          mode === 'update' ? 'Failed to update add-on: {error}' : 'Failed to install add-on: {error}'
        );
        return null;
      } finally {
        if (mountedRef.current) {
          setPendingAction(addonId, null);
          setInstallProgressById((prev) => {
            if (!(addonId in prev)) return prev;
            const next = { ...prev };
            delete next[addonId];
            return next;
          });
        }
      }
    },
    [api, gameKey, refreshForGame, reportError, setPendingAction, showToast, strings]
  );

  const importLocalArchive = useCallback(async (): Promise<InstalledAddonRecord | null> => {
    if (!api?.importAddonArchive) return null;
    setIsImportingArchive(true);
    setLastError(null);
    try {
      const result = await api.importAddonArchive();
      if (result.canceled) {
        return null;
      }
      const record = result.record;
      if (mountedRef.current) {
        setInstalled((prev) => {
          const exists = prev.some((item) => item.id === record.id);
          if (exists) {
            return prev.map((item) => (item.id === record.id ? record : item));
          }
          return [...prev, record];
        });
      }
      if (gameKey) {
        void refreshForGame(gameKey);
      }
      const displayName = record.manifest?.name || record.id;
      showToast?.(
        formatTemplate(strings?.addons_toast_import_success, 'Imported {name}.', {
          name: displayName,
        })
      );
      return record;
    } catch (err) {
      reportError(
        'Failed to import local add-on archive',
        err,
        strings?.addons_toast_import_failed,
        'Failed to import archive: {error}'
      );
      return null;
    } finally {
      if (mountedRef.current) {
        setIsImportingArchive(false);
      }
    }
  }, [api, gameKey, refreshForGame, reportError, showToast, strings]);

  const uninstallAddon = useCallback(
    async (addonId: string, options?: UninstallAddonIpcOptions): Promise<boolean> => {
      if (!api?.uninstallAddon) return false;
      setPendingAction(addonId, 'uninstall');
      setLastError(null);
      try {
        if (options !== undefined) {
          await api.uninstallAddon(addonId, options);
        } else {
          await api.uninstallAddon(addonId);
        }

        let removedName = addonId;
        if (mountedRef.current) {
          setInstalled((prev) => {
            const match = prev.find((item) => item.id === addonId);
            if (match?.manifest?.name) {
              removedName = match.manifest.name;
            }
            return prev.filter((item) => item.id !== addonId);
          });
          setGameAddonsState((prev) =>
            prev.status === 'ready'
              ? {
                  status: 'ready',
                  entries: prev.entries.filter((entry) => entry.record.id !== addonId),
                }
              : prev
          );
        }

        const allGames = store?.getSnapshot().allGames ?? [];
        for (const entry of allGames) {
          const hasTopLevel =
            Array.isArray(entry.addons) && entry.addons.some((item) => item.addonId === addonId);
          const matchingInstance = Array.isArray(entry.instances)
            ? entry.instances.find(
                (inst) =>
                  Array.isArray(inst.addons) && inst.addons.some((item) => item.addonId === addonId)
              )
            : undefined;
          if (!hasTopLevel && !matchingInstance) {
            continue;
          }
          const sourceAddons = hasTopLevel ? entry.addons! : matchingInstance!.addons!;
          const nextAddons = sourceAddons.filter((item) => item.addonId !== addonId);
          const targetKey =
            matchingInstance?.gameKey ||
            (entry.gameId ? `game:${entry.gameId}` : entry.gameKey || '');
          if (targetKey) {
            store?.updateGame(targetKey, { addons: nextAddons });
          }
        }

        showToast?.(
          formatTemplate(strings?.addons_toast_uninstall_success, 'Uninstalled {name}.', {
            name: removedName,
          })
        );
        return true;
      } catch (err) {
        reportError(
          `Failed to uninstall add-on ${addonId}`,
          err,
          strings?.addons_toast_uninstall_failed,
          'Failed to uninstall add-on: {error}'
        );
        return false;
      } finally {
        if (mountedRef.current) {
          setPendingAction(addonId, null);
        }
      }
    },
    [api, reportError, setPendingAction, showToast, store, strings]
  );

  const setPinned = useCallback(
    async (addonId: string, pinned: boolean): Promise<boolean> => {
      if (!api?.setAddonPinned) return false;
      setPendingAction(addonId, 'pin');
      setLastError(null);
      try {
        const updatedRecords = await api.setAddonPinned(addonId, pinned);
        if (mountedRef.current) {
          setInstalled(updatedRecords);
          setGameAddonsState((prev) => {
            if (prev.status !== 'ready') return prev;
            const byId = new Map(updatedRecords.map((r) => [r.id, r]));
            return {
              status: 'ready',
              entries: prev.entries.map((entry) => ({
                ...entry,
                record: byId.get(entry.record.id) ?? entry.record,
              })),
            };
          });
        }
        return true;
      } catch (err) {
        reportError(
          `Failed to update pin state for ${addonId}`,
          err,
          strings?.addons_toast_pin_failed,
          'Failed to update pin state: {error}'
        );
        return false;
      } finally {
        if (mountedRef.current) {
          setPendingAction(addonId, null);
        }
      }
    },
    [api, reportError, setPendingAction, strings]
  );

  const setAutoUpdate = useCallback(
    async (addonId: string, autoUpdate: boolean): Promise<boolean> => {
      if (!api?.setAddonAutoUpdate) return false;
      setPendingAction(addonId, 'autoUpdate');
      setLastError(null);
      try {
        const updatedRecords = await api.setAddonAutoUpdate(addonId, autoUpdate);
        if (mountedRef.current) {
          setInstalled(updatedRecords);
        }
        return true;
      } catch (err) {
        reportError(
          `Failed to update auto-update state for ${addonId}`,
          err,
          strings?.addons_toast_auto_update_failed,
          'Failed to update auto-update state: {error}'
        );
        return false;
      } finally {
        if (mountedRef.current) {
          setPendingAction(addonId, null);
        }
      }
    },
    [api, reportError, setPendingAction, strings]
  );

  const pickExternalExecutable = useCallback(
    async (addonId: string): Promise<boolean> => {
      if (!api?.pickAddonExternalExecutable) return false;
      setPendingAction(addonId, 'externalExe');
      setLastError(null);
      try {
        const result = await api.pickAddonExternalExecutable(addonId);
        if (!result || result.cancelled) {
          return false;
        }
        if (mountedRef.current) {
          setInstalled(result.installed);
          setGameAddonsState((prev) => {
            if (prev.status !== 'ready') return prev;
            const byId = new Map(result.installed.map((r) => [r.id, r]));
            return {
              status: 'ready',
              entries: prev.entries.map((entry) => ({
                ...entry,
                record: byId.get(entry.record.id) ?? entry.record,
              })),
            };
          });
        }
        return true;
      } catch (err) {
        reportError(
          `Failed to select external executable for ${addonId}`,
          err,
          strings?.addons_toast_external_exe_failed,
          'Failed to select executable: {error}'
        );
        return false;
      } finally {
        if (mountedRef.current) {
          setPendingAction(addonId, null);
        }
      }
    },
    [api, reportError, setPendingAction, strings]
  );

  const clearExternalExecutable = useCallback(
    async (addonId: string): Promise<boolean> => {
      if (!api?.clearAddonExternalExecutable) return false;
      setPendingAction(addonId, 'externalExe');
      setLastError(null);
      try {
        const updatedRecords = await api.clearAddonExternalExecutable(addonId);
        if (mountedRef.current) {
          setInstalled(updatedRecords);
          setGameAddonsState((prev) => {
            if (prev.status !== 'ready') return prev;
            const byId = new Map(updatedRecords.map((r) => [r.id, r]));
            return {
              status: 'ready',
              entries: prev.entries.map((entry) => ({
                ...entry,
                record: byId.get(entry.record.id) ?? entry.record,
              })),
            };
          });
        }
        return true;
      } catch (err) {
        reportError(
          `Failed to clear external executable for ${addonId}`,
          err,
          strings?.addons_toast_external_exe_clear_failed,
          'Failed to clear executable: {error}'
        );
        return false;
      } finally {
        if (mountedRef.current) {
          setPendingAction(addonId, null);
        }
      }
    },
    [api, reportError, setPendingAction, strings]
  );

  const runSerializedGameAddonMutation = useCallback(
    async <T,>(targetGameKey: string, addonId: string, task: () => Promise<T>): Promise<T> => {
      const lockKey = `${targetGameKey}::${addonId}`;
      const previous = configQueueMapRef.current.get(lockKey) ?? Promise.resolve();
      const current = previous.catch(() => undefined).then(task);
      configQueueMapRef.current.set(lockKey, current);
      try {
        return await current;
      } finally {
        if (configQueueMapRef.current.get(lockKey) === current) {
          configQueueMapRef.current.delete(lockKey);
        }
      }
    },
    []
  );

  const setGameAddonConfig = useCallback(
    async (targetGameKey: string, config: GameAddonConfig): Promise<GameAddonConfig[] | null> => {
      if (!api?.setGameAddonConfig) return null;
      return runSerializedGameAddonMutation(targetGameKey, config.addonId, async () => {
        setLastError(null);
        try {
          // Read latest snapshot inside the serialized critical section before applying updates
          const latestGames = store?.getSnapshot().allGames ?? [];
          const existingGame = latestGames.find(
            (g) =>
              g.gameKey === targetGameKey ||
              g.gameId === targetGameKey ||
              `game:${g.gameId}` === targetGameKey ||
              g.instances?.some((inst) => inst.gameKey === targetGameKey)
          );
          const existingEntry = existingGame?.addons?.find((a) => a.addonId === config.addonId);
          const mergedConfig: GameAddonConfig =
            config.settings === undefined && existingEntry?.settings !== undefined
              ? { ...config, settings: existingEntry.settings }
              : config;

          const updatedAddons = await api.setGameAddonConfig!(targetGameKey, mergedConfig);
          store?.updateGame(targetGameKey, { addons: updatedAddons });
          return updatedAddons;
        } catch (err) {
          reportError(
            `Failed to set game add-on config for ${targetGameKey}/${config.addonId}`,
            err,
            strings?.addons_toast_config_failed,
            'Failed to update add-on configuration: {error}'
          );
          return null;
        }
      });
    },
    [api, reportError, runSerializedGameAddonMutation, store, strings]
  );

  const saveGameAddonSettings = useCallback(
    async (
      targetGameKey: string,
      addonId: string,
      settings: Readonly<Record<string, string | number | boolean>>
    ): Promise<GameAddonConfig[] | null> => {
      if (!api?.setGameAddonConfig) return null;
      return runSerializedGameAddonMutation(targetGameKey, addonId, async () => {
        setLastError(null);
        try {
          const latestGames = store?.getSnapshot().allGames ?? [];
          const existingGame = latestGames.find(
            (g) =>
              g.gameKey === targetGameKey ||
              g.gameId === targetGameKey ||
              `game:${g.gameId}` === targetGameKey ||
              g.instances?.some((inst) => inst.gameKey === targetGameKey)
          );
          const existingEntry = existingGame?.addons?.find((a) => a.addonId === addonId);
          const nextConfig: GameAddonConfig = {
            addonId,
            enabled: existingEntry?.enabled ?? false,
            settings,
          };
          const updatedAddons = await api.setGameAddonConfig!(targetGameKey, nextConfig);
          store?.updateGame(targetGameKey, { addons: updatedAddons });
          return updatedAddons;
        } catch (err) {
          reportError(
            `Failed to save game add-on settings for ${targetGameKey}/${addonId}`,
            err,
            strings?.addons_toast_config_failed,
            'Failed to update add-on configuration: {error}'
          );
          return null;
        }
      });
    },
    [api, reportError, runSerializedGameAddonMutation, store, strings]
  );

  const removeGameAddonConfig = useCallback(
    async (targetGameKey: string, addonId: string): Promise<GameAddonConfig[] | null> => {
      if (!api?.removeGameAddonConfig) return null;
      return runSerializedGameAddonMutation(targetGameKey, addonId, async () => {
        setLastError(null);
        try {
          const updatedAddons = await api.removeGameAddonConfig!(targetGameKey, addonId);
          store?.updateGame(targetGameKey, { addons: updatedAddons });
          return updatedAddons;
        } catch (err) {
          reportError(
            `Failed to remove game add-on config for ${targetGameKey}/${addonId}`,
            err,
            strings?.addons_toast_config_failed,
            'Failed to update add-on configuration: {error}'
          );
          return null;
        }
      });
    },
    [api, reportError, runSerializedGameAddonMutation, store, strings]
  );

  const createSentRequest = useCallback(
    async (input: CreateSentAddonRequestIpcInput): Promise<CreateSentRequestIpcResult | null> => {
      if (!api?.createSentAddonRequest) return null;
      setLastError(null);
      try {
        const result = await api.createSentAddonRequest(input);
        if (mountedRef.current) {
          setSentRequests((prev) => [result.record, ...prev.filter((r) => r.id !== result.record.id)]);
        }
        showToast?.(
          formatTemplate(
            strings?.addons_request_submitted_toast,
            'Opened GitHub Issue draft for {name}.',
            { name: result.record.toolName }
          )
        );
        return result;
      } catch (err) {
        reportError(
          'Failed to create sent add-on request',
          err,
          strings?.addons_toast_request_failed,
          'Failed to submit add-on request: {error}'
        );
        return null;
      }
    },
    [api, reportError, showToast, strings]
  );

  const updateSentRequestIssueUrl = useCallback(
    async (id: string, issueUrl: string | null): Promise<SentAddonRequestIpcRecord | null> => {
      if (!api?.updateSentAddonRequestIssueUrl) return null;
      setLastError(null);
      try {
        const updated = await api.updateSentAddonRequestIssueUrl(id, issueUrl);
        if (mountedRef.current) {
          setSentRequests((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        }
        return updated;
      } catch (err) {
        reportError(
          `Failed to update issue URL for request ${id}`,
          err,
          strings?.addons_toast_issue_url_failed,
          'Failed to save issue URL: {error}'
        );
        return null;
      }
    },
    [api, reportError, strings]
  );

  const deleteSentRequest = useCallback(
    async (id: string): Promise<boolean> => {
      if (!api?.deleteSentAddonRequest) return false;
      setLastError(null);
      try {
        const result = await api.deleteSentAddonRequest(id);
        if (result.deleted && mountedRef.current) {
          setSentRequests((prev) => prev.filter((r) => r.id !== id));
        }
        return Boolean(result.deleted);
      } catch (err) {
        reportError(
          `Failed to delete sent request ${id}`,
          err,
          strings?.addons_toast_delete_request_failed,
          'Failed to delete request: {error}'
        );
        return false;
      }
    },
    [api, reportError, strings]
  );

  return {
    catalogState,
    lastCatalogData,
    gameAddonsState,
    installed,
    sentRequests,
    appVersion,
    pendingById,
    isImportingArchive,
    isCheckingUpdates,
    installProgressById,
    lastError,
    clearLastError,
    refreshCatalog,
    checkForUpdates,
    refreshInstalled,
    refreshForGame,
    refreshSentRequests,
    installAddon,
    importLocalArchive,
    uninstallAddon,
    setPinned,
    setAutoUpdate,
    pickExternalExecutable,
    clearExternalExecutable,
    setGameAddonConfig,
    saveGameAddonSettings,
    removeGameAddonConfig,
    createSentRequest,
    updateSentRequestIssueUrl,
    deleteSentRequest,
  };
}
