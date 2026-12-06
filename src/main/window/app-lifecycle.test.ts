import { describe, it, expect, vi } from 'vitest';
import { startMainRuntime } from './app-lifecycle';
import type { SaveEditorTranslationOrchestrator } from '../save-editor/translation-orchestrator';

describe('startMainRuntime', () => {
  it('forwards saveEditorTranslationOrchestrator to registerMainIpc', async () => {
    const registerMainIpc = vi.fn();
    const createMainWindow = vi.fn();
    const logStartupDiagnostics = vi.fn();
    const iconPipeline = {
      registerProtocolHandler: vi.fn(),
      registerIpcHandler: vi.fn(),
    };
    const saveEditorTranslationOrchestrator = {
      translateBatch: vi.fn(),
      getConfigStatus: vi.fn(),
      updateConfig: vi.fn(),
      testProvider: vi.fn(),
      getCacheStats: vi.fn(),
      clearCache: vi.fn(),
      flushCache: vi.fn(),
    } as unknown as SaveEditorTranslationOrchestrator;

    const app = { isPackaged: false };
    const paths = { defaultGamesDir: '/games' };

    await startMainRuntime({
      app,
      appUpdateServices: {},
      categoryState: {},
      iconPipeline,
      ipcMain: {},
      languagePackServices: {},
      libraryState: {},
      logStartupDiagnostics,
      paths,
      playtimeSessionManager: {},
      registerMainIpc,
      saveFolderResolver: {},
      saveEditorService: {},
      saveEditorTranslationOrchestrator,
      translationService: {},
      shell: {},
      startupServices: {},
      createMainWindow,
    });

    expect(iconPipeline.registerProtocolHandler).toHaveBeenCalledTimes(1);
    expect(logStartupDiagnostics).toHaveBeenCalledWith(app);
    expect(registerMainIpc).toHaveBeenCalledWith(
      expect.objectContaining({
        saveEditorTranslationOrchestrator,
      })
    );
    expect(iconPipeline.registerIpcHandler).toHaveBeenCalledTimes(1);
    expect(createMainWindow).toHaveBeenCalledTimes(1);
  });
});
