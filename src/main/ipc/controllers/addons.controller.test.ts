import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AddonError,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type GameAddonConfig,
  type InstalledAddonRecord,
} from '@yumeshelf/addons';
import type { AddonInstallProgressEvent } from '../../../shared/types/ipc';
import type { AddonHostService } from '../../addons/addon-host-service';
import type { SentRequestRecord } from '../../addons/sent-requests-store';
import { IpcRouter } from '../router';
import { AddonsIpcController } from './addons.controller';

function createSampleRecord(id = 'sample-addon'): InstalledAddonRecord {
  return {
    id,
    version: '1.0.0',
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    installDir: `/addons/${id}`,
  };
}

function createSampleSentRequest(id = 'req-1'): SentRequestRecord {
  return {
    id,
    toolName: 'RPGM Tool',
    toolUrl: 'https://example.com/tool',
    createdAt: '2026-01-01T00:00:00.000Z',
    searchIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues?q=is%3Aissue+in%3Atitle+RPGM+Tool',
  };
}

function createSampleTaskRecord(overrides: Partial<AddonTaskRecord> = {}): AddonTaskRecord {
  return {
    taskId: 'task-1',
    seq: 1,
    gameKey: 'game-1',
    gameName: 'Sample Game',
    addonId: 'sample-addon',
    addonName: 'Sample Addon',
    actionId: 'translate',
    actionLabel: 'Pre-Translate',
    mutatesGameFiles: true,
    cancellable: true,
    createdAt: 1000,
    status: 'queued',
    ...overrides,
  } as AddonTaskRecord;
}

function createHarness(overrides: {
  addonHostService?: Partial<AddonHostService>;
  dialog?: any;
  browserWindow?: any;
  shell?: any;
  paths?: any;
  platform?: NodeJS.Platform;
} = {}) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const progressListeners = new Set<(event: AddonInstallProgressEvent) => void>();
  const taskEventListeners = new Set<(event: AddonTaskEvent) => void>();

  const ipcMain: any = {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      handlers.set(channel, handler);
    }),
  };

  const defaultService: Record<string, any> = {
    listCatalog: vi.fn(async (gameKey?: string) => ({
      addons: [],
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      offline: false,
      ...(gameKey ? { compatibility: {} } : {}),
    })),
    listInstalled: vi.fn(async () => [createSampleRecord()]),
    listForGame: vi.fn(async () => [{ record: createSampleRecord(), compatibility: 'exact' as const }]),
    onInstallProgress: vi.fn((listener: (event: AddonInstallProgressEvent) => void) => {
      progressListeners.add(listener);
      return () => {
        progressListeners.delete(listener);
      };
    }),
    install: vi.fn(async (addonId: string) => createSampleRecord(addonId)),
    importLocalArchive: vi.fn(async () => createSampleRecord('imported-addon')),
    hasAddonData: vi.fn(async () => false),
    uninstall: vi.fn(async () => undefined),
    setPinned: vi.fn(async (addonId: string, pinned: boolean) => [
      { ...createSampleRecord(addonId), pinned },
    ]),
    setAutoUpdate: vi.fn(async (addonId: string, autoUpdate: boolean) => [
      { ...createSampleRecord(addonId), autoUpdate },
    ]),
    setExternalExecutable: vi.fn(async (addonId: string, exePath: string | null) => [
      {
        ...createSampleRecord(addonId),
        ...(exePath !== null ? { externalExecutablePath: exePath } : {}),
      },
    ]),
    setGameAddonConfig: vi.fn(async (_gameKey: string, config: GameAddonConfig) => [config]),
    removeGameAddonConfig: vi.fn(async () => []),
    getDoc: vi.fn(async () => '# Sample Doc'),
    listSentRequests: vi.fn(async () => [createSampleSentRequest()]),
    createSentRequest: vi.fn(async () => ({
      record: createSampleSentRequest(),
      draftIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues/new?title=Test',
    })),
    updateSentRequestIssueUrl: vi.fn(async (id: string, issueUrl: string | null) => ({
      ...createSampleSentRequest(id),
      ...(issueUrl ? { issueUrl } : {}),
    })),
    deleteSentRequest: vi.fn(async () => true),
    getAddonCredentialsStatus: vi.fn(async () => ({
      persistenceMode: 'os-keychain' as const,
      configured: { api_key: true },
    })),
    setAddonCredential: vi.fn(async () => undefined),
    deleteAddonCredential: vi.fn(async () => undefined),
    enqueueAddonTask: vi.fn(async (params: any) =>
      createSampleTaskRecord({
        gameKey: params.gameKey,
        addonId: params.addonId,
        actionId: params.actionId,
      })
    ),
    cancelAddonTask: vi.fn(async () => true),
    listAddonTasks: vi.fn(
      (): AddonTaskListSnapshot => ({
        active: null,
        queued: [createSampleTaskRecord() as AddonTaskRecord & { readonly status: 'queued' }],
        recent: [],
      })
    ),
    onTaskEvent: vi.fn((listener: (event: AddonTaskEvent) => void) => {
      taskEventListeners.add(listener);
      return () => {
        taskEventListeners.delete(listener);
      };
    }),
  };

  const addonHostService = {
    ...defaultService,
    ...(overrides.addonHostService ?? {}),
  } as unknown as AddonHostService;

  const dialog = overrides.dialog ?? {
    showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['/tmp/sample.zip'] })),
  };

  const parentWin = { id: 1 };
  const browserWindow = overrides.browserWindow ?? {
    fromWebContents: vi.fn(() => parentWin),
    getAllWindows: vi.fn(() => []),
  };

  const shell = overrides.shell ?? {
    openExternal: vi.fn(async () => undefined),
  };

  const controller = new AddonsIpcController({
    app: {} as any,
    ipcMain,
    dialog,
    browserWindow,
    shell,
    appUpdateServices: {},
    categoryState: {},
    languagePackServices: {},
    libraryState: {},
    playtimeSessionManager: {},
    saveFolderResolver: {},
    saveEditorService: {},
    addonHostService,
    startupServices: {},
    defaultGamesDir: '/games',
    paths: overrides.paths ?? { indexHtmlPath: '/app/dist/renderer/index.html' },
    platform: overrides.platform ?? 'linux',
  });

  controller.registerHandlers();

  return {
    controller,
    handlers,
    addonHostService: addonHostService as unknown as typeof defaultService,
    progressListeners,
    taskEventListeners,
    emitProgress: (payload: AddonInstallProgressEvent) => {
      for (const listener of [...progressListeners]) {
        listener(payload);
      }
    },
    emitTaskEvent: (payload: AddonTaskEvent) => {
      for (const listener of [...taskEventListeners]) {
        listener(payload);
      }
    },
    dialog,
    browserWindow,
    parentWin,
    shell,
  };
}

