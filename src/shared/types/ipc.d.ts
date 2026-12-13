import type { EngineCompatibilityResult } from '@yumeshelf/engine';
import type { NormalizedSaveDto, SaveCodecOptions, SaveSchemaOptions, SaveUpdatesPayload } from '@yumeshelf/engine/types';
import type {
    AddonManifest,
    AddonTaskEvent,
    AddonTaskListSnapshot,
    AddonTaskRecord,
    GameAddonConfig,
    InstalledAddonRecord,
} from '@yumeshelf/addons';
import type { SaveEditorTranslationConfig, TranslationErrorCode } from '@yumeshelf/translator/types';
import type { BergamotModelListItem, BergamotModelState } from '@yumeshelf/translator/bergamot';
import type { GameEntry, LibraryConfig } from './game.js';

export interface SaveFolderInfo {
    path: string | null;
    engine: string | null;
    confidence: 'high' | 'medium' | 'low' | 'none';
    source?: 'override' | 'deterministic' | 'heuristic' | 'appdata' | 'none';
    overrideMissing?: boolean;
}

export interface LanguagePackMeta {
    code: string;
    bcp47: string | null;
    englishName: string;
    nativeName: string;
    packVersion: string;
    minAppVersion?: string | null;
    reviewedForAppVersion?: string | null;
    aliases?: string[];
    keywords?: string[];
    source: 'built-in' | 'downloaded' | 'remote';
}

export interface LanguageState {
    repoUrl: string;
    manifestUrl: string;
    appVersion: string;
    builtIn: LanguagePackMeta[];
    installed: LanguagePackMeta[];
    locales: Record<string, unknown>;
}

export interface ManifestPack {
    code: string;
    bcp47: string | null;
    englishName: string;
    nativeName: string;
    packVersion: string;
    minAppVersion?: string | null;
    reviewedForAppVersion?: string | null;
    aliases?: string[];
    keywords?: string[];
    downloadUrl?: string;
    sha256?: string;
}

export interface LanguagePackManifestResponse {
    ok: boolean;
    offline?: boolean;
    source?: string;
    error?: string;
    repoUrl?: string;
    packs: ManifestPack[];
}

export interface InstallLanguagePackResult {
    ok: boolean;
    installedCode?: string;
    error?: string;
    reason?: string;
    state?: LanguageState | null;
    offline?: boolean;
}

export type UpdateLibraryConfigRequest = Omit<Partial<LibraryConfig>, 'libraryPath'>;
export type UpdateLibraryConfigResponse = LibraryConfig;

export interface IpcCategoryNode {
    id: string;
    name: string;
    parentId?: string | null;
    children?: IpcCategoryNode[];
}

export interface IpcIconPayload {
    dataUrl?: string | null;
    iconFit?: 'cover' | 'contain';
    width?: number;
    height?: number;
    debug?: unknown;
}

export interface IpcBootstrapResult {
    config?: LibraryConfig | null;
    libraryConfig?: LibraryConfig | null;
    games?: readonly GameEntry[];
    categoryTree?: readonly IpcCategoryNode[];
    appVersion?: string;
    languageState?: LanguageState | null;
    bootChecks?: Record<string, unknown>;
    postUpdateNotice?: {
        readonly version?: string;
        readonly fromVersion?: string;
        readonly installed?: boolean;
    } | null;
    deferredAppUpdateInstall?: {
        readonly pending: boolean;
        readonly update?: unknown;
        readonly statusText?: string;
    } | null;
}

export interface IpcOkResult {
    ok: boolean;
    error?: string;
    reason?: string;
}

export interface IpcCategoryMutationResult extends IpcOkResult {
    tree?: IpcCategoryNode[];
    categoryTree?: IpcCategoryNode[];
}

export interface IpcLibraryPathMutationResult {
    ok?: boolean;
    canceled?: boolean;
    config?: LibraryConfig;
    games?: GameEntry[];
    error?: string;
    reason?: string;
}

export interface IpcTranslationSupportResult {
    supported: boolean;
    reason?: string;
    engine?: string;
}

export interface IpcTranslationSyncResult {
    ok: boolean;
    error?: string;
    reason?: string;
}

export interface SetAutoLaunchResult {
    success: boolean;
    devMode?: boolean;
    state?: 'off' | 'on' | 'minimized';
    error?: string;
}

