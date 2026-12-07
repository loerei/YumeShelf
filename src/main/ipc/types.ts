import { App, IpcMain, Shell } from 'electron';
import type { BergamotModelManager } from '../save-editor/bergamot/model-manager';
import type { BergamotWorkerHost } from '../save-editor/bergamot/bergamot-worker-host';
import type { SaveEditorTranslationOrchestrator } from '../save-editor/translation-orchestrator';

export interface RegisterIpcOptions {
    app: App;
    ipcMain: IpcMain;
    shell?: Shell;
    dialog?: typeof import('electron').dialog;
    fsPromises?: { writeFile: (filePath: string, data: string, encoding: BufferEncoding) => Promise<void> };
    browserWindow?: typeof import('electron').BrowserWindow;
    appUpdateServices: any;
    categoryState: any;
    languagePackServices: any;
    libraryState: any;
    playtimeSessionManager: any;
    saveFolderResolver: any;
    saveEditorService: any;
    saveEditorTranslationOrchestrator?: SaveEditorTranslationOrchestrator;
    bergamotModelManager?: BergamotModelManager;
    bergamotWorkerHost?: BergamotWorkerHost;
    translationService: any;
    startupServices: any;
    defaultGamesDir: string;
    paths: any;
    diagnosticBufferCapacity?: number;
    platform?: NodeJS.Platform;
    fetchFn?: typeof fetch;
    now?: () => number;
}
