import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  escapeIniValue,
  parseInstallerContract,
  readInstallerContract,
  serializeInstallerContract,
  writeInstallerContract,
} from '../shared/installer-contract';
import { extractSanitizedCauseChain } from '../shared/path-sanitizer';
import {
  assertInstallerShellSender,
  attachInstallerShellWindowGuards,
  parseHandshakeCliPath,
  parsePickInstallDirArg,
  parseSubmitPayload,
  type InstallerShellAPI,
} from './handshake';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type WindowEventListener = (...args: unknown[]) => void;

const electronMockState = vi.hoisted(() => {
  const ipcMainHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const exposedApis = new Map<string, unknown>();
  const callOrder: string[] = [];

  const mainFrame = { id: 'main-frame' };
  const webContentsListeners = new Map<string, WindowEventListener[]>();
  const windowListeners = new Map<string, WindowEventListener[]>();
  let windowOpenHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null;
  let lastWindowOptions: Record<string, unknown> | null = null;

  const loadFileSpy = vi.fn(async (_filePath: string) => {
    callOrder.push('loadFile');
  });
  const removeMenuSpy = vi.fn();
  const setMenuBarVisibilitySpy = vi.fn();
  const webContentsOnSpy = vi.fn((event: string, listener: WindowEventListener) => {
    callOrder.push(`webContents.on:${event}`);
    const list = webContentsListeners.get(event) ?? [];
    list.push(listener);
    webContentsListeners.set(event, list);
  });
  const setWindowOpenHandlerSpy = vi.fn(
    (handler: (details: { url: string }) => { action: 'deny' | 'allow' }) => {
      callOrder.push('setWindowOpenHandler');
      windowOpenHandler = handler;
    }
  );
  const windowOnSpy = vi.fn((event: string, listener: WindowEventListener) => {
    const list = windowListeners.get(event) ?? [];
    list.push(listener);
    windowListeners.set(event, list);
  });

  const mockWebContents = {
    mainFrame,
    isDestroyed: vi.fn(() => false),
    on: webContentsOnSpy,
    setWindowOpenHandler: setWindowOpenHandlerSpy,
  };

  const mockWindowInstance = {
    isDestroyed: vi.fn(() => false),
    webContents: mockWebContents,
    removeMenu: removeMenuSpy,
    setMenuBarVisibility: setMenuBarVisibilitySpy,
    loadFile: loadFileSpy,
    on: windowOnSpy,
  };

  const BrowserWindowMock = vi.fn(function (options: Record<string, unknown>) {
    lastWindowOptions = options;
    callOrder.push('BrowserWindow');
    return mockWindowInstance;
  });

  const appQuitSpy = vi.fn();
  const appExitSpy = vi.fn();
  const appGetLocaleSpy = vi.fn(() => 'en-US');
  const appWhenReadySpy = vi.fn(async () => undefined);
  const showOpenDialogSpy = vi.fn(async (_opts: unknown) => ({
    canceled: true,
    filePaths: [] as string[],
  }));

  const ipcMainHandleSpy = vi.fn(
    (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcMainHandlers.set(channel, handler);
    }
  );

  const exposeInMainWorldSpy = vi.fn((key: string, api: unknown) => {
    exposedApis.set(key, api);
  });

  const ipcRendererInvokeSpy = vi.fn((channel: string, ...args: unknown[]) => {
    const handler = ipcMainHandlers.get(channel);
    if (!handler) {
      return Promise.reject(new Error(`No IPC handler registered for ${channel}`));
    }
    return Promise.resolve(handler({ senderFrame: mainFrame }, ...args));
  });

  function reset(): void {
    ipcMainHandlers.clear();
    exposedApis.clear();
    callOrder.length = 0;
    webContentsListeners.clear();
    windowListeners.clear();
    windowOpenHandler = null;
    lastWindowOptions = null;

    BrowserWindowMock.mockClear();
    loadFileSpy.mockReset();
    loadFileSpy.mockImplementation(async () => {
      callOrder.push('loadFile');
    });
    removeMenuSpy.mockClear();
    setMenuBarVisibilitySpy.mockClear();
    webContentsOnSpy.mockClear();
    setWindowOpenHandlerSpy.mockClear();
    windowOnSpy.mockClear();
    mockWebContents.isDestroyed.mockReset();
    mockWebContents.isDestroyed.mockReturnValue(false);
    mockWindowInstance.isDestroyed.mockReset();
    mockWindowInstance.isDestroyed.mockReturnValue(false);

    appQuitSpy.mockReset();
    appExitSpy.mockReset();
    appGetLocaleSpy.mockReset();
    appGetLocaleSpy.mockReturnValue('en-US');
    appWhenReadySpy.mockReset();
    appWhenReadySpy.mockResolvedValue(undefined);
    showOpenDialogSpy.mockReset();
    showOpenDialogSpy.mockResolvedValue({ canceled: true, filePaths: [] });
    ipcMainHandleSpy.mockClear();
    exposeInMainWorldSpy.mockClear();
    ipcRendererInvokeSpy.mockClear();
  }

  return {
    ipcMainHandlers,
    exposedApis,
    callOrder,
    mainFrame,
    webContentsListeners,
    windowListeners,
    getWindowOpenHandler: () => windowOpenHandler,
    getLastWindowOptions: () => lastWindowOptions,
    loadFileSpy,
    mockWebContents,
    mockWindowInstance,
    BrowserWindowMock,
    appQuitSpy,
    appExitSpy,
    appGetLocaleSpy,
    appWhenReadySpy,
    showOpenDialogSpy,
    ipcMainHandleSpy,
    exposeInMainWorldSpy,
    ipcRendererInvokeSpy,
    reset,
  };
});

