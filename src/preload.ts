import { contextBridge, ipcRenderer } from 'electron';
import type { GameAddonConfig, LibraryConfig } from './shared/types/game';
import type {
    AddonDocType,
    AddonInstallProgressEvent,
    AddonTaskEvent,
    AppUpdateStatusPayload,
    BergamotDownloadProgressEvent,
    BootStatusPayload,
    CreateSentAddonRequestIpcInput,
    ElectronAPI,
    GamePlaytimeUpdatedPayload,
    GameStoppedPayload,
    RunAddonTaskIpcInput,
    TranslationStatusPayload,
} from './shared/types/ipc';

const api: ElectronAPI = {
    bootstrapApp: (options?: Record<string, unknown>) => ipcRenderer.invoke('bootstrap-app', options),
    checkConfig: () => ipcRenderer.invoke('check-config'),
    setupLibrary: (type: 'default' | 'custom') => ipcRenderer.invoke('setup-library', type),
    updateLibraryConfig: (updates: Omit<Partial<LibraryConfig>, 'libraryPath'>) =>
        ipcRenderer.invoke('update-library-config', updates),
    setFolderAlias: (folderPath: string, alias: string) =>
        ipcRenderer.invoke('library:set-folder-alias', { folderPath, alias }),
    addLibraryPath: () => ipcRenderer.invoke('library:add-path'),
    removeLibraryPath: (path: string) => ipcRenderer.invoke('library:remove-path', path),
    changeLibraryPath: (oldPath: string) => ipcRenderer.invoke('library:change-path', oldPath),
    getGames: () => ipcRenderer.invoke('get-games'),
    getCategoryTree: () => ipcRenderer.invoke('get-category-tree'),
    createCategory: (payload: Parameters<ElectronAPI['createCategory']>[0]) => ipcRenderer.invoke('create-category', payload),
    renameCategory: (payload: Parameters<ElectronAPI['renameCategory']>[0]) => ipcRenderer.invoke('rename-category', payload),
    deleteCategory: (categoryId: string) => ipcRenderer.invoke('delete-category', categoryId),
    assignGameCategories: (payload: Parameters<ElectronAPI['assignGameCategories']>[0]) => ipcRenderer.invoke('assign-game-categories', payload),
    removeGameCategory: (payload: Parameters<ElectronAPI['removeGameCategory']>[0]) => ipcRenderer.invoke('remove-game-category', payload),
    launchYume: (data: Parameters<ElectronAPI['launchYume']>[0]) => ipcRenderer.send('launch-yume', data),
    renameGame: (data: Parameters<ElectronAPI['renameGame']>[0]) => ipcRenderer.invoke('rename-game', data),
    revealGame: (path: string) => ipcRenderer.send('reveal-game', path),
    openPath: (path: string) => ipcRenderer.send('open-path', path),
    deleteGame: (path: string) => ipcRenderer.invoke('delete-game', path),
    addManualGame: (data) => ipcRenderer.invoke('library:add-manual-game', data),
    getSaveFolder: (gameKey: string) => ipcRenderer.invoke('get-save-folder', gameKey),
    openSaveFolder: (gameKey: string) => ipcRenderer.invoke('save-folder:open', gameKey),
    selectSaveFolder: () => ipcRenderer.invoke('save-editor:select-directory'),
    exportSaveJson: (params: { gameKey: string; defaultFileName: string; content: string }) =>
        ipcRenderer.invoke('save-editor:export-json', params),
    setSaveFolderOverride: (params: { gameKey: string; folderPath: string | null }) =>
        ipcRenderer.invoke('save-editor:set-save-folder-override', params),
    toggleFavorite: (gameKey: string, targetFavorite?: boolean) =>
        ipcRenderer.invoke('toggle-favorite', gameKey, targetFavorite),
    toggleRunInBackground: (gameKey: string) => ipcRenderer.invoke('toggle-run-in-background', gameKey),
    toggleAutoTranslate: (gameKey: string) => ipcRenderer.invoke('toggle-auto-translate', gameKey),
    checkTranslationSupport: (gameKey: string) => ipcRenderer.invoke('translation:check-support', gameKey),
    startTranslationSync: (data: { gameKey: string, targetLang: string }) => ipcRenderer.invoke('translation:start-sync', data),
    cancelTranslationSync: (gameKey: string) => ipcRenderer.invoke('translation:cancel-sync', gameKey),
    moveTranslationQueue: (data: { gameKey: string, direction: 'up' | 'down' }) => ipcRenderer.invoke('translation:move-queue', data),
    openFolder: () => ipcRenderer.send('open-folder'),
    getDefaultPath: () => ipcRenderer.invoke('get-default-path'),
    getIcon: (path: string) => ipcRenderer.invoke('get-icon', path),
    getAppVersion: () => ipcRenderer.invoke('get-app-version'),
    openExternalUrl: (url: string) => ipcRenderer.invoke('open-external-url', url),
    logAppUpdateDebug: (message: string) => ipcRenderer.invoke('log-app-update-debug', message),
    checkForAppUpdate: () => ipcRenderer.invoke('update:check'),
    startAppUpdateDownload: () => ipcRenderer.invoke('start-app-update-download'),
    restartAndInstallAppUpdate: () => ipcRenderer.invoke('restart-and-install-app-update'),
    scheduleAppUpdateNextLaunch: () => ipcRenderer.invoke('schedule-app-update-next-launch'),
    beginDeferredAppUpdateInstall: () => ipcRenderer.invoke('begin-deferred-app-update-install'),
    openAppUpdateDownloadPage: () => ipcRenderer.invoke('open-app-update-download-page'),
    getLanguageState: () => ipcRenderer.invoke('get-language-state'),
    getLanguagePackManifest: () => ipcRenderer.invoke('get-language-pack-manifest'),
    installLanguagePack: (code: string) => ipcRenderer.invoke('install-language-pack', code),
    onBootStatus: (callback: (payload: BootStatusPayload) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: BootStatusPayload) => callback(payload);
        ipcRenderer.on('boot-status', handler);
        return () => {
            ipcRenderer.removeListener('boot-status', handler);
        };
    },
    onAppUpdateStatus: (callback: (payload: AppUpdateStatusPayload) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: AppUpdateStatusPayload) => callback(payload);
        ipcRenderer.on('app-update-status', handler);
        return () => {
            ipcRenderer.removeListener('app-update-status', handler);
        };
    },
    onGameStopped: (callback: (payload: GameStoppedPayload) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: GameStoppedPayload) => {
            console.log(`[PRELOAD] Received game-stopped IPC for ${payload ? payload.gameKey : 'unknown'}`);
            callback(payload);
        };
        ipcRenderer.on('game-stopped', handler);
        return () => {
            ipcRenderer.removeListener('game-stopped', handler);
        };
    },
    onGamePlaytimeUpdated: (callback: (payload: GamePlaytimeUpdatedPayload) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: GamePlaytimeUpdatedPayload) => callback(payload);
        ipcRenderer.on('game-playtime-updated', handler);
        return () => {
            ipcRenderer.removeListener('game-playtime-updated', handler);
        };
    },
    onTranslationStatus: (callback: (payload: TranslationStatusPayload) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: TranslationStatusPayload) => callback(payload);
        ipcRenderer.on('translation-status', handler);
        return () => {
            ipcRenderer.removeListener('translation-status', handler);
        };
    },
    // Save Editor
    listSaveFiles: (gameKey: string) => ipcRenderer.invoke('save-editor:list-files', gameKey),
    loadSaveData: (data: Parameters<ElectronAPI['loadSaveData']>[0]) => ipcRenderer.invoke('save-editor:load-data', data),
    cancelLoadSaveData: (params: { gameKey: string; fileName: string }) => ipcRenderer.invoke('save-editor:cancel-load', params),
    onSaveLoadProgress: (callback: (payload: { gameKey: string; fileName: string; percent: number; current: number; total: number; unit: string; pos?: number; totalBytes?: number }) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: Parameters<Parameters<ElectronAPI['onSaveLoadProgress']>[0]>[0]) => callback(payload);
        ipcRenderer.on('save-editor:load-progress', handler);
        return () => {
            ipcRenderer.removeListener('save-editor:load-progress', handler);
        };
    },
    writeSaveData: (data: Parameters<ElectronAPI['writeSaveData']>[0]) => ipcRenderer.invoke('save-editor:write-data', data),
    clearSaveEs3Password: (gameKey: string) => ipcRenderer.invoke('save-editor:clear-es3-password', gameKey),
    renameSaveFile: (data: Parameters<ElectronAPI['renameSaveFile']>[0]) => ipcRenderer.invoke('save-editor:rename-file', data),
    deleteSaveFile: (data: Parameters<ElectronAPI['deleteSaveFile']>[0]) => ipcRenderer.invoke('save-editor:delete-file', data),
    openSaveEditorWindow: async (gameKey: string): Promise<void> => {
        ipcRenderer.send('save-editor:open-window', gameKey);
    },
    translateBatch: (texts: string[], targetLang: string, options?: { timeoutMs?: number; maxBatchSize?: number; jobId?: string }) =>
        ipcRenderer.invoke('save-editor:translate-batch', { texts, targetLang, options }),
    cancelTranslateBatch: (params: { jobId: string }) =>
        ipcRenderer.invoke('save-editor:cancel-translate', params),
    onTranslateProgress: (callback: Parameters<ElectronAPI['onTranslateProgress']>[0]) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: Parameters<Parameters<ElectronAPI['onTranslateProgress']>[0]>[0]) => callback(payload);
        ipcRenderer.on('save-editor:translate-progress', handler);
        return () => {
            ipcRenderer.removeListener('save-editor:translate-progress', handler);
        };
    },
    loadTranslations: (lang: string) => ipcRenderer.invoke('save-editor:load-translations', lang),
    saveTranslations: (lang: string, translations: Record<string, string>) => ipcRenderer.invoke('save-editor:save-translations', { lang, translations }),
    getTranslationConfig: () => ipcRenderer.invoke('save-editor:get-translation-config'),
    updateTranslationConfig: (payload: Parameters<ElectronAPI['updateTranslationConfig']>[0]) =>
        ipcRenderer.invoke('save-editor:update-translation-config', payload),
    testTranslationProvider: (payload?: Parameters<ElectronAPI['testTranslationProvider']>[0]) =>
        ipcRenderer.invoke('save-editor:test-translation-provider', payload),
    getTranslationCacheStats: (lang?: string) =>
        ipcRenderer.invoke('save-editor:get-translation-cache-stats', lang),
    clearTranslationCache: (lang?: string) =>
        ipcRenderer.invoke('save-editor:clear-translation-cache', lang),
    listBergamotModels: () =>
        ipcRenderer.invoke('save-editor:bergamot-list-models'),
    downloadBergamotModel: (pairId: string) =>
        ipcRenderer.invoke('save-editor:bergamot-download-model', pairId),
    cancelBergamotDownload: (pairId: string) =>
        ipcRenderer.invoke('save-editor:bergamot-cancel-download', pairId),
    deleteBergamotModel: (pairId: string) =>
        ipcRenderer.invoke('save-editor:bergamot-delete-model', pairId),
    getBergamotRuntimeStatus: () =>
        ipcRenderer.invoke('save-editor:bergamot-runtime-status'),
    unloadBergamotWorker: () =>
        ipcRenderer.invoke('save-editor:bergamot-unload'),
    onBergamotDownloadProgress: (callback: (payload: BergamotDownloadProgressEvent) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: BergamotDownloadProgressEvent) => callback(payload);
        ipcRenderer.on('save-editor:bergamot-download-progress', handler);
        return () => {
            ipcRenderer.removeListener('save-editor:bergamot-download-progress', handler);
        };
    },
    // System Startup & Tray Settings
    isDev: () => ipcRenderer.invoke('is-dev'),
    setAutoLaunch: (enabled: boolean | 'off' | 'on' | 'minimized') => ipcRenderer.invoke('set-auto-launch', enabled),
    getAutoLaunch: () => ipcRenderer.invoke('get-auto-launch'),
    setMinimizeToTray: (enabled: boolean) => ipcRenderer.send('set-minimize-to-tray', enabled),
    // Add-ons Platform
    listAddonCatalog: (gameKey?: string) =>
        gameKey !== undefined
            ? ipcRenderer.invoke('addons:list-catalog', gameKey)
            : ipcRenderer.invoke('addons:list-catalog'),
    listInstalledAddons: () => ipcRenderer.invoke('addons:list-installed'),
    listAddonsForGame: (gameKey: string) => ipcRenderer.invoke('addons:list-for-game', gameKey),
    installAddon: (addonId: string) => ipcRenderer.invoke('addons:install', addonId),
    importAddonArchive: () => ipcRenderer.invoke('addons:import-archive'),
    uninstallAddon: (addonId: string) => ipcRenderer.invoke('addons:uninstall', addonId),
    setAddonPinned: (addonId: string, pinned: boolean) =>
        ipcRenderer.invoke('addons:set-pin', { addonId, pinned }),
    setAddonAutoUpdate: (addonId: string, autoUpdate: boolean) =>
        ipcRenderer.invoke('addons:set-auto-update', { addonId, autoUpdate }),
    setGameAddonConfig: (gameKey: string, config: GameAddonConfig) =>
        ipcRenderer.invoke('addons:set-game-config', { gameKey, config }),
    removeGameAddonConfig: (gameKey: string, addonId: string) =>
        ipcRenderer.invoke('addons:remove-game-config', { gameKey, addonId }),
    getAddonDoc: (addonId: string, docType: AddonDocType) =>
        ipcRenderer.invoke('addons:get-doc', addonId, docType),
    onAddonInstallProgress: (callback: (payload: AddonInstallProgressEvent) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: AddonInstallProgressEvent) =>
            callback(payload);
        ipcRenderer.on('addons:install-progress', handler);
        return () => {
            ipcRenderer.removeListener('addons:install-progress', handler);
        };
    },
    listSentAddonRequests: () => ipcRenderer.invoke('sent-requests:list'),
    createSentAddonRequest: (input: CreateSentAddonRequestIpcInput) =>
        ipcRenderer.invoke('sent-requests:create', input),
    updateSentAddonRequestIssueUrl: (id: string, issueUrl: string | null) =>
        ipcRenderer.invoke('sent-requests:update-issue-url', { id, issueUrl }),
    deleteSentAddonRequest: (id: string) => ipcRenderer.invoke('sent-requests:delete', id),
    getAddonCredentialsStatus: (addonId: string) =>
        ipcRenderer.invoke('addons:credentials-status', addonId),
    setAddonCredential: (addonId: string, key: string, value: string) =>
        ipcRenderer.invoke('addons:credentials-set', { addonId, key, value }),
    deleteAddonCredential: (addonId: string, key: string) =>
        ipcRenderer.invoke('addons:credentials-delete', { addonId, key }),
    runAddonTask: (params: RunAddonTaskIpcInput) =>
        ipcRenderer.invoke('addons:task-run', params),
    cancelAddonTask: (taskId: string) =>
        ipcRenderer.invoke('addons:task-cancel', { taskId }),
    listAddonTasks: () =>
        ipcRenderer.invoke('addons:task-list'),
    onAddonTaskEvent: (callback: (payload: AddonTaskEvent) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: AddonTaskEvent) =>
            callback(payload);
        ipcRenderer.on('addons:task-event', handler);
        return () => {
            ipcRenderer.removeListener('addons:task-event', handler);
        };
    },
};

contextBridge.exposeInMainWorld('electronAPI', api);
