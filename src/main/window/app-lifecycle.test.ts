import { afterEach, describe, it, expect, vi } from 'vitest';
import { createBeforeQuitFlushHandler, startMainRuntime } from './app-lifecycle';
import type { AddonHostService } from '../addons/addon-host-service';
import type { SaveEditorTranslationOrchestrator } from '../save-editor/translation-orchestrator';

describe('startMainRuntime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  it('awaits addonHostService.recoverOnStartup() before registerMainIpc and forwards addonHostService', async () => {
    const order: string[] = [];
    let resolveRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      resolveRecovery = resolve;
    });

    const addonHostService = {
      recoverOnStartup: vi.fn(async () => {
        order.push('recoverOnStartup:start');
        await recoveryGate;
        order.push('recoverOnStartup:done');
      }),
      dispose: vi.fn(async () => undefined),
    } as unknown as AddonHostService;

    const registerMainIpc = vi.fn(() => {
      order.push('registerMainIpc');
    });
    const createMainWindow = vi.fn(() => {
      order.push('createMainWindow');
    });

    const runtimePromise = startMainRuntime({
      app: { isPackaged: false },
      appUpdateServices: {},
      categoryState: {},
      iconPipeline: {
        registerProtocolHandler: vi.fn(),
        registerIpcHandler: vi.fn(),
      },
      ipcMain: {},
      languagePackServices: {},
      libraryState: {},
      logStartupDiagnostics: vi.fn(),
      paths: { defaultGamesDir: '/games' },
      playtimeSessionManager: {},
      registerMainIpc,
      saveFolderResolver: {},
      saveEditorService: {},
      addonHostService,
      translationService: {},
      shell: {},
      startupServices: {},
      createMainWindow,
    });

    await Promise.resolve();
    expect(registerMainIpc).not.toHaveBeenCalled();

    resolveRecovery();
    await runtimePromise;

    expect(order).toEqual([
      'recoverOnStartup:start',
      'recoverOnStartup:done',
      'registerMainIpc',
      'createMainWindow',
    ]);
    expect(registerMainIpc).toHaveBeenCalledWith(
      expect.objectContaining({
        addonHostService,
      })
    );
  });

  it('isolates recoverOnStartup() failures non-fatally with sanitized warning and continues startup', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registerMainIpc = vi.fn();
    const createMainWindow = vi.fn();

    const addonHostService = {
      recoverOnStartup: vi.fn(async () => {
        throw new Error('Crash recovery exploded at C:\\Users\\alice\\Games\\Demo');
      }),
      dispose: vi.fn(async () => undefined),
    } as unknown as AddonHostService;

    await expect(
      startMainRuntime({
        app: { isPackaged: false },
        appUpdateServices: {},
        categoryState: {},
        iconPipeline: {
          registerProtocolHandler: vi.fn(),
          registerIpcHandler: vi.fn(),
        },
        ipcMain: {},
        languagePackServices: {},
        libraryState: {},
        logStartupDiagnostics: vi.fn(),
        paths: { defaultGamesDir: '/games' },
        playtimeSessionManager: {},
        registerMainIpc,
        saveFolderResolver: {},
        saveEditorService: {},
        addonHostService,
        translationService: {},
        shell: {},
        startupServices: {},
        createMainWindow,
      })
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain('<USER_DIR>');
    expect(logged).not.toContain('alice');
    expect(registerMainIpc).toHaveBeenCalledTimes(1);
    expect(createMainWindow).toHaveBeenCalledTimes(1);
  });

  it('invokes processPendingMigratedAddons without blocking createMainWindow', async () => {
    let resolveAutoInstall!: () => void;
    const pendingPromise = new Promise<void>((resolve) => {
      resolveAutoInstall = resolve;
    });
    const processPendingMigratedAddons = vi.fn(() => pendingPromise);
    const addonHostService = {
      recoverOnStartup: vi.fn(async () => undefined),
      processPendingMigratedAddons,
    } as any;
    const createMainWindow = vi.fn();

    await startMainRuntime({
      app: { getName: () => 'YumeShelf', getVersion: () => '2.11.1' },
      appUpdateServices: {},
      categoryState: {},
      iconPipeline: { registerProtocolHandler: vi.fn(), registerIpcHandler: vi.fn() },
      ipcMain: {},
      languagePackServices: {},
      libraryState: {},
      logStartupDiagnostics: vi.fn(),
      paths: { defaultGamesDir: '/games' },
      playtimeSessionManager: {},
      registerMainIpc: vi.fn(),
      saveFolderResolver: {},
      saveEditorService: {},
      addonHostService,
      translationService: {},
      shell: {},
      startupServices: {},
      createMainWindow,
    });

    expect(createMainWindow).toHaveBeenCalledTimes(1);
    expect(processPendingMigratedAddons).toHaveBeenCalledTimes(1);
    resolveAutoInstall();
    await pendingPromise;
  });

  it('catches and logs processPendingMigratedAddons rejection without unhandled rejection', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejection = Promise.reject(new Error('offline C:\\Users\\alice\\addons'));
    const processPendingMigratedAddons = vi.fn(() => rejection);
    const addonHostService = {
      recoverOnStartup: vi.fn(async () => undefined),
      processPendingMigratedAddons,
    } as any;
    const createMainWindow = vi.fn();

    await expect(
      startMainRuntime({
        app: { getName: () => 'YumeShelf', getVersion: () => '2.11.1' },
        appUpdateServices: {},
        categoryState: {},
        iconPipeline: { registerProtocolHandler: vi.fn(), registerIpcHandler: vi.fn() },
        ipcMain: {},
        languagePackServices: {},
        libraryState: {},
        logStartupDiagnostics: vi.fn(),
        paths: { defaultGamesDir: '/games' },
        playtimeSessionManager: {},
        registerMainIpc: vi.fn(),
        saveFolderResolver: {},
        saveEditorService: {},
        addonHostService,
        translationService: {},
        shell: {},
        startupServices: {},
        createMainWindow,
      })
    ).resolves.toBeUndefined();

    // Flush microtask queue so the .catch() handler runs
    await new Promise((r) => setTimeout(r, 0));

    expect(createMainWindow).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      '[addons] Failed to process pending migrated add-ons on startup:',
      expect.stringContaining('<USER_DIR>')
    );
  });
});