export interface IpcAppUpdateResult {
    ok?: boolean;
    error?: string;
    reason?: string;
    [key: string]: unknown;
}

export interface IpcAppUpdateCheckResult {
    attempted?: boolean;
    available?: boolean;
    canSelfUpdate?: boolean;
    downloadable?: boolean;
    downloadReady?: boolean;
    error?: string | null;
    fallbackReason?: string | null;
    offline?: boolean;
    releaseName?: string;
    releaseNotes?: string;
    releaseUrl?: string;
    source?: string;
    timedOut?: boolean;
    version?: string | null;
    [key: string]: unknown;
}

export interface BootStatusPayload {
    status?: string;
    step?: string;
    progress?: number;
    message?: string;
    [key: string]: unknown;
}

export interface AppUpdateStatusPayload {
    status?: string;
    version?: string;
    percent?: number;
    message?: string;
    [key: string]: unknown;
}

export interface GameStoppedPayload {
    gameKey?: string;
    exitCode?: number | null;
    elapsedMs?: number;
}

export interface GamePlaytimeUpdatedPayload {
    gameKey?: string;
    accruedMs?: number;
    playtime?: number;
}

export interface TranslationStatusPayload {
    gameKey?: string;
    status?: string;
    progress?: number;
    message?: string;
    [key: string]: unknown;
}

export interface ElectronAPI {
    // App Bootstrap & Configuration
    bootstrapApp: (options?: Record<string, unknown>) => Promise<IpcBootstrapResult>;
    checkConfig: () => Promise<LibraryConfig | null>;
    setupLibrary: (type: 'default' | 'custom') => Promise<LibraryConfig | boolean | null>;
    updateLibraryConfig: (updates: UpdateLibraryConfigRequest) => Promise<UpdateLibraryConfigResponse>;
    setFolderAlias: (folderPath: string, alias: string) => Promise<{ ok: boolean; config?: LibraryConfig; error?: string }>;
    addLibraryPath: () => Promise<LibraryConfig | null>;
    removeLibraryPath: (path: string) => Promise<LibraryConfig | null>;
    changeLibraryPath: (oldPath: string) => Promise<LibraryConfig | null>;
    
    // Library & Games
    getGames: () => Promise<GameEntry[]>;
    getCategoryTree: () => Promise<IpcCategoryNode[]>;
    createCategory: (payload: { name: string; parentId?: string | null }) => Promise<IpcCategoryMutationResult>;
    renameCategory: (payload: { categoryId: string; name: string }) => Promise<IpcCategoryMutationResult>;
    deleteCategory: (categoryId: string) => Promise<IpcCategoryMutationResult>;
    assignGameCategories: (payload: { gameId: string; categoryIds: string[] }) => Promise<IpcCategoryMutationResult>;
    removeGameCategory: (payload: { gameId: string; categoryId: string }) => Promise<IpcCategoryMutationResult>;
    
    // Game Actions
    launchYume: (data: { gameKey: string; exePath?: string; runInBackground?: boolean }) => void;
    renameGame: (data: { gameKey: string; newName: string }) => Promise<IpcOkResult>;
    revealGame: (path: string) => void;
    openPath: (path: string) => void;
    deleteGame: (path: string) => Promise<void | { ok: boolean; error?: string; reason?: string }>;
    addManualGame(data?: { folderPath?: string } | string): Promise<{ ok: boolean; game?: GameEntry; canceled?: boolean; error?: string }>;
    
