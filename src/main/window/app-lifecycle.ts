import type { BergamotModelManager, BergamotWorkerHost } from '@yumeshelf/translator/bergamot';
import type { AddonHostService } from '../addons/addon-host-service';
import type { SaveEditorTranslationOrchestrator } from '../save-editor/translation-orchestrator';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';

export function attachProcessDiagnostics(app: any): void {
    app.on('ready', () => {
        console.log(`[MAIN][LIFECYCLE] ready fired pid=${process.pid}`);
    });

    app.on('child-process-gone', (_event: any, details: any) => {
        console.error(`[MAIN][PROCESS] child-process-gone ${JSON.stringify(details)}`);
    });

    app.on('render-process-gone', (_event: any, _webContents: any, details: any) => {
        console.error(`[MAIN][PROCESS] render-process-gone ${JSON.stringify(details)}`);
    });
}

export interface MainRuntimeConfig {
    app: any;
    appUpdateServices: any;
    categoryState: any;
    iconPipeline: any;
    ipcMain: any;
    languagePackServices: any;
    libraryState: any;
    logStartupDiagnostics: (app: any) => void;
    paths: any;
    playtimeSessionManager: any;
    registerMainIpc: any;
    saveFolderResolver: any;
    saveEditorService: any;
    saveEditorTranslationOrchestrator?: SaveEditorTranslationOrchestrator;
    bergamotModelManager?: BergamotModelManager;
    bergamotWorkerHost?: BergamotWorkerHost;
    addonHostService?: AddonHostService;
    translationService: any;
    shell: any;
    startupServices: any;
    createMainWindow: any;
}

export async function startMainRuntime({
    app,
    appUpdateServices,
    categoryState,
    iconPipeline,
    ipcMain,
    languagePackServices,
    libraryState,
    logStartupDiagnostics,
    paths,
    playtimeSessionManager,
    registerMainIpc,
    saveFolderResolver,
    saveEditorService,
    saveEditorTranslationOrchestrator,
    bergamotModelManager,
    bergamotWorkerHost,
    addonHostService,
    translationService,
    shell,
    startupServices,
    createMainWindow
}: MainRuntimeConfig): Promise<void> {
    iconPipeline.registerProtocolHandler();
    logStartupDiagnostics(app);

    if (addonHostService) {
        await addonHostService.recoverOnStartup().catch((err: unknown) => {
            console.warn(
                '[addons] Failed to recover crashed sessions on startup:',
                sanitizeUserPaths(err instanceof Error ? err.message : String(err))
            );
        });
    }

    registerMainIpc({
        app,
        ipcMain,
        shell,
        appUpdateServices,
        categoryState,
        languagePackServices,
        libraryState,
        playtimeSessionManager,
        saveFolderResolver,
        saveEditorService,
        saveEditorTranslationOrchestrator,
        bergamotModelManager,
        bergamotWorkerHost,
        addonHostService,
        translationService,
        startupServices,
        defaultGamesDir: paths.defaultGamesDir,
        paths
    });
    iconPipeline.registerIpcHandler();

    const launchedAfterUpdate = process.argv.includes('--after-update');
    createMainWindow({
        app,
        paths,
        launchedAfterUpdate
    });

    if (addonHostService && typeof addonHostService.processPendingMigratedAddons === 'function') {
        void addonHostService.processPendingMigratedAddons().catch((err: unknown) => {
            console.warn(
                '[addons] Failed to process pending migrated add-ons on startup:',
                sanitizeUserPaths(err instanceof Error ? err.message : String(err))
            );
        });
    }
}

export interface BeforeQuitFlushDeps {
    readonly app: { quit(): void };
    readonly iconPipeline: { flushCache(): Promise<unknown> };
    readonly saveEditorTranslationOrchestrator: { flushCache(): Promise<unknown> };
    readonly bergamotWorkerHost: { dispose(): Promise<unknown> };
    readonly addonHostService?: { dispose(): Promise<unknown> };
    readonly timeoutMs?: number;
}

export function createBeforeQuitFlushHandler(deps: BeforeQuitFlushDeps) {
    let quitFlushState: 'idle' | 'flushing' | 'done' = 'idle';

    const handler = async (event: { preventDefault(): void }): Promise<void> => {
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
            const flushTasks: Promise<unknown>[] = [
                deps.iconPipeline.flushCache(),
                deps.saveEditorTranslationOrchestrator.flushCache(),
                deps.bergamotWorkerHost.dispose(),
            ];
            if (deps.addonHostService) {
                flushTasks.push(deps.addonHostService.dispose());
            }

            await Promise.race([
                Promise.allSettled(flushTasks),
                new Promise<void>((resolve) => {
                    timeoutHandle = setTimeout(resolve, deps.timeoutMs ?? 3000);
                    timeoutHandle.unref?.();
                }),
            ]);
        } finally {
            if (timeoutHandle !== undefined) {
                clearTimeout(timeoutHandle);
            }
            quitFlushState = 'done';
            deps.app.quit();
        }
    };

    return {
        handler,
        getState: () => quitFlushState,
    };
}