function createMockEvent(opts?: { destroyed?: boolean; frameUrl?: string }) {
  let destroyed = Boolean(opts?.destroyed);
  const sent: Array<{ channel: string; payload: any }> = [];
  const send = vi.fn((channel: string, payload: any) => {
    if (destroyed) {
      throw new Error('Object has been destroyed');
    }
    sent.push({ channel, payload });
  });
  const isDestroyed = vi.fn(() => destroyed);
  return {
    event: {
      sender: { send, isDestroyed },
      senderFrame: {
        url: opts?.frameUrl ?? 'file:///app/dist/renderer/index.html',
      },
    },
    sent,
    send,
    isDestroyed,
    setDestroyed: (val: boolean) => {
      destroyed = val;
    },
  };
}

describe('AddonsIpcController', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers all add-on and sent-request channels through IpcRouter', () => {
    const registered = new Set<string>();
    const router = new IpcRouter({
      app: { on: vi.fn(), isPackaged: false } as any,
      ipcMain: {
        handle: vi.fn((channel: string) => {
          registered.add(channel);
        }),
        on: vi.fn(),
      } as any,
      appUpdateServices: {},
      categoryState: {},
      languagePackServices: {},
      libraryState: {},
      playtimeSessionManager: {},
      saveFolderResolver: {},
      saveEditorService: {},
      startupServices: {},
      defaultGamesDir: '/games',
      paths: {},
    });

    router.registerAll();

    for (const ch of [
      'addons:list-catalog',
      'addons:list-installed',
      'addons:list-for-game',
      'addons:install',
      'addons:import-archive',
      'addons:has-data',
      'addons:uninstall',
      'addons:set-pin',
      'addons:set-auto-update',
      'addons:set-game-config',
      'addons:remove-game-config',
      'addons:get-doc',
      'sent-requests:list',
      'sent-requests:create',
      'sent-requests:update-issue-url',
      'sent-requests:delete',
      'addons:task-run',
      'addons:task-cancel',
      'addons:task-list',
    ]) {
      expect(registered.has(ch)).toBe(true);
    }
  });

  it('rejects disallowed sender frames across all handlers with sanitized console.warn without invoking AddonHostService, dialog, or shell', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService, dialog, shell } = createHarness({
      paths: { indexHtmlPath: 'C:\\Program Files\\YumeShelf\\resources\\app\\dist\\renderer\\index.html' },
      platform: 'win32',
    });

    const evilEvent = createMockEvent({
      frameUrl: 'file:///C:/Users/alice/Downloads/untrusted.html',
    }).event;

    const invocations: Array<[string, ...any[]]> = [
      ['addons:list-catalog'],
      ['addons:list-installed'],
      ['addons:list-for-game', 'game-1'],
      ['addons:install', 'sample-addon'],
      ['addons:import-archive'],
      ['addons:has-data', 'sample-addon'],
      ['addons:uninstall', 'sample-addon'],
      ['addons:set-pin', { addonId: 'sample-addon', pinned: true }],
      ['addons:set-auto-update', { addonId: 'sample-addon', autoUpdate: false }],
      ['addons:set-game-config', { gameKey: 'game-1', config: { addonId: 'sample-addon', enabled: true } }],
      ['addons:remove-game-config', { gameKey: 'game-1', addonId: 'sample-addon' }],
      ['addons:get-doc', 'sample-addon', 'readme'],
      ['sent-requests:list'],
      ['sent-requests:create', { toolName: 'Tool', toolUrl: 'https://example.com' }],
      ['sent-requests:update-issue-url', { id: 'req-1', issueUrl: 'https://example.com/1' }],
      ['sent-requests:delete', 'req-1'],
      ['addons:task-run', { gameKey: 'game-1', addonId: 'sample-addon', actionId: 'translate' }],
      ['addons:task-cancel', { taskId: 'task-1' }],
      ['addons:task-list'],
    ];

    for (const [channel, ...args] of invocations) {
      await expect(handlers.get(channel)!(evilEvent, ...args)).rejects.toThrow(
        'disallowed-sender-frame'
      );
    }

    // assertAllowedSenderFrame runs BEFORE logAndRethrow so console.error is never called
    expect(errSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(invocations.length);
    const warnLogs = JSON.stringify(warnSpy.mock.calls);
    expect(warnLogs).toContain('<USER_DIR>');
    expect(warnLogs).not.toContain('alice');

    expect(addonHostService.listCatalog).not.toHaveBeenCalled();
    expect(addonHostService.install).not.toHaveBeenCalled();
    expect(addonHostService.importLocalArchive).not.toHaveBeenCalled();
    expect(addonHostService.createSentRequest).not.toHaveBeenCalled();
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  it('forwards addons:install progress events, skips destroyed sender frames mid-install, and cleans up listeners on completion and error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const harness = createHarness();
    const { handlers, addonHostService, progressListeners, emitProgress } = harness;
    const mockEvt = createMockEvent();

    addonHostService.install.mockImplementationOnce(async (addonId: string) => {
      emitProgress({
        addonId,
        version: '1.0.0',
        status: 'downloading',
        downloadedBytes: 512,
        totalBytes: 1024,
        percent: 50,
      });
      // Ignore progress for unrelated addonId
      emitProgress({
        addonId: 'other-addon',
        version: '1.0.0',
        status: 'downloading',
        downloadedBytes: 10,
        totalBytes: 100,
        percent: 10,
      });
      // Destroy sender mid-install -> must NOT throw when progress fires
      mockEvt.setDestroyed(true);
      emitProgress({
        addonId,
        version: '1.0.0',
        status: 'completed',
      });
      return createSampleRecord(addonId);
    });

    const installed = await handlers.get('addons:install')!(mockEvt.event, 'my-addon');
    expect(installed.id).toBe('my-addon');
    expect(mockEvt.sent).toEqual([
      {
        channel: 'addons:install-progress',
        payload: {
          addonId: 'my-addon',
          version: '1.0.0',
          status: 'downloading',
          downloadedBytes: 512,
          totalBytes: 1024,
          percent: 50,
        },
      },
    ]);
    expect(progressListeners.size).toBe(0);

    // Emit after completion -> cleaned-up listener is never invoked
    mockEvt.setDestroyed(false);
    emitProgress({
      addonId: 'my-addon',
      version: '1.0.0',
      status: 'completed',
    });
    expect(mockEvt.sent).toHaveLength(1);

    // Also cleans up listener when install rejects
    const mockEvtErr = createMockEvent();
    addonHostService.install.mockImplementationOnce(async () => {
      throw new Error('Install failed at C:\\Users\\alice\\AppData\\Roaming\\YumeShelf');
    });
    await expect(handlers.get('addons:install')!(mockEvtErr.event, 'my-addon')).rejects.toSatisfy(
      (err: Error) => {
        expect(err.message).toContain('<USER_DIR>');
        expect(err.message).not.toContain('alice');
        return true;
      }
    );
    expect(progressListeners.size).toBe(0);
  });

  it('uses main-process dialog.showOpenDialog for addons:import-archive, rejects renderer filePath args, and logs sanitized console.warn on dialog error', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService, dialog, browserWindow, parentWin } = createHarness();
    const { event } = createMockEvent();

    // 1. Renderer attempting to pass a filePath argument is rejected before opening dialog or calling service
    await expect(
      handlers.get('addons:import-archive')!(event, '/etc/passwd')
    ).rejects.toThrow(/does not accept renderer arguments/);
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(addonHostService.importLocalArchive).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledTimes(1);

    // 2. Valid selection via dialog.showOpenDialog imports archive
    const importedRes = await handlers.get('addons:import-archive')!(event);
    expect(browserWindow.fromWebContents).toHaveBeenCalledWith(event.sender);
    expect(dialog.showOpenDialog).toHaveBeenCalledWith(parentWin, {
      properties: ['openFile'],
      filters: [{ name: 'Add-on Archive', extensions: ['zip'] }],
    });
    expect(addonHostService.importLocalArchive).toHaveBeenCalledWith('/tmp/sample.zip');
    expect(importedRes).toEqual({
      canceled: false,
      record: createSampleRecord('imported-addon'),
    });

    // 3. Canceled dialog returns { canceled: true }
    dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await handlers.get('addons:import-archive')!(event)).toEqual({ canceled: true });

    // 4. Rejecting showOpenDialog logs sanitized console.warn (<USER_DIR>) and returns { canceled: true }
    dialog.showOpenDialog.mockRejectedValueOnce(
      new Error('GTK file chooser crashed at /home/alice/Downloads/archive.zip')
    );
    expect(await handlers.get('addons:import-archive')!(event)).toEqual({ canceled: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const dialogWarn = JSON.stringify(warnSpy.mock.calls);
    expect(dialogWarn).toContain('[IPC][addons:import-archive] Dialog open failed:');
    expect(dialogWarn).toContain('<USER_DIR>');
    expect(dialogWarn).not.toContain('alice');
  });

  it('rejects whitespace addonId, unsafe keys, array settings, and non-finite numbers at IPC ingress without invoking AddonHostService', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService } = createHarness();
    const { event } = createMockEvent();

    // Whitespace-only addonId: '   ' and prototype-pollution keys across all addonId handlers
    for (const badId of ['   ', '', '__proto__', 'constructor', 'prototype', 123, null]) {
      await expect(handlers.get('addons:install')!(event, badId)).rejects.toThrow('invalid-addon-id');
      await expect(handlers.get('addons:uninstall')!(event, badId)).rejects.toThrow('invalid-addon-id');
      await expect(
        handlers.get('addons:set-pin')!(event, { addonId: badId, pinned: true })
      ).rejects.toThrow('invalid-addon-id');
      await expect(
        handlers.get('addons:set-auto-update')!(event, { addonId: badId, autoUpdate: true })
      ).rejects.toThrow('invalid-addon-id');
      await expect(
        handlers.get('addons:set-game-config')!(event, {
          gameKey: 'game-1',
          config: { addonId: badId, enabled: true },
        })
      ).rejects.toThrow('invalid-addon-id');
      await expect(
        handlers.get('addons:remove-game-config')!(event, { gameKey: 'game-1', addonId: badId })
      ).rejects.toThrow('invalid-addon-id');
      await expect(handlers.get('addons:get-doc')!(event, badId, 'readme')).rejects.toThrow(
        'invalid-addon-id'
      );
    }

    // Invalid gameKeys
    for (const badGameKey of ['', '   ', '__proto__', 'constructor', 'prototype', 42]) {
      await expect(handlers.get('addons:list-for-game')!(event, badGameKey)).rejects.toThrow(
        'invalid-game-key'
      );
      await expect(handlers.get('addons:list-catalog')!(event, badGameKey)).rejects.toThrow(
        'invalid-game-key'
      );
      await expect(
        handlers.get('addons:set-game-config')!(event, {
          gameKey: badGameKey,
          config: { addonId: 'valid-addon', enabled: true },
        })
      ).rejects.toThrow('invalid-game-key');
      await expect(
        handlers.get('addons:remove-game-config')!(event, {
          gameKey: badGameKey,
          addonId: 'valid-addon',
        })
      ).rejects.toThrow('invalid-game-key');
    }

    // Array settings: ['a'], non-finite numbers, nested objects, and unsafe settings keys
    await expect(
      handlers.get('addons:set-game-config')!(event, {
        gameKey: 'game-1',
        config: { addonId: 'valid-addon', enabled: true, settings: ['a'] },
      })
    ).rejects.toThrow('invalid-addon-settings');

    await expect(
      handlers.get('addons:set-game-config')!(event, {
        gameKey: 'game-1',
        config: { addonId: 'valid-addon', enabled: true, settings: { fps: Number.NaN } },
      })
    ).rejects.toThrow(/invalid-settings-value/);

    await expect(
      handlers.get('addons:set-game-config')!(event, {
        gameKey: 'game-1',
        config: { addonId: 'valid-addon', enabled: true, settings: { nested: { a: 1 } } },
      })
    ).rejects.toThrow(/invalid-settings-value/);

    const pollutedSettings = JSON.parse('{"__proto__":"evil"}');
    await expect(
      handlers.get('addons:set-game-config')!(event, {
        gameKey: 'game-1',
        config: { addonId: 'valid-addon', enabled: true, settings: pollutedSettings },
      })
    ).rejects.toThrow(/disallowed-settings-key/);

    // Disallowed URL/path payload on addons:get-doc
    await expect(
      handlers.get('addons:get-doc')!(event, {
        addonId: 'valid-addon',
        docType: 'readme',
        url: 'http://127.0.0.1:8080/secret',
      })
    ).rejects.toThrow(/Disallowed property/);
    await expect(handlers.get('addons:get-doc')!(event, 'valid-addon', 'secret.txt')).rejects.toThrow(
      'invalid-doc-type'
    );

    expect(addonHostService.install).not.toHaveBeenCalled();
    expect(addonHostService.uninstall).not.toHaveBeenCalled();
    expect(addonHostService.setPinned).not.toHaveBeenCalled();
    expect(addonHostService.setAutoUpdate).not.toHaveBeenCalled();
    expect(addonHostService.setGameAddonConfig).not.toHaveBeenCalled();
    expect(addonHostService.removeGameAddonConfig).not.toHaveBeenCalled();
    expect(addonHostService.getDoc).not.toHaveBeenCalled();
    expect(addonHostService.listForGame).not.toHaveBeenCalled();
    expect(addonHostService.listCatalog).not.toHaveBeenCalled();

    // Valid setGameAddonConfig and removeGameAddonConfig return GameAddonConfig[] ([] on last removal)
    const setRes = await handlers.get('addons:set-game-config')!(event, {
      gameKey: 'game-1',
      config: {
        addonId: 'valid-addon',
        enabled: true,
        settings: { lang: 'en', limit: 60, turbo: false },
      },
    });
    expect(setRes).toEqual([
      {
        addonId: 'valid-addon',
        enabled: true,
        settings: { lang: 'en', limit: 60, turbo: false },
      },
    ]);

    const removeRes = await handlers.get('addons:remove-game-config')!(event, {
      gameKey: 'game-1',
      addonId: 'valid-addon',
    });
    expect(removeRes).toEqual([]);

    const licenseDoc = await handlers.get('addons:get-doc')!(event, 'valid-addon', 'license');
    expect(licenseDoc).toBe('# Sample Doc');
    expect(addonHostService.getDoc).toHaveBeenCalledWith('valid-addon', 'license');
  });

  it('handles sent-requests IPC lifecycle and isolates shell.openExternal failures with sanitized console.warn without failing persisted record', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService, shell } = createHarness();
    const { event } = createMockEvent();

    // 1. Disallowed payload rejected before createSentRequest or shell.openExternal
    await expect(
      handlers.get('sent-requests:create')!(event, {
        toolName: 'Evil Tool',
        toolUrl: 'javascript:alert(1)',
      })
    ).rejects.toThrow(/https:|http:/);
    await expect(
      handlers.get('sent-requests:create')!(event, {
        toolName: 'Oversized Desc',
        toolUrl: 'https://example.com',
        description: 'a'.repeat(1501),
      })
    ).rejects.toThrow('invalid-description');
    expect(addonHostService.createSentRequest).not.toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledTimes(2);

    // 2. Valid create opens GitHub draft via shell.openExternal
    const createdOk = await handlers.get('sent-requests:create')!(event, {
      toolName: 'RPGM Extractor',
      toolUrl: 'https://example.com/extractor',
      description: 'Extracts archives cleanly',
      questions: { isOpenSource: 'yes' },
    });
    expect(createdOk.openedExternal).toBe(true);
    expect(shell.openExternal).toHaveBeenCalledWith(
      'https://github.com/yumeshelf/addon-registry/issues/new?title=Test'
    );

    // 3. shell.openExternal rejection logs sanitized warning (<USER_DIR>) without failing persisted record
    shell.openExternal.mockRejectedValueOnce(
      new Error('xdg-open failed in /home/alice/.config/mimeapps.list')
    );
    const createdWithOpenFail = await handlers.get('sent-requests:create')!(event, {
      toolName: 'RPGM Extractor 2',
      toolUrl: 'https://example.com/extractor2',
    });
    expect(createdWithOpenFail.record.id).toBe('req-1');
    expect(createdWithOpenFail.openedExternal).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const openWarn = JSON.stringify(warnSpy.mock.calls);
    expect(openWarn).toContain('<USER_DIR>');
    expect(openWarn).not.toContain('alice');

    // 4. list, updateIssueUrl, delete
    expect(await handlers.get('sent-requests:list')!(event)).toHaveLength(1);
    const updated = await handlers.get('sent-requests:update-issue-url')!(event, {
      id: 'req-1',
      issueUrl: 'https://github.com/yumeshelf/addon-registry/issues/99',
    });
    expect(updated.issueUrl).toBe('https://github.com/yumeshelf/addon-registry/issues/99');
    expect(await handlers.get('sent-requests:delete')!(event, 'req-1')).toEqual({ deleted: true });
  });

  it('validates addons:credentials-* IPC handlers, rejects > 8192 chars and NUL bytes, and never logs secret values', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService } = createHarness();
    const { event } = createMockEvent();

    // Valid status, set, delete
    const status = await handlers.get('addons:credentials-status')!(event, 'sample-addon');
    expect(status).toEqual({ persistenceMode: 'os-keychain', configured: { api_key: true } });

    await handlers.get('addons:credentials-set')!(event, {
      addonId: 'sample-addon',
      key: 'api_key',
      value: 'sk-valid-secret',
    });
    expect(addonHostService.setAddonCredential).toHaveBeenCalledWith(
      'sample-addon',
      'api_key',
      'sk-valid-secret'
    );

    await handlers.get('addons:credentials-delete')!(event, {
      addonId: 'sample-addon',
      key: 'api_key',
    });
    expect(addonHostService.deleteAddonCredential).toHaveBeenCalledWith('sample-addon', 'api_key');

    // Reject oversized value (> 8192 chars)
    const oversizedSecret = 'S'.repeat(8193);
    await expect(
      handlers.get('addons:credentials-set')!(event, {
        addonId: 'sample-addon',
        key: 'api_key',
        value: oversizedSecret,
      })
    ).rejects.toThrow('invalid-credential-value');

    // Reject NUL byte in value
    const nulSecret = 'sk-secret-with-\0-nul';
    await expect(
      handlers.get('addons:credentials-set')!(event, {
        addonId: 'sample-addon',
        key: 'api_key',
        value: nulSecret,
      })
    ).rejects.toThrow('invalid-credential-value');

    // Reject prototype pollution key
    await expect(
      handlers.get('addons:credentials-set')!(event, {
        addonId: 'sample-addon',
        key: '__proto__',
        value: 'sk-proto-secret',
      })
    ).rejects.toThrow('invalid-credential-key');

    // Ensure no secret value ever appeared in console.error logs
    const errorLogText = JSON.stringify(errSpy.mock.calls);
    expect(errorLogText).not.toContain(oversizedSecret);
    expect(errorLogText).not.toContain('sk-secret-with-');
    expect(errorLogText).not.toContain('sk-proto-secret');
  });

  it('validates addons:task-run payloads, delegates valid tasks, and logs AddonError code on failure', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService } = createHarness();
    const { event } = createMockEvent();

    // Non-plain object payloads
    for (const badPayload of [null, undefined, 'str', 123, ['game-1']]) {
      await expect(handlers.get('addons:task-run')!(event, badPayload)).rejects.toThrow(
        'invalid-task-run-payload'
      );
    }

    // Disallowed extra key and prototype-pollution key
    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
        extra: true,
      })
    ).rejects.toThrow(/disallowed-task-run-key/);

    await expect(
      handlers.get('addons:task-run')!(
        event,
        JSON.parse('{"gameKey":"game-1","addonId":"sample-addon","actionId":"translate","__proto__":{"x":1}}')
      )
    ).rejects.toThrow(/disallowed-task-run-key/);

    // Unsafe keys and invalid scalar inputs
    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: '   ',
      })
    ).rejects.toThrow('invalid-action-id');

    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
        inputs: ['not-a-plain-object'],
      })
    ).rejects.toThrow('invalid-task-inputs');

    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
        inputs: { nested: { a: 1 } },
      })
    ).rejects.toThrow(/invalid-task-input-value/);

    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
        inputs: { badNum: Number.NaN },
      })
    ).rejects.toThrow(/invalid-task-input-value/);

    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
        inputs: { nulStr: 'abc\0def' },
      })
    ).rejects.toThrow(/invalid-task-input-value/);

    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
        inputs: JSON.parse('{"__proto__":"evil"}'),
      })
    ).rejects.toThrow(/disallowed-task-input-key/);

    expect(addonHostService.enqueueAddonTask).not.toHaveBeenCalled();

    // Valid payload delegates cleanly
    const result = await handlers.get('addons:task-run')!(event, {
      gameKey: 'game-1',
      addonId: 'sample-addon',
      actionId: 'translate',
      inputs: { targetLang: 'en', threads: 4, overwrite: true },
    });
    expect(result.taskId).toBe('task-1');
    expect(addonHostService.enqueueAddonTask).toHaveBeenCalledWith({
      gameKey: 'game-1',
      addonId: 'sample-addon',
      actionId: 'translate',
      inputs: { targetLang: 'en', threads: 4, overwrite: true },
    });

    // AddonError failure logs structured errorCode
    errSpy.mockClear();
    addonHostService.enqueueAddonTask.mockRejectedValueOnce(
      new AddonError('TASK_GAME_ACTIVE_CONFLICT', 'Game is currently running')
    );
    await expect(
      handlers.get('addons:task-run')!(event, {
        gameKey: 'game-1',
        addonId: 'sample-addon',
        actionId: 'translate',
      })
    ).rejects.toThrow('Game is currently running');
    expect(errSpy).toHaveBeenCalledWith(
      '[IPC][addons:task-run] Handler failed:',
      expect.objectContaining({
        gameKey: 'game-1',
        addonId: 'sample-addon',
        errorCode: 'TASK_GAME_ACTIVE_CONFLICT',
      })
    );
  });

  it('delegates addons:task-cancel and addons:task-list and logs taskId + errorCode on cancel failure', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService } = createHarness();
    const { event } = createMockEvent();

    // Invalid taskId rejected
    await expect(handlers.get('addons:task-cancel')!(event, { taskId: '  ' })).rejects.toThrow(
      'invalid-task-id'
    );
    await expect(handlers.get('addons:task-cancel')!(event, { taskId: '__proto__' })).rejects.toThrow(
      'invalid-task-id'
    );
    await expect(
      handlers.get('addons:task-cancel')!(event, { taskId: 'task-1', extra: 1 })
    ).rejects.toThrow(/disallowed-task-cancel-key/);
    expect(addonHostService.cancelAddonTask).not.toHaveBeenCalled();

    // Valid cancel
    expect(await handlers.get('addons:task-cancel')!(event, { taskId: 'task-1' })).toBe(true);
    expect(addonHostService.cancelAddonTask).toHaveBeenCalledWith('task-1');

    // Cancel failure logs taskId and errorCode
    errSpy.mockClear();
    addonHostService.cancelAddonTask.mockRejectedValueOnce(
      new AddonError('TASK_EXEC_BLOCKED', 'Task cannot be cancelled')
    );
    await expect(handlers.get('addons:task-cancel')!(event, { taskId: 'task-99' })).rejects.toThrow(
      'Task cannot be cancelled'
    );
    expect(errSpy).toHaveBeenCalledWith(
      '[IPC][addons:task-cancel] Handler failed:',
      expect.objectContaining({
        taskId: 'task-99',
        errorCode: 'TASK_EXEC_BLOCKED',
      })
    );

    // addons:task-list returns AddonTaskListSnapshot
    const snapshot = await handlers.get('addons:task-list')!(event);
    expect(addonHostService.listAddonTasks).toHaveBeenCalledTimes(1);
    expect(snapshot).toEqual({
      active: null,
      queued: [expect.objectContaining({ taskId: 'task-1', status: 'queued' })],
      recent: [],
    });
  });

  it('subscribes once to onTaskEvent and broadcasts sanitized addons:task-event only to non-destroyed BrowserWindow instances', () => {
    const liveSend1 = vi.fn();
    const liveSend2 = vi.fn();
    const destroyedWinSend = vi.fn();
    const destroyedContentsSend = vi.fn();

    const mockWindows = [
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: liveSend1 },
      },
      {
        isDestroyed: () => true,
        webContents: { isDestroyed: () => false, send: destroyedWinSend },
      },
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => true, send: destroyedContentsSend },
      },
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: liveSend2 },
      },
    ];

    const browserWindow = {
      fromWebContents: vi.fn(() => null),
      getAllWindows: vi.fn(() => mockWindows),
    };

    const { controller, addonHostService, emitTaskEvent } = createHarness({ browserWindow });
    // Calling registerHandlers again must not create a duplicate onTaskEvent subscription
    controller.registerHandlers();
    expect(addonHostService.onTaskEvent).toHaveBeenCalledTimes(1);

    const runningEvent: AddonTaskEvent = {
      seq: 5,
      task: {
        taskId: 'task-5',
        seq: 5,
        gameKey: 'game-1',
        gameName: 'Game 1',
        addonId: 'sample-addon',
        addonName: 'Sample Addon',
        actionId: 'translate',
        actionLabel: 'Pre-Translate',
        mutatesGameFiles: true,
        cancellable: true,
        createdAt: 1000,
        status: 'running',
        startedAt: 1100,
        percent: 42,
        step: 'Processing C:\\Users\\alice\\Games\\game1\\data.json',
      },
    };

    emitTaskEvent(runningEvent);

    expect(liveSend1).toHaveBeenCalledTimes(1);
    expect(liveSend2).toHaveBeenCalledTimes(1);
    expect(destroyedWinSend).not.toHaveBeenCalled();
    expect(destroyedContentsSend).not.toHaveBeenCalled();

    const [channel, payload] = liveSend1.mock.calls[0];
    expect(channel).toBe('addons:task-event');
    expect(payload.seq).toBe(5);
    expect(payload.task.step).toContain('<USER_DIR>');
    expect(payload.task.step).not.toContain('alice');
  });

  it('delegates addons:has-data and validates optional removeData on addons:uninstall', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, addonHostService } = createHarness({
      addonHostService: {
        hasAddonData: vi.fn(async () => true),
      },
    });
    const mockEvt = createMockEvent();

    expect(await handlers.get('addons:has-data')!(mockEvt.event, 'sample-addon')).toBe(true);
    expect(addonHostService.hasAddonData).toHaveBeenCalledWith('sample-addon');

    // Backward-compatible single-argument uninstall
    expect(await handlers.get('addons:uninstall')!(mockEvt.event, 'sample-addon')).toEqual({ ok: true });
    expect(addonHostService.uninstall).toHaveBeenCalledWith('sample-addon', undefined);

    // Explicit removeData: true
    expect(
      await handlers.get('addons:uninstall')!(mockEvt.event, 'sample-addon', { removeData: true })
    ).toEqual({ ok: true });
    expect(addonHostService.uninstall).toHaveBeenCalledWith('sample-addon', { removeData: true });

    // Rejects non-boolean removeData, non-plain-object options, and unknown properties
    await expect(
      handlers.get('addons:uninstall')!(mockEvt.event, 'sample-addon', { removeData: 'yes' })
    ).rejects.toThrow('invalid-remove-data-flag');
    await expect(
      handlers.get('addons:uninstall')!(mockEvt.event, 'sample-addon', 'not-an-object')
    ).rejects.toThrow('invalid-uninstall-options');
    await expect(
      handlers.get('addons:uninstall')!(mockEvt.event, 'sample-addon', { removeData: true, extra: 1 })
    ).rejects.toThrow('Disallowed property');
  });

  it('handles addons:pick-external-executable and addons:clear-external-executable with dialog validation and senderFrame checks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const updatedRecords = [
      {
        id: 'luna-addon',
        version: '1.0.0',
        installedAt: '2026-01-01T00:00:00.000Z',
        pinned: false,
        autoUpdate: true,
        externalExecutablePath: 'C:/Tools/LunaTranslator.exe',
      },
    ];
    const clearedRecords = [
      {
        id: 'luna-addon',
        version: '1.0.0',
        installedAt: '2026-01-01T00:00:00.000Z',
        pinned: false,
        autoUpdate: true,
      },
    ];

    const showOpenDialog = vi
      .fn()
      .mockResolvedValueOnce({ canceled: false, filePaths: ['C:/Tools/LunaTranslator.exe'] })
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockRejectedValueOnce(new Error('dialog crashed at C:\\Users\\Alice\\tools'));

    const setExternalExecutable = vi.fn(async (_addonId: string, exePath: string | null) =>
      exePath === null ? clearedRecords : updatedRecords
    );

    const { handlers } = createHarness({
      dialog: { showOpenDialog },
      addonHostService: { setExternalExecutable },
    });

    const mockEvt = createMockEvent();
    const evilEvt = createMockEvent({ frameUrl: 'https://evil.example.com' });

    // Rejects untrusted senderFrame
    await expect(
      handlers.get('addons:pick-external-executable')!(evilEvt.event, 'luna-addon')
    ).rejects.toThrow();
    await expect(
      handlers.get('addons:clear-external-executable')!(evilEvt.event, 'luna-addon')
    ).rejects.toThrow();

    // 1. Successful pick
    const pickRes = await handlers.get('addons:pick-external-executable')!(
      mockEvt.event,
      'luna-addon'
    );
    expect(pickRes).toEqual({
      cancelled: false,
      path: 'C:/Tools/LunaTranslator.exe',
      installed: updatedRecords,
    });
    expect(setExternalExecutable).toHaveBeenCalledWith('luna-addon', 'C:/Tools/LunaTranslator.exe');

    // 2. Cancelled dialog
    const cancelRes = await handlers.get('addons:pick-external-executable')!(
      mockEvt.event,
      'luna-addon'
    );
    expect(cancelRes).toEqual({ cancelled: true });

    // 3. Dialog rejection logs sanitized cause chain and returns cancelled: true
    const errRes = await handlers.get('addons:pick-external-executable')!(
      mockEvt.event,
      'luna-addon'
    );
    expect(errRes).toEqual({ cancelled: true });
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('Alice');

    // 4. Clear binding
    const clearRes = await handlers.get('addons:clear-external-executable')!(
      mockEvt.event,
      'luna-addon'
    );
    expect(clearRes).toEqual(clearedRecords);
    expect(setExternalExecutable).toHaveBeenLastCalledWith('luna-addon', null);
  });
});
