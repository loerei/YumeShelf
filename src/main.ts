import { app, ipcMain, shell, dialog, protocol, BrowserWindow, safeStorage, utilityProcess } from 'electron';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '@yumeshelf/translator';
import type { TranslationLogger } from '@yumeshelf/translator/types';

import { createAppPaths } from './main/core/app-paths';
import { runStartupProfileMigrationGate } from './main/core/profile-migration';
import { createCategoryState } from './main/category-state';
import { applyVersionOverride, registerPrivilegedSchemes, logBootDiagnostics } from './main/core/runtime-bootstrap';
import { installSafeConsole } from './main/core/safe-console';
import { compareNumericVersions } from './shared/version-utils';
import { createIconPipeline } from './main/icon-pipeline/service';
import { registerMainIpc } from './main/ipc/register';
import { createInstallHandoffService } from './main/install-handoff';
import { createLanguagePackServices } from './main/language-packs/service';
import { createAppUpdateServices } from './main/app-updates';
import { createLibraryState } from './main/library-state';
import { createPlaytimeSessionManager } from './main/playtime-session-manager';
import * as saveFolderResolver from './main/save-folder-resolver/index';
import { createStartupServices } from './main/startup';
import { startMainRuntime, attachProcessDiagnostics, createBeforeQuitFlushHandler } from './main/window/app-lifecycle';
import { AddonCredentialVault } from './main/addons/addon-credential-vault';
import { AddonHostService } from './main/addons/addon-host-service';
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
import { extractSanitizedCauseChain, sanitizeUserPaths } from './shared/path-sanitizer';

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
    libraryState,
    sessionsDir: paths.playtimeSessionsDir,
    helperLogPath: paths.playtimeHelperLogFile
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
    loadGamesForConfig: (config: any) => libraryState.loadGamesForConfig(config),
    resolveLibraryConfig: () => libraryState.resolveLibraryConfig(),
    getCategoryTree: () => categoryState.getCategoryTree(),
    startupNetworkTimeoutMs: 3500
});

const saveEditorTranslationCache = new FileTranslationCache({
    translationsDir: paths.translationsDir
});

const saveEditorSecretStore = new TranslationSecretStore({
    safeStorage,
    secretsFilePath: paths.translationSecretsFile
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
    userDataDir: paths.userDataDir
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

const addonCredentialVault = new AddonCredentialVault({
    safeStorage,
    credentialsFilePath: paths.addonCredentialsFile
});
const addonHostService = new AddonHostService({
    addonsDir: paths.addonsDir,
    addonDataDir: paths.addonDataDir,
    appVersion: app.getVersion(),
    libraryState,
    playtimeSessionManager,
    credentialVault: addonCredentialVault,
    nodeExecutablePath: process.execPath
});

logBootDiagnostics(app);
attachProcessDiagnostics(app);

app.whenReady()
    .then(async () => {
        if (!(await runStartupProfileMigrationGate({ app, dialog, paths }))) {
            return;
        }
        for (const dir of [
            path.dirname(paths.dbFile),
            paths.userLocalesDir,
            paths.languagePackCacheDir,
            paths.addonsDir
        ]) {
            try {
                await fs.mkdir(dir, { recursive: true });
            } catch (err: unknown) {
                console.warn('[MAIN][BOOTSTRAP] Failed to ensure startup directory:', {
                    dir: sanitizeUserPaths(dir),
                    errorChain: extractSanitizedCauseChain(err)
                });
            }
        }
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
            addonHostService,
            logStartupDiagnostics,
            paths,
            registerMainIpc,
            createMainWindow
        });
    })
    .catch((err: unknown) => {
        console.error('[MAIN][BOOTSTRAP] Fatal startup error:', {
            errorChain: extractSanitizedCauseChain(err)
        });
        if (BrowserWindow.getAllWindows().length === 0) {
            app.quit();
        }
    });

app.on('window-all-closed', async () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

const beforeQuitFlush = createBeforeQuitFlushHandler({
    app,
    iconPipeline,
    saveEditorTranslationOrchestrator,
    bergamotWorkerHost,
    addonHostService
});

app.on('before-quit', beforeQuitFlush.handler);