describe('createBeforeQuitFlushHandler', () => {
  it('flushes caches and disposes addonHostService once while transitioning quitFlushState', async () => {
    const app = { quit: vi.fn() };
    const iconPipeline = { flushCache: vi.fn(async () => undefined) };
    const saveEditorTranslationOrchestrator = { flushCache: vi.fn(async () => undefined) };
    const bergamotWorkerHost = { dispose: vi.fn(async () => undefined) };
    const addonHostService = { dispose: vi.fn(async () => undefined) };

    const flush = createBeforeQuitFlushHandler({
      app,
      iconPipeline,
      saveEditorTranslationOrchestrator,
      bergamotWorkerHost,
      addonHostService,
    });

    expect(flush.getState()).toBe('idle');

    const preventDefault1 = vi.fn();
    await flush.handler({ preventDefault: preventDefault1 });

    expect(preventDefault1).toHaveBeenCalledTimes(1);
    expect(iconPipeline.flushCache).toHaveBeenCalledTimes(1);
    expect(saveEditorTranslationOrchestrator.flushCache).toHaveBeenCalledTimes(1);
    expect(bergamotWorkerHost.dispose).toHaveBeenCalledTimes(1);
    expect(addonHostService.dispose).toHaveBeenCalledTimes(1);
    expect(app.quit).toHaveBeenCalledTimes(1);
    expect(flush.getState()).toBe('done');

    const preventDefault2 = vi.fn();
    await flush.handler({ preventDefault: preventDefault2 });
    expect(preventDefault2).not.toHaveBeenCalled();
    expect(addonHostService.dispose).toHaveBeenCalledTimes(1);
  });
});
