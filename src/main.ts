import { app, ipcMain, shell, dialog, protocol, BrowserWindow, safeStorage, utilityProcess } from 'electron';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '@yumeshelf/translator';
import type { TranslationLogger } from '@yumeshelf/translator/types';

import { createAppPaths } from './main/core/app-paths';
import { createCategoryState } from './main/category-state';
import { applyVersionOverride, registerPrivilegedSchemes, logBootDiagnostics } from './main/core/runtime-bootstrap';
import { installSafeConsole } from './main/core/safe-console';
import { compareNumericVersions } from './main/core/version-utils';
import { createIconPipeline } from './main/icon-pipeline/service';
import { registerMainIpc } from './main/ipc/register';
import { createInstallHandoffService } from './main/install-handoff';
import { createLanguagePackServices } from './main/language-packs/service';
import { createAppUpdateServices } from './main/app-updates';
import { createLibraryState } from './main/library-state';
import { createPlaytimeSessionManager } from './main/playtime-session-manager';
import * as saveFolderResolver from './main/save-folder-resolver/index';
import { createStartupServices } from './main/startup';
import { startMainRuntime, attachProcessDiagnostics } from './main/window/app-lifecycle';
import { createStatusBroadcaster } from './main/window/broadcast-status';
import { createMainWindow, logStartupDiagnostics } from './main/window/main-window';
import { createSaveEditorService } from './main/save-editor';
import { FileTranslationCache } from './main/save-editor/translation-cache';
import { TranslationSecretStore } from './main/save-editor/translation-secret-store';
import { createSaveEditorTranslationOrchestrator } from './main/save-editor/translation-orchestrator';
import {
    BergamotModelManager,
    BergamotTranslationProvider,
    BergamotWorkerHost,
} from '@yumeshelf/translator/bergamot';
import { sanitizeUserPaths } from './shared/path-sanitizer';
import { TranslationService } from './main/translation/translation-service';

if (!app.isPackaged) {
    app.setName('YumeShelfDev');
    let port = '9222';
    const extraArgs = process.env.ELECTRON_EXTRA_LAUNCH_ARGS;
    if (extraArgs) {
        const match = extraArgs.match(/--remote-debugging-port=(\d+)/);
        if (match) port = match[1];
    }
    if (!app.commandLine.hasSwitch('remote-debugging-port')) {
        app.commandLine.appendSwitch('remote-debugging-port', port);
    }
}

const isSingleInstance = app.requestSingleInstanceLock();
if (!isSingleInstance) {
    app.quit();
    process.exit(0);
}

app.on('second-instance', () => {
    const mainWin = BrowserWindow.getAllWindows()[0];
    if (mainWin) {
        if (mainWin.isMinimized()) mainWin.restore();
        mainWin.show();
        mainWin.focus();
    }
});

applyVersionOverride(app);
registerPrivilegedSchemes(protocol);
installSafeConsole();

const paths = createAppPaths(app, __dirname);

const translationService = new TranslationService({
    translatorsDir: paths.translatorsDir,
    appVersion: app.getVersion(),
    broadcastStatus: createStatusBroadcaster('translation-status')
});

const languagePackServices = createLanguagePackServices({
    app,
    paths
});

const appUpdateServices = createAppUpdateServices({
    app,
    broadcastStatus: createStatusBroadcaster('app-update-status'),
    compareVersions: compareNumericVersions,
    openExternalUrl: (url: string) => shell.openExternal(url),
    startupNetworkTimeoutMs: 3500
});

const installHandoffService = createInstallHandoffService({
    app,
    markerFile: paths.installerFirstLaunchMarkerFile,
    fallbackMarkerFiles: paths.installerFirstLaunchFallbackMarkerFiles,
    logFile: paths.installerFirstLaunchLogFile
});

const categoryState = createCategoryState({
    fs,
    stateFile: paths.categoryStateFile
});

const libraryState = createLibraryState({
    categoryState,
    defaultGamesDir: paths.defaultGamesDir,
    dialog,
    fs,
    fsSync,
    dbFilePath: paths.dbFile
});

const playtimeSessionManager = createPlaytimeSessionManager({
    app,
    BrowserWindow,
    libraryState
});

const startupServices = createStartupServices({
    app,
    checkForAppUpdate: () => appUpdateServices.checkForAppUpdate(),
    consumePostUpdateMarker: () => appUpdateServices.consumePostUpdateMarker(),
    prepareDeferredInstallOnLaunch: () => appUpdateServices.prepareDeferredInstallOnLaunch(),
    preparePlaytimeSessions: () => playtimeSessionManager.initialize(),
    overlayPlaytimeSessions: (games: any) => playtimeSessionManager.overlayGames(games),
    logAppUpdateDebug: (message: string) => appUpdateServices.logDebug(message),
    applyLanguagePackUpdates: languagePackServices.applyLanguagePackUpdates,
    buildLanguageState: languagePackServices.buildLanguageState,
    fetchLanguageManifest: languagePackServices.fetchLanguageManifest,
    getLanguagePackUpdateCandidates: languagePackServices.getLanguagePackUpdateCandidates,
    isNetworkLikeError: languagePackServices.isNetworkLikeError,
    loadGamesForConfig: (config: any) => libraryState.loadGamesForConfig(config),
    resolveLibraryConfig: () => libraryState.resolveLibraryConfig(),
    getCategoryTree: () => categoryState.getCategoryTree(),
    startupNetworkTimeoutMs: 3500
});