vi.mock('electron', () => ({
  app: {
    getLocale: electronMockState.appGetLocaleSpy,
    whenReady: electronMockState.appWhenReadySpy,
    quit: electronMockState.appQuitSpy,
    exit: electronMockState.appExitSpy,
  },
  BrowserWindow: electronMockState.BrowserWindowMock,
  dialog: {
    showOpenDialog: electronMockState.showOpenDialogSpy,
  },
  ipcMain: {
    handle: electronMockState.ipcMainHandleSpy,
  },
  contextBridge: {
    exposeInMainWorld: electronMockState.exposeInMainWorldSpy,
  },
  ipcRenderer: {
    invoke: electronMockState.ipcRendererInvokeSpy,
  },
}));

import {
  createInstallerShellRuntime,
  createInstallerShellWindowOptions,
} from './main';

describe('installer-contract.ts INI security', () => {
  it('blocks prototype pollution, strips NUL bytes, splits bare CR, rejects bracketed keys, and resets invalid sections', () => {
    const parsed1 = parseInstallerContract(
      '[__proto__]\npolluted=1\n[constructor]\nx=2\n[input]\n__proto__=3\nmode=manual\rinstallDir=C:\\Yume'
    );
    expect('polluted' in {}).toBe(false);
    expect(Object.hasOwn(parsed1, '__proto__')).toBe(false);
    expect(Object.hasOwn(parsed1, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsed1.input, '__proto__')).toBe(false);
    expect(parsed1.input.mode).toBe('manual');
    expect(parsed1.input.installDir).toBe('C:\\Yume');

    const parsed2 = parseInstallerContract(
      '[input]\ndefaultInstallDir=C:\\Games\0\\Yume\n[evil=1\nevil]=3\n[bad[sec]]\nx=2\n[\0]\ny=4\n[]\nz=5\n'
    );
    expect(parsed2.input.defaultInstallDir).toBe('C:\\Games\\Yume');
    expect(Object.hasOwn(parsed2.input, '[evil')).toBe(false);
    expect(Object.hasOwn(parsed2.input, 'evil]')).toBe(false);
    expect(Object.hasOwn(parsed2.input, 'x')).toBe(false);
    expect(Object.hasOwn(parsed2.input, 'y')).toBe(false);
    expect(Object.hasOwn(parsed2.input, 'z')).toBe(false);
    expect(Object.hasOwn(parsed2, 'bad[sec]')).toBe(false);
  });

  it('escapeIniValue strips NUL, bare CR, and LF', () => {
    expect(escapeIniValue('C:\\foo\rbar\0baz\nqux')).toBe('C:\\foo barbaz qux');
  });

  it('serializeInstallerContract skips non-plain sections, applies two-pass key sanitization, and preserves bracketed values', () => {
    const nonPlainSerialized = serializeInstallerContract({
      badNull: null as unknown as Record<string, unknown>,
      badArr: ['a'] as unknown as Record<string, unknown>,
      badPrim: 'str' as unknown as Record<string, unknown>,
      input: { mode: 'manual' },
    });
    expect(nonPlainSerialized).toBe('[input]\nmode=manual\n');
    expect(nonPlainSerialized).not.toContain('[badNull]');
    expect(nonPlainSerialized).not.toContain('[badArr]');
    expect(nonPlainSerialized).not.toContain('[badPrim]');

    const sanitized = serializeInstallerContract({
      __proto__: { evil: '1' },
      constructor: { evil: '2' },
      prototype: { evil: '3' },
      input: {
        '[result': 'injected]',
        ' ;commented': '1',
        '#hash': '2',
        '[;hidden]': '3',
        ' ; __proto__': 'polluted',
        defaultInstallDir: 'C:\\Games\\[Visual Novels]\\YumeShelf',
      },
    });
    const reparsed = parseInstallerContract(sanitized);
    expect(Object.keys(reparsed)).toEqual(['input']);
    expect({ ...reparsed.input }).toEqual({
      result: 'injected]',
      commented: '1',
      hash: '2',
      hidden: '3',
      defaultInstallDir: 'C:\\Games\\[Visual Novels]\\YumeShelf',
    });
    expect(Object.hasOwn(reparsed.input, '__proto__')).toBe(false);
    expect('polluted' in {}).toBe(false);
  });
});