    // Settings & Utils
    getSaveFolder: (gameKey: string) => Promise<SaveFolderInfo>;
    openSaveFolder: (gameKey: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
    selectSaveFolder: () => Promise<{ canceled: boolean; folderPath: string | null }>;
    exportSaveJson?: (params: {
        gameKey: string;
        defaultFileName: string;
        content: string;
    }) => Promise<{ ok: boolean; canceled: boolean; filePath?: string; error?: string }>;
    setSaveFolderOverride: (params: { gameKey: string; folderPath: string | null }) =>
        Promise<{ ok: boolean; saveFolderOverride?: string | null; error?: string }>;
    toggleFavorite: (gameKey: string, targetFavorite?: boolean) => Promise<boolean>;
    toggleRunInBackground: (gameKey: string) => Promise<boolean>;
    toggleAutoTranslate: (gameKey: string) => Promise<boolean>;
    checkTranslationSupport: (gameKey: string) => Promise<IpcTranslationSupportResult>;
    startTranslationSync: (data: { gameKey: string; targetLang: string }) => Promise<IpcTranslationSyncResult | void>;
    cancelTranslationSync: (gameKey: string) => Promise<IpcTranslationSyncResult | void>;
    moveTranslationQueue: (data: { gameKey: string; direction: 'up' | 'down' }) => Promise<IpcTranslationSyncResult | void>;
    openFolder: () => void;
    getDefaultPath: () => Promise<string>;
    getIcon: (path: string) => Promise<IpcIconPayload | string | null>;
    getAppVersion: () => Promise<string>;
    openExternalUrl: (url: string) => Promise<{ ok: boolean; reason?: string } | void>;
    
    // App Updates
    logAppUpdateDebug: (message: string) => Promise<IpcOkResult | void>;
    checkForAppUpdate: () => Promise<IpcAppUpdateCheckResult | void>;
    startAppUpdateDownload: () => Promise<IpcAppUpdateResult | void>;
    restartAndInstallAppUpdate: () => Promise<IpcAppUpdateResult | void>;
    scheduleAppUpdateNextLaunch: () => Promise<IpcAppUpdateResult | void>;
    beginDeferredAppUpdateInstall: () => Promise<IpcAppUpdateResult | void>;
    openAppUpdateDownloadPage: () => Promise<IpcAppUpdateResult | void>;
    
    // Internationalization (i18n)
    getLanguageState: () => Promise<LanguageState>;
    getLanguagePackManifest: () => Promise<LanguagePackManifestResponse>;
    installLanguagePack: (code: string) => Promise<InstallLanguagePackResult>;
    
    // Save Editor
    listSaveFiles: (gameKey: string) => Promise<string[]>;
    loadSaveData: (data: { gameKey: string; fileName: string; earlyExit?: boolean; stalenessTimeoutMs?: number; options?: SaveSchemaOptions & { password?: string } }) => Promise<NormalizedSaveDto>;
    cancelLoadSaveData: (params: { gameKey: string; fileName: string }) => Promise<{ cancelled: boolean }>;
    onSaveLoadProgress: (callback: (payload: { gameKey: string, fileName: string, percent: number, current: number, total: number, unit: string, pos?: number, totalBytes?: number }) => void) => () => void;
    writeSaveData: (data: { gameKey: string; fileName: string; updates: SaveUpdatesPayload; options?: SaveCodecOptions & { isUpdates?: boolean; createBackup?: boolean; preserveBackup?: boolean; maxBackups?: number; maxBufferSizeBytes?: number; allowLargeSaves?: boolean } }) => Promise<{ ok: boolean; error?: string; code?: string }>;
    clearSaveEs3Password: (gameKey: string) => Promise<{ ok: boolean; error?: string }>;
    renameSaveFile: (data: { gameKey: string, oldFileName: string, newFileName: string, overwrite?: boolean }) => Promise<{ ok: boolean, error?: string, message?: string, renamed?: boolean, fileName?: string }>;
    deleteSaveFile: (data: { gameKey: string, fileName: string }) => Promise<{ ok: boolean }>;
    openSaveEditorWindow: (gameKey: string) => Promise<void>;
    translateBatch: (texts: string[], targetLang: string, options?: { timeoutMs?: number; maxBatchSize?: number; jobId?: string }) => Promise<Record<string, string>>;
    cancelTranslateBatch: (params: { jobId: string }) => Promise<{ cancelled: boolean }>;
    onTranslateProgress: (callback: (payload: SaveEditorTranslateProgressPayload) => void) => () => void;
    loadTranslations: (lang: string) => Promise<Record<string, string>>;
    saveTranslations: (lang: string, translations: Record<string, string>) => Promise<{ ok: boolean; error?: string }>;
    getTranslationConfig: () => Promise<SaveEditorTranslationConfigStatus>;
    updateTranslationConfig: (payload: UpdateSaveEditorTranslationConfigPayload) => Promise<SaveEditorTranslationConfigStatus>;
    testTranslationProvider: (payload?: TestSaveEditorTranslationPayload) => Promise<TestSaveEditorTranslationResult>;
    getTranslationCacheStats: (lang?: string) => Promise<TranslationCacheStats>;
    clearTranslationCache: (lang?: string) => Promise<{ ok: boolean; clearedEntries?: number; error?: string }>;
    listBergamotModels: () => Promise<BergamotModelListItem[]>;
    downloadBergamotModel: (pairId: string) => Promise<{ ok: boolean; sizeBytes?: number; cancelled?: boolean }>;
    cancelBergamotDownload: (pairId: string) => Promise<{ cancelled: boolean }>;
    deleteBergamotModel: (pairId: string) => Promise<{ models: BergamotModelListItem[]; runtimeStatus: BergamotRuntimeStatus }>;
    getBergamotRuntimeStatus: () => Promise<BergamotRuntimeStatus>;
    unloadBergamotWorker: () => Promise<BergamotRuntimeStatus>;
    onBergamotDownloadProgress: (callback: (payload: BergamotDownloadProgressEvent) => void) => () => void;
    
    // System Startup & Tray Settings
    isDev: () => Promise<boolean>;
    setAutoLaunch: (enabled: boolean | 'off' | 'on' | 'minimized') => Promise<SetAutoLaunchResult | boolean>;
    getAutoLaunch: () => Promise<'off' | 'on' | 'minimized' | boolean>;
    setMinimizeToTray: (enabled: boolean) => void;

    // Add-ons Platform
    listAddonCatalog: (gameKey?: string) => Promise<AddonCatalogIpcResult>;
    listInstalledAddons: () => Promise<InstalledAddonRecord[]>;
    listAddonsForGame: (gameKey: string) => Promise<GameAddonCompatibilityIpcEntry[]>;
    installAddon: (addonId: string) => Promise<InstalledAddonRecord>;
    importAddonArchive: () => Promise<AddonImportArchiveIpcResult>;
    uninstallAddon: (addonId: string) => Promise<{ ok: true }>;
    setAddonPinned: (addonId: string, pinned: boolean) => Promise<InstalledAddonRecord[]>;
    setAddonAutoUpdate: (addonId: string, autoUpdate: boolean) => Promise<InstalledAddonRecord[]>;
    setGameAddonConfig: (gameKey: string, config: GameAddonConfig) => Promise<GameAddonConfig[]>;
    removeGameAddonConfig: (gameKey: string, addonId: string) => Promise<GameAddonConfig[]>;
    getAddonDoc: (addonId: string, docType: AddonDocType) => Promise<string | null>;
    onAddonInstallProgress: (callback: (payload: AddonInstallProgressEvent) => void) => () => void;
    listSentAddonRequests: () => Promise<SentAddonRequestIpcRecord[]>;
    createSentAddonRequest: (input: CreateSentAddonRequestIpcInput) => Promise<CreateSentRequestIpcResult>;
    updateSentAddonRequestIssueUrl: (id: string, issueUrl: string | null) => Promise<SentAddonRequestIpcRecord>;
    deleteSentAddonRequest: (id: string) => Promise<{ deleted: boolean }>;
    getAddonCredentialsStatus: (addonId: string) => Promise<AddonCredentialsStatusIpcResult>;
    setAddonCredential: (addonId: string, key: string, value: string) => Promise<void>;
    deleteAddonCredential: (addonId: string, key: string) => Promise<void>;
    runAddonTask: (params: RunAddonTaskIpcInput) => Promise<AddonTaskRecord>;
    cancelAddonTask: (taskId: string) => Promise<boolean>;
    listAddonTasks: () => Promise<AddonTaskListSnapshot>;
    onAddonTaskEvent: (callback: (payload: AddonTaskEvent) => void) => () => void;
    
    // Event Listeners (Callbacks)
    onBootStatus: (callback: (payload: BootStatusPayload) => void) => () => void;
    onAppUpdateStatus: (callback: (payload: AppUpdateStatusPayload) => void) => () => void;
    onGameStopped: (callback: (payload: GameStoppedPayload) => void) => () => void;
    onGamePlaytimeUpdated: (callback: (payload: GamePlaytimeUpdatedPayload) => void) => () => void;
    onTranslationStatus: (callback: (payload: TranslationStatusPayload) => void) => () => void;
}

export interface SaveEditorTranslateProgressPayload {
    jobId: string;
    completed: number;
    total: number;
    status: 'translating' | 'rate-limited' | 'complete';
    partialTranslations?: Record<string, string>;
    retryAfterMs?: number;
}

export interface SaveEditorTranslationConfigStatus {
    config: SaveEditorTranslationConfig;
    persistenceMode: 'os-keychain' | 'session-memory';
    configured: Record<'azure' | 'deepl' | 'openai', boolean>;
}

export interface UpdateSaveEditorTranslationConfigPayload {
    provider?: SaveEditorTranslationConfig['provider'];
    azure?: SaveEditorTranslationConfig['azure'];
    deepl?: SaveEditorTranslationConfig['deepl'];
    openai?: SaveEditorTranslationConfig['openai'];
    bergamot?: SaveEditorTranslationConfig['bergamot'];
    apiKey?: string;
    clearApiKey?: boolean;
}

export type TestSaveEditorTranslationPayload = UpdateSaveEditorTranslationConfigPayload;

export type TestSaveEditorTranslationResult =
    | { ok: true; latencyMs: number }
    | { ok: false; errorCode: TranslationErrorCode; message: string };

export interface TranslationCacheStats {
    totalEntries: number;
    totalBytes: number;
    languages: Record<string, { entries: number; bytes: number }>;
}

export type { BergamotModelListItem, BergamotModelState };

export type BergamotDownloadProgressEvent =
    | { readonly pairId: string; readonly status: 'downloading' | 'verifying'; readonly downloadedBytes: number; readonly totalBytes: number; readonly percent: number }
    | { readonly pairId: string; readonly status: 'completed'; readonly sizeBytes: number }
    | { readonly pairId: string; readonly status: 'cancelled' }
    | { readonly pairId: string; readonly status: 'error'; readonly message: string };

export interface BergamotRuntimeStatus {
    readonly loaded: boolean;
    readonly loadedPairs: readonly string[];
    readonly idleTimeoutMs: number;
}

export type AddonDocType = 'readme' | 'changelog';

export interface AddonCredentialsStatusIpcResult {
    readonly persistenceMode: 'os-keychain' | 'session-memory';
    readonly configured: Record<string, boolean>;
}

export interface RunAddonTaskIpcInput {
    readonly gameKey: string;
    readonly addonId: string;
    readonly actionId: string;
    readonly inputs?: Readonly<Record<string, string | number | boolean>>;
}

export type { AddonTaskEvent, AddonTaskListSnapshot, AddonTaskRecord };

export interface AddonCatalogIpcResult {
    readonly addons: readonly AddonManifest[];
    readonly lastSyncedAt: string;
    readonly offline: boolean;
    readonly compatibility?: Readonly<Record<string, EngineCompatibilityResult>>;
}

export interface GameAddonCompatibilityIpcEntry {
    readonly record: InstalledAddonRecord;
    readonly compatibility: EngineCompatibilityResult;
}

export type AddonImportArchiveIpcResult =
    | { readonly canceled: true }
    | { readonly canceled: false; readonly record: InstalledAddonRecord };

export type AddonInstallProgressEvent =
    | {
          readonly addonId: string;
          readonly version: string;
          readonly status: 'downloading';
          readonly downloadedBytes: number;
          readonly totalBytes: number | null;
          readonly percent: number | null;
      }
    | {
          readonly addonId: string;
          readonly version: string;
          readonly status: 'installing' | 'completed';
      }
    | {
          readonly addonId: string;
          readonly version: string;
          readonly status: 'error';
          readonly message: string;
      };

export type SentAddonRequestToggleAnswer = 'yes' | 'no' | 'unknown' | boolean | null | undefined;

export interface CreateSentAddonRequestIpcInput {
    readonly toolName: string;
    readonly toolUrl: string;
    readonly targetEngines?: string;
    readonly description?: string;
    readonly questions?: Readonly<Record<string, SentAddonRequestToggleAnswer>>;
}

export interface SentAddonRequestIpcRecord {
    readonly id: string;
    readonly toolName: string;
    readonly toolUrl: string;
    readonly createdAt: string;
    readonly searchIssueUrl: string;
    readonly issueUrl?: string;
}

export interface CreateSentRequestIpcResult {
    readonly record: SentAddonRequestIpcRecord;
    readonly draftIssueUrl: string;
    readonly openedExternal: boolean;
}

declare global {
    interface Window {
        electronAPI: ElectronAPI;
    }
}