const saveEditorTranslationCache = new FileTranslationCache({
    translationsDir: app.getPath('userData')
});

const saveEditorSecretStore = new TranslationSecretStore({
    safeStorage,
    secretsFilePath: path.join(app.getPath('userData'), 'save_editor_translation_secrets.enc')
});

const formatLogPayload = (value: unknown): string => {
    try {
        return redactSecrets(sanitizeUserPaths(JSON.stringify(value)), []);
    } catch {
        return redactSecrets(sanitizeUserPaths(String(value)), []);
    }
};

const translationLogger: TranslationLogger = {
    warn: (message, context) => {
        const safeMsg = `[save-editor][translator] ${redactSecrets(sanitizeUserPaths(message), [])}`;
        if (context !== undefined) {
            console.warn(safeMsg, formatLogPayload(context));
        } else {
            console.warn(safeMsg);
        }
    },
    error: (message, context) => {
        const safeMsg = `[save-editor][translator] ${redactSecrets(sanitizeUserPaths(message), [])}`;
        if (context !== undefined) {
            console.error(safeMsg, formatLogPayload(context));
        } else {
            console.error(safeMsg);
        }
    }
};

const saveEditorService = createSaveEditorService({
    libraryState,
    saveFolderResolver,
    translationCache: saveEditorTranslationCache
});

const bergamotModelManager = new BergamotModelManager({
    userDataDir: app.getPath('userData')
});

const bergamotWorkerHost = new BergamotWorkerHost({
    workerScriptPath: path.join(__dirname, 'main', 'save-editor', 'bergamot', 'bergamot-worker.js'),
    spawnProcess: (modulePath) => utilityProcess.fork(modulePath),
    sanitizeMessage: sanitizeUserPaths,
    logger: translationLogger
});

const bergamotTranslationProvider = new BergamotTranslationProvider({
    modelManager: bergamotModelManager,
    workerHost: bergamotWorkerHost
});

const saveEditorTranslationOrchestrator = createSaveEditorTranslationOrchestrator({
    libraryState,
    secretStore: saveEditorSecretStore,
    translationCache: saveEditorTranslationCache,
    bergamotProvider: bergamotTranslationProvider,
    bergamotWorkerHost,
    logger: translationLogger
});

const iconPipeline = createIconPipeline({
    app,
    protocol,
    ipcMain,
    sourceRootDir: __dirname
});

logBootDiagnostics(app);
attachProcessDiagnostics(app);

app.whenReady().then(async () => {
    try {
        await fs.mkdir(path.dirname(paths.dbFile), { recursive: true });
        await fs.mkdir(paths.userLocalesDir, { recursive: true });
        await fs.mkdir(paths.translatorsDir, { recursive: true });
        await fs.mkdir(paths.languagePackCacheDir, { recursive: true });
    } catch {}
    await bergamotModelManager.sweepStaleTempFiles().catch((err) => {
        console.warn(
            '[bergamot] Failed to sweep stale temp files:',
            sanitizeUserPaths(err instanceof Error ? err.message : String(err))
        );
    });
    await installHandoffService.consumeManualInstallHandoff();
    await startMainRuntime({
        app,
        appUpdateServices,
        iconPipeline,
        ipcMain,
        shell,
        languagePackServices,
        libraryState,
        playtimeSessionManager,
        saveFolderResolver,
        startupServices,
        categoryState,
        saveEditorService,
        saveEditorTranslationOrchestrator,
        bergamotModelManager,
        bergamotWorkerHost,
        translationService,
        logStartupDiagnostics,
        paths,
        registerMainIpc,
        createMainWindow
    });
});

app.on('window-all-closed', async () => {
    if (translationService) {
        await translationService.stopProxy();
    }
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

let quitFlushState: 'idle' | 'flushing' | 'done' = 'idle';

app.on('before-quit', async (event) => {
    if (quitFlushState === 'done') {
        return;
    }
    if (quitFlushState === 'flushing') {
        event.preventDefault();
        return;
    }

    quitFlushState = 'flushing';
    event.preventDefault();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            Promise.allSettled([
                iconPipeline.flushCache(),
                saveEditorTranslationOrchestrator.flushCache(),
                bergamotWorkerHost.dispose()
            ]),
            new Promise<void>((resolve) => {
                timeoutHandle = setTimeout(resolve, 3000);
                timeoutHandle.unref();
            })
        ]);
    } finally {
        if (timeoutHandle !== undefined) {
            clearTimeout(timeoutHandle);
        }
        quitFlushState = 'done';
        app.quit();
    }
});