describe('handshake.ts & window/sender hardening', () => {
  it('parseHandshakeCliPath rejects missing, empty, whitespace, flag-like, and NUL-byte arguments and resolves valid paths', () => {
    const invalidArgvs: string[][] = [
      [],
      ['--installer-handshake'],
      ['--installer-handshake='],
      ['--installer-handshake', '   \t\n'],
      ['--installer-handshake', '--other-flag'],
      ['--installer-handshake=foo\0bar'],
    ];
    for (const argv of invalidArgvs) {
      expect(() => parseHandshakeCliPath(argv)).toThrow();
    }

    expect(parseHandshakeCliPath(['--installer-handshake', 'foo/handshake.ini'])).toBe(
      path.resolve('foo/handshake.ini')
    );
    expect(parseHandshakeCliPath(['--installer-handshake=bar/handshake.ini'])).toBe(
      path.resolve('bar/handshake.ini')
    );
  });

  it('parsePickInstallDirArg and parseSubmitPayload validate inputs and apply fallback locale', () => {
    expect(parsePickInstallDirArg(null)).toBeUndefined();
    expect(parsePickInstallDirArg(123)).toBeUndefined();
    expect(parsePickInstallDirArg('   ')).toBeUndefined();
    expect(parsePickInstallDirArg('C:\\Bad\0Path')).toBeUndefined();
    expect(parsePickInstallDirArg('C:\\Bad\r\nPath')).toBeUndefined();
    expect(parsePickInstallDirArg('  C:\\Games\\YumeShelf  ')).toBe('C:\\Games\\YumeShelf');

    expect(() => parseSubmitPayload(null, 'en')).toThrow('Invalid installer submit payload');
    expect(() => parseSubmitPayload('not-obj', 'en')).toThrow('Invalid installer submit payload');
    expect(() => parseSubmitPayload({ installDir: '' }, 'en')).toThrow('Invalid install directory');
    expect(() => parseSubmitPayload({ installDir: 'C:\\Bad\0Dir' }, 'en')).toThrow('Invalid install directory');
    expect(() => parseSubmitPayload({ installDir: 'C:\\Bad\r\nDir' }, 'en')).toThrow('Invalid install directory');

    expect(parseSubmitPayload({ installDir: '  C:\\Games\\YumeShelf  ' }, 'ja')).toEqual({
      deleteSetupFile: true,
      installDir: 'C:\\Games\\YumeShelf',
      locale: 'ja',
    });
    expect(
      parseSubmitPayload(
        { installDir: 'C:\\Games\\YumeShelf', locale: 'bad\nloc', deleteSetupFile: false },
        'en'
      )
    ).toEqual({
      deleteSetupFile: false,
      installDir: 'C:\\Games\\YumeShelf',
      locale: 'en',
    });
  });

  it('assertInstallerShellSender rejects null/destroyed/mismatched senders and accepts live mainFrame', () => {
    const liveFrame = { id: 'live' };
    const liveWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, mainFrame: liveFrame },
    };

    expect(() => assertInstallerShellSender({ senderFrame: liveFrame }, null)).toThrow(
      'Unauthorized IPC sender'
    );
    expect(() =>
      assertInstallerShellSender(
        { senderFrame: liveFrame },
        { isDestroyed: () => true, webContents: { isDestroyed: () => false, mainFrame: liveFrame } }
      )
    ).toThrow('Unauthorized IPC sender');
    expect(() =>
      assertInstallerShellSender(
        { senderFrame: liveFrame },
        { isDestroyed: () => false, webContents: { isDestroyed: () => true, mainFrame: liveFrame } }
      )
    ).toThrow('Unauthorized IPC sender');
    expect(() =>
      assertInstallerShellSender(
        { senderFrame: null },
        { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: null } }
      )
    ).toThrow('Unauthorized IPC sender');
    expect(() => assertInstallerShellSender({ senderFrame: { id: 'other' } }, liveWindow)).toThrow(
      'Unauthorized IPC sender'
    );
    expect(() => assertInstallerShellSender({ senderFrame: liveFrame }, liveWindow)).not.toThrow();
  });

  it('createInstallerShellWindowOptions enforces sandboxed webPreferences and attachInstallerShellWindowGuards denies navigation/popups', () => {
    const baseDir = path.resolve('/virtual/installer-shell');
    const opts = createInstallerShellWindowOptions(baseDir);
    expect(opts.webPreferences).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(baseDir, 'preload.js'),
    });

    let navListener: ((event: { preventDefault(): void }, url: string) => void) | null = null;
    let openHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null;
    attachInstallerShellWindowGuards({
      on: (_event, listener) => {
        navListener = listener;
      },
      setWindowOpenHandler: (handler) => {
        openHandler = handler;
      },
    });

    const preventExternal = vi.fn();
    navListener!({ preventDefault: preventExternal }, 'https://evil.example');
    expect(preventExternal).toHaveBeenCalledTimes(1);

    const preventLocal = vi.fn();
    navListener!({ preventDefault: preventLocal }, 'file:///other.html');
    expect(preventLocal).toHaveBeenCalledTimes(1);

    expect(openHandler!({ url: 'https://evil.example' })).toEqual({ action: 'deny' });
  });

  it('extractSanitizedCauseChain scrubs Windows, macOS, and Linux user paths', () => {
    const err = new Error('Win failure at C:\\Users\\alice\\AppData\\Local\\Temp\\x.ini', {
      cause: new Error('Mac /Users/alice/Library/foo and Linux /home/alice/.config/bar'),
    });
    const chain = extractSanitizedCauseChain(err);
    const serialized = JSON.stringify(chain);
    expect(serialized).toContain('<USER_DIR>');
    expect(serialized).not.toContain('alice');
  });
});

describe('createInstallerShellRuntime integration wiring', () => {
  const tempDirs: string[] = [];

  async function createTempEnv(handshakeContent = '[input]\ndefaultInstallDir=C:\\Games\\YumeShelf\nlocale=en\n') {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-installer-shell-test-'));
    tempDirs.push(tempDir);
    const handshakeFile = path.join(tempDir, 'handshake.ini');
    const localeDir = path.join(tempDir, 'locales');
    await fs.mkdir(localeDir, { recursive: true });
    await fs.writeFile(handshakeFile, handshakeContent, 'utf8');
    return { tempDir, handshakeFile, localeDir };
  }

  beforeEach(() => {
    electronMockState.reset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  it('wires window guards and render-process-gone before loadFile, enforces 4-channel sender auth, sanitizes pick-install-dir/submit, and scrubs loadLocales errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    await fs.writeFile(
      path.join(localeDir, 'en.json'),
      JSON.stringify({ code: 'en', englishName: 'English', nativeName: 'English', strings: { title: 'Install' } }),
      'utf8'
    );
    await fs.writeFile(path.join(localeDir, 'broken.json'), '{}', 'utf8');
    await fs.writeFile(path.join(localeDir, 'malformed.json'), '{bad-json', 'utf8');

    const customReadFile = async (filePath: string, encoding: BufferEncoding) => {
      if (path.basename(filePath) === 'broken.json') {
        throw new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\broken.json', {
          cause: new Error('Fallback /home/alice/locales/broken.json'),
        });
      }
      return fs.readFile(filePath, encoding);
    };

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
      readFile: customReadFile,
    });

    // (1) Window options and guard ordering strictly before loadFile
    const winOpts = electronMockState.getLastWindowOptions();
    expect(winOpts?.webPreferences).toEqual(createInstallerShellWindowOptions(tempDir).webPreferences);
    expect(electronMockState.loadFileSpy).toHaveBeenCalledWith(path.join(tempDir, 'index.html'));
    const loadFileIdx = electronMockState.callOrder.indexOf('loadFile');
    expect(electronMockState.callOrder.indexOf('webContents.on:will-navigate')).toBeLessThan(loadFileIdx);
    expect(electronMockState.callOrder.indexOf('setWindowOpenHandler')).toBeLessThan(loadFileIdx);
    expect(electronMockState.callOrder.indexOf('webContents.on:render-process-gone')).toBeLessThan(loadFileIdx);

    // (2) loadLocales sanitized warning for broken.json
    const brokenWarn = warnSpy.mock.calls.find(
      ([msg, payload]) =>
        msg === '[INSTALLER-SHELL] failed to load locale:' &&
        (payload as { fileName?: string })?.fileName === 'broken.json'
    );
    expect(brokenWarn).toBeDefined();
    expect(JSON.stringify(brokenWarn)).toContain('<USER_DIR>');
    expect(JSON.stringify(brokenWarn)).not.toContain('alice');

    // (3) All 4 IPC channels reject unauthorized senders
    const channels = [
      'installer-shell:get-bootstrap',
      'installer-shell:pick-install-dir',
      'installer-shell:submit',
      'installer-shell:cancel',
    ];
    for (const channel of channels) {
      const handler = electronMockState.ipcMainHandlers.get(channel)!;
      expect(handler).toBeDefined();
      await expect(handler({ senderFrame: null })).rejects.toThrow('Unauthorized IPC sender');
      await expect(handler({ senderFrame: {} })).rejects.toThrow('Unauthorized IPC sender');
    }

    // (4) Authorized calls: get-bootstrap, pick-install-dir sanitization, submit validation
    const authEvent = { senderFrame: electronMockState.mainFrame };
    const bootstrap = (await electronMockState.ipcMainHandlers.get('installer-shell:get-bootstrap')!(
      authEvent
    )) as { localeCode: string };
    expect(bootstrap.localeCode).toBe('en');

    const pickRes = await electronMockState.ipcMainHandlers.get('installer-shell:pick-install-dir')!(
      authEvent,
      'C:\\Bad\r\nPath'
    );
    expect(electronMockState.showOpenDialogSpy).toHaveBeenCalledWith({
      defaultPath: 'C:\\Games\\YumeShelf',
      properties: ['openDirectory', 'createDirectory'],
    });
    expect(pickRes).toEqual({ canceled: true, path: '' });

    const submitHandler = electronMockState.ipcMainHandlers.get('installer-shell:submit')!;
    await expect(submitHandler(authEvent, null)).rejects.toThrow('Invalid installer submit payload');
    await expect(submitHandler(authEvent, { installDir: 'C:\\Bad\0Dir' })).rejects.toThrow(
      'Invalid install directory'
    );
    await expect(submitHandler(authEvent, { installDir: 'C:\\Bad\r\nDir' })).rejects.toThrow(
      'Invalid install directory'
    );
  });

  it('survives EPIPE console.warn throws in loadLocales and distinguishes readdir EACCES warning vs ENOENT silence', async () => {
    // (a) EPIPE in console.warn does not abort startup
    {
      const { tempDir, handshakeFile, localeDir } = await createTempEnv();
      await fs.writeFile(path.join(localeDir, 'bad.json'), '{bad', 'utf8');
      vi.spyOn(console, 'warn').mockImplementation(() => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      });

      await expect(
        createInstallerShellRuntime({
          argv: ['--installer-handshake', handshakeFile],
          localeDirs: [localeDir],
          baseDir: tempDir,
        })
      ).resolves.toBeUndefined();
      expect(electronMockState.BrowserWindowMock).toHaveBeenCalledTimes(1);
    }

    // (b) readdir EACCES emits sanitized warning vs ENOENT emits zero warnings
    vi.restoreAllMocks();
    electronMockState.reset();
    {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { tempDir, handshakeFile } = await createTempEnv();

      await createInstallerShellRuntime({
        argv: ['--installer-handshake', handshakeFile],
        localeDirs: ['C:\\Users\\alice\\locales'],
        baseDir: tempDir,
        readdir: vi.fn(async () => {
          throw Object.assign(new Error('EACCES: C:\\Users\\alice\\locales'), { code: 'EACCES' });
        }),
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe('[INSTALLER-SHELL] failed to read locale directory:');
      const serialized = JSON.stringify(warnSpy.mock.calls[0]);
      expect(serialized).toContain('EACCES');
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
    }

    vi.restoreAllMocks();
    electronMockState.reset();
    {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { tempDir, handshakeFile } = await createTempEnv();

      await createInstallerShellRuntime({
        argv: ['--installer-handshake', handshakeFile],
        localeDirs: ['C:\\Users\\alice\\missing-locales'],
        baseDir: tempDir,
        readdir: vi.fn(async () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }),
      });

      expect(warnSpy).not.toHaveBeenCalled();
    }
  });

  it('hardens loadLocales against untrusted JSON roots, prototype keys, and non-string aliases while resolving jp-JP -> ja', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv('[input]\nlocale=jp-JP\n');
    await fs.writeFile(path.join(localeDir, 'array-root.json'), '["not-an-object"]', 'utf8');
    await fs.writeFile(
      path.join(localeDir, 'proto-code.json'),
      '{"code":"__proto__","englishName":"Evil","nativeName":"Evil","strings":{"title":"Bad"}}',
      'utf8'
    );
    await fs.writeFile(
      path.join(localeDir, 'en.json'),
      '{"code":"en","englishName":"English","nativeName":"English","aliases":[123,null,"en-US"],"strings":{"__proto__":"polluted","constructor":"bad","badNum":123,"title":"Safe Title"}}',
      'utf8'
    );
    await fs.writeFile(
      path.join(localeDir, 'ja.json'),
      '{"code":"ja","englishName":"Japanese","nativeName":"日本語","aliases":[123,null,"jp-JP"],"strings":{"title":"安全"}}',
      'utf8'
    );

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
    });

    const bootstrap = (await electronMockState.ipcMainHandlers.get('installer-shell:get-bootstrap')!({
      senderFrame: electronMockState.mainFrame,
    })) as {
      localeCode: string;
      localeOptions: Array<{ code: string }>;
      localeMaps: Record<string, Record<string, string>>;
    };

    expect(bootstrap.localeCode).toBe('ja');
    expect(bootstrap.localeOptions.map((o) => o.code).sort()).toEqual(['en', 'ja']);
    expect(Object.prototype.hasOwnProperty.call(bootstrap.localeMaps, '__proto__')).toBe(false);
    expect(bootstrap.localeMaps.en).toEqual({ title: 'Safe Title' });
    expect(bootstrap.localeMaps.ja).toEqual({ title: '安全' });
    expect(Object.prototype.hasOwnProperty.call(bootstrap.localeMaps.en, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bootstrap.localeMaps.en, 'constructor')).toBe(false);
    expect('polluted' in {}).toBe(false);
  });

  it('persists authorized installer-shell:submit result and calls app.quit()', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
    });

    const res = await electronMockState.ipcMainHandlers.get('installer-shell:submit')!(
      { senderFrame: electronMockState.mainFrame },
      { installDir: 'C:\\Games\\Custom', locale: 'en', deleteSetupFile: false }
    );
    expect(res).toEqual({ ok: true });
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

    const parsed = await readInstallerContract(handshakeFile);
    expect({ ...parsed.result }).toEqual({
      action: 'continue',
      installDir: 'C:\\Games\\Custom',
      locale: 'en',
      deleteSetupFile: 'false',
    });
  });

  it('persists authorized installer-shell:cancel result and calls app.quit()', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
    });

    const res = await electronMockState.ipcMainHandlers.get('installer-shell:cancel')!({
      senderFrame: electronMockState.mainFrame,
    });
    expect(res).toEqual({ ok: true });
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

    const parsed = await readInstallerContract(handshakeFile);
    expect(parsed.result.action).toBe('cancel');
  });

  it('handles happy-path window close cancel-on-close and empty-locales en fallback', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    const quitCalled = createDeferred<void>();
    electronMockState.appQuitSpy.mockImplementationOnce(() => {
      quitCalled.resolve();
    });

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
    });

    const bootstrap = (await electronMockState.ipcMainHandlers.get('installer-shell:get-bootstrap')!({
      senderFrame: electronMockState.mainFrame,
    })) as { localeCode: string };
    expect(bootstrap.localeCode).toBe('en');

    const closeListener = electronMockState.windowListeners.get('close')?.[0];
    expect(closeListener).toBeDefined();
    const preventDefault = vi.fn();
    closeListener!({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    await quitCalled.promise;
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
    const parsed = await readInstallerContract(handshakeFile);
    expect(parsed.result.action).toBe('cancel');
  });

  it('redacts close-failure errors, deduplicates re-entrant close, and avoids follow-up close looping', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const { tempDir, handshakeFile, localeDir } = await createTempEnv();
      const quitCalled = createDeferred<void>();
      electronMockState.appQuitSpy.mockImplementationOnce(() => {
        quitCalled.resolve();
      });
      const writeContract = vi
        .fn<typeof writeInstallerContract>()
        .mockRejectedValueOnce(
          new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini')
        );

      await createInstallerShellRuntime({
        argv: ['--installer-handshake', handshakeFile],
        localeDirs: [localeDir],
        baseDir: tempDir,
        writeContract,
      });

      const closeListener = electronMockState.windowListeners.get('close')![0];
      const prevent1 = vi.fn();
      const prevent2 = vi.fn();
      closeListener({ preventDefault: prevent1 });
      closeListener({ preventDefault: prevent2 });

      await quitCalled.promise;
      await new Promise((r) => setImmediate(r));

      expect(unhandled).toHaveLength(0);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toBe('[INSTALLER-SHELL] failed to write handshake result on close:');
      expect(JSON.stringify(errorSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('alice');
      expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

      const preventFollowUp = vi.fn();
      closeListener({ preventDefault: preventFollowUp });
      expect(preventFollowUp).not.toHaveBeenCalled();
      expect(writeContract).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('coalesces in-flight submit with racing close (resolving) and preserves action=continue with single quit', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    const writeStarted = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    const writeContract = vi.fn<typeof writeInstallerContract>(async (filePath, sections) => {
      writeStarted.resolve();
      await releaseWrite.promise;
      await writeInstallerContract(filePath, sections);
    });

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
      writeContract,
    });

    const submitPromise = electronMockState.ipcMainHandlers.get('installer-shell:submit')!(
      { senderFrame: electronMockState.mainFrame },
      { installDir: 'C:\\Games\\Coalesced', locale: 'en', deleteSetupFile: true }
    );
    await writeStarted.promise;

    const closeListener = electronMockState.windowListeners.get('close')![0];
    const preventDuringWrite = vi.fn();
    closeListener({ preventDefault: preventDuringWrite });
    expect(preventDuringWrite).toHaveBeenCalledTimes(1);
    expect(electronMockState.appQuitSpy).not.toHaveBeenCalled();

    releaseWrite.resolve();
    await submitPromise;
    await new Promise((r) => setImmediate(r));

    expect(writeContract).toHaveBeenCalledTimes(1);
    const parsed = await readInstallerContract(handshakeFile);
    expect(parsed.result.action).toBe('continue');
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

    const preventAfterDone = vi.fn();
    closeListener({ preventDefault: preventAfterDone });
    expect(preventAfterDone).not.toHaveBeenCalled();
  });

  it('coalesces in-flight submit with racing close (rejecting), logs once sanitized, and quits once without looping', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const { tempDir, handshakeFile, localeDir } = await createTempEnv();
      const writeStarted = createDeferred<void>();
      const releaseWrite = createDeferred<void>();
      const writeContract = vi.fn<typeof writeInstallerContract>(async () => {
        writeStarted.resolve();
        await releaseWrite.promise;
      });

      await createInstallerShellRuntime({
        argv: ['--installer-handshake', handshakeFile],
        localeDirs: [localeDir],
        baseDir: tempDir,
        writeContract,
      });

      const submitPromise = electronMockState.ipcMainHandlers.get('installer-shell:submit')!(
        { senderFrame: electronMockState.mainFrame },
        { installDir: 'C:\\Games\\CoalescedErr', locale: 'en', deleteSetupFile: true }
      );
      await writeStarted.promise;

      const closeListener = electronMockState.windowListeners.get('close')![0];
      closeListener({ preventDefault: vi.fn() });

      releaseWrite.reject(new Error('EIO at C:\\Users\\alice\\AppData\\handshake.ini'));
      await expect(submitPromise).rejects.toThrow('EIO');
      await new Promise((r) => setImmediate(r));

      expect(unhandled).toHaveLength(0);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(errorSpy.mock.calls[0])).toContain('<USER_DIR>');
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('alice');
      expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

      const preventFollowUp = vi.fn();
      closeListener({ preventDefault: preventFollowUp });
      expect(preventFollowUp).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('coalesces concurrent submit and cancel IPC calls onto one write and one quit', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    const writeStarted = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    const writeContract = vi.fn<typeof writeInstallerContract>(async (filePath, sections) => {
      writeStarted.resolve();
      await releaseWrite.promise;
      await writeInstallerContract(filePath, sections);
    });

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
      writeContract,
    });

    const authEvent = { senderFrame: electronMockState.mainFrame };
    const submitPromise = electronMockState.ipcMainHandlers.get('installer-shell:submit')!(
      authEvent,
      { installDir: 'C:\\Games\\Concurrent', locale: 'en', deleteSetupFile: true }
    );
    await writeStarted.promise;

    const cancelPromise = electronMockState.ipcMainHandlers.get('installer-shell:cancel')!(authEvent);
    releaseWrite.resolve();

    await Promise.all([submitPromise, cancelPromise]);
    await new Promise((r) => setImmediate(r));

    expect(writeContract).toHaveBeenCalledTimes(1);
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
  });

  it('settles on render-process-gone when idle and coalesces with in-flight submit', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // (i) Idle crash
    {
      const { tempDir, handshakeFile, localeDir } = await createTempEnv();
      const quitCalled = createDeferred<void>();
      electronMockState.appQuitSpy.mockImplementationOnce(() => {
        quitCalled.resolve();
      });

      await createInstallerShellRuntime({
        argv: ['--installer-handshake', handshakeFile],
        localeDirs: [localeDir],
        baseDir: tempDir,
      });

      const crashListener = electronMockState.webContentsListeners.get('render-process-gone')![0];
      crashListener({}, { reason: 'crashed', exitCode: 1 });
      await quitCalled.promise;
      await new Promise((r) => setImmediate(r));

      expect(errorSpy).toHaveBeenCalledWith('[INSTALLER-SHELL] renderer process gone:', {
        reason: 'crashed',
        exitCode: 1,
      });
      const parsed = await readInstallerContract(handshakeFile);
      expect(parsed.result.action).toBe('cancel');
      expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

      // Duplicate crash or follow-up close must not re-quit
      crashListener({}, { reason: 'crashed', exitCode: 1 });
      const closeListener = electronMockState.windowListeners.get('close')![0];
      closeListener({ preventDefault: vi.fn() });
      expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
    }

    // (ii) In-flight submit + render-process-gone coalescing
    electronMockState.reset();
    errorSpy.mockClear();
    {
      const { tempDir, handshakeFile, localeDir } = await createTempEnv();
      const writeStarted = createDeferred<void>();
      const releaseWrite = createDeferred<void>();
      const writeContract = vi.fn<typeof writeInstallerContract>(async (filePath, sections) => {
        writeStarted.resolve();
        await releaseWrite.promise;
        await writeInstallerContract(filePath, sections);
      });

      await createInstallerShellRuntime({
        argv: ['--installer-handshake', handshakeFile],
        localeDirs: [localeDir],
        baseDir: tempDir,
        writeContract,
      });

      const submitPromise = electronMockState.ipcMainHandlers.get('installer-shell:submit')!(
        { senderFrame: electronMockState.mainFrame },
        { installDir: 'C:\\Games\\CrashCoalesce', locale: 'en', deleteSetupFile: true }
      );
      await writeStarted.promise;

      const crashListener = electronMockState.webContentsListeners.get('render-process-gone')![0];
      crashListener({}, { reason: 'crashed', exitCode: 1 });

      releaseWrite.resolve();
      await submitPromise;
      await new Promise((r) => setImmediate(r));
      crashListener({}, { reason: 'crashed', exitCode: 1 });

      expect(writeContract).toHaveBeenCalledTimes(1);
      const parsed = await readInstallerContract(handshakeFile);
      expect(parsed.result.action).toBe('continue');
      expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('settles on mainWindow.loadFile rejection with sanitized log and suppresses ERR_ABORTED during active shutdown', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // (a) Page load failure settles cancel and quits once
      {
        const { tempDir, handshakeFile, localeDir } = await createTempEnv();
        const quitCalled = createDeferred<void>();
        electronMockState.appQuitSpy.mockImplementationOnce(() => {
          quitCalled.resolve();
        });
        electronMockState.loadFileSpy.mockRejectedValueOnce(
          new Error("ERR_FILE_NOT_FOUND (-6) loading 'file:///C:/Users/alice/AppData/Local/Temp/index.html'")
        );

        await createInstallerShellRuntime({
          argv: ['--installer-handshake', handshakeFile],
          localeDirs: [localeDir],
          baseDir: tempDir,
        });

        await quitCalled.promise;
        await new Promise((r) => setImmediate(r));

        expect(unhandled).toHaveLength(0);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toBe('[INSTALLER-SHELL] failed to load installer shell page:');
        expect(JSON.stringify(errorSpy.mock.calls[0])).toContain('<USER_DIR>');
        expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('alice');
        const parsed = await readInstallerContract(handshakeFile);
        expect(parsed.result.action).toBe('cancel');
        expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
      }

      // (b) Active-shutdown ERR_ABORTED (-3) short-circuit
      electronMockState.reset();
      errorSpy.mockClear();
      {
        const { tempDir, handshakeFile, localeDir } = await createTempEnv();
        const quitCalled = createDeferred<void>();
        electronMockState.appQuitSpy.mockImplementationOnce(() => {
          quitCalled.resolve();
        });
        const deferredLoad = createDeferred<void>();
        electronMockState.loadFileSpy.mockReturnValueOnce(deferredLoad.promise);

        await createInstallerShellRuntime({
          argv: ['--installer-handshake', handshakeFile],
          localeDirs: [localeDir],
          baseDir: tempDir,
        });

        const closeListener = electronMockState.windowListeners.get('close')![0];
        closeListener({ preventDefault: vi.fn() });

        deferredLoad.reject(new Error('ERR_ABORTED (-3)'));
        await quitCalled.promise;
        await new Promise((r) => setImmediate(r));

        expect(unhandled).toHaveLength(0);
        expect(
          errorSpy.mock.calls.some(
            ([msg]) => msg === '[INSTALLER-SHELL] failed to load installer shell page:'
          )
        ).toBe(false);
        expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('recovers from transient submit write failure and succeeds on retry', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    let callCount = 0;
    const writeContract = vi.fn<typeof writeInstallerContract>(async (filePath, sections) => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error('EBUSY');
      }
      await writeInstallerContract(filePath, sections);
    });

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
      writeContract,
    });

    const submitHandler = electronMockState.ipcMainHandlers.get('installer-shell:submit')!;
    const authEvent = { senderFrame: electronMockState.mainFrame };
    await expect(
      submitHandler(authEvent, { installDir: 'C:\\Games\\Retry', locale: 'en', deleteSetupFile: true })
    ).rejects.toThrow('EBUSY');
    expect(electronMockState.appQuitSpy).not.toHaveBeenCalled();

    await expect(
      submitHandler(authEvent, { installDir: 'C:\\Games\\Retry', locale: 'en', deleteSetupFile: false })
    ).resolves.toEqual({ ok: true });
    expect(writeContract).toHaveBeenCalledTimes(2);
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);

    const parsed = await readInstallerContract(handshakeFile);
    expect({ ...parsed.result }).toEqual({
      action: 'continue',
      installDir: 'C:\\Games\\Retry',
      locale: 'en',
      deleteSetupFile: 'false',
    });
  });

  it('verifies runtime preload.ts -> main.ts 4-channel IPC parity and single quit across submit -> cancel', async () => {
    const { tempDir, handshakeFile, localeDir } = await createTempEnv();
    electronMockState.showOpenDialogSpy.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['C:\\Games\\Picked'],
    });

    await createInstallerShellRuntime({
      argv: ['--installer-handshake', handshakeFile],
      localeDirs: [localeDir],
      baseDir: tempDir,
    });

    vi.resetModules();
    await import('./preload');

    const api = electronMockState.exposedApis.get('installerShellAPI') as InstallerShellAPI | undefined;
    expect(api).toBeDefined();

    const bootstrap = await api!.getBootstrap();
    expect(bootstrap.defaultInstallDir).toBe('C:\\Games\\YumeShelf');
    expect(bootstrap.localeCode).toBe('en');

    const pickRes = await api!.pickInstallDir('C:\\Games\\YumeShelf');
    expect(pickRes).toEqual({ canceled: false, path: 'C:\\Games\\Picked' });

    const submitRes = await api!.submit({
      installDir: 'C:\\Games\\Picked',
      locale: 'en',
      deleteSetupFile: true,
    });
    expect(submitRes).toEqual({ ok: true });

    const cancelRes = await api!.cancel();
    expect(cancelRes).toEqual({ ok: true });
    expect(electronMockState.appQuitSpy).toHaveBeenCalledTimes(1);
  });
});
