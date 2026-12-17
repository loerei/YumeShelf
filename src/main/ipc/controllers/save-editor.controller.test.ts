import { afterEach, describe, it, expect, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as path from 'path';

vi.mock('electron', () => ({
    app: undefined,
    BrowserWindow: undefined,
    dialog: undefined,
    shell: undefined,
}));

import { SaveCodecError, YumeEngine } from '@yumeshelf/engine';
import { TranslationError } from '@yumeshelf/translator';
import { parseTranslationIpcError } from '../../../shared/translation-error-wire';
import { SaveEditorIpcController } from './save-editor.controller';
import { createSaveEditorService } from '../../save-editor/index';

describe('SaveEditorIpcController & SaveEditorService (Manual Save Folder Selection)', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    function createIpcHarness(customOverrides: Record<string, any> = {}) {
        const handlers = new Map<string, (...args: any[]) => any>();
        const listeners = new Map<string, (...args: any[]) => any>();
        const appListeners = new Map<string, (...args: any[]) => any>();

        const mockIpcMain: any = {
            handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
                handlers.set(channel, handler);
            }),
            on: vi.fn((channel: string, listener: (...args: any[]) => any) => {
                listeners.set(channel, listener);
            }),
        };

        const mockApp: any = {
            on: vi.fn((event: string, listener: (...args: any[]) => any) => {
                appListeners.set(event, listener);
            }),
            emit: (event: string, ...args: any[]) => {
                appListeners.get(event)?.(...args);
            },
        };

        const mockLibraryState: any = {
            getGameRecord: vi.fn(async (key: string) => {
                if (key === 'valid-game') {
                    return { name: 'Valid Game', exePath: 'C:\\Games\\Valid\\game.exe', saveFolderOverride: undefined };
                }
                if (key === 'missing-override-game') {
                    return { name: 'Missing Game', exePath: 'C:\\Games\\Missing\\game.exe', saveFolderOverride: 'C:\\Missing\\Save' };
                }
                return null;
            }),
            setSaveFolderOverride: vi.fn(async (key: string, folder: string) => {
                if (key === 'valid-game') {
                    return { ok: true, saveFolderOverride: folder || null };
                }
                return null;
            }),
        };

        const mockSaveFolderResolver: any = {
            resolveSaveFolder: vi.fn(async (exePath: string, override?: string) => {
                if (override === 'C:\\Missing\\Save') {
                    return { path: 'C:\\Missing\\Save', engine: 'user-override', confidence: 'none', source: 'override', overrideMissing: true };
                }
                return { path: 'C:\\Games\\Valid\\savedata', engine: 'rpg-mv-mz', confidence: 'high', source: 'deterministic' };
            }),
        };

        const mockShell: any = {
            openPath: vi.fn(async (_p: string) => ''),
            openExternal: vi.fn(async (_url: string) => {}),
        };

        const mockDialog: any = {
            showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['C:\\Selected\\SaveFolder'] })),
            showMessageBox: vi.fn(async () => ({ response: 1 })),
        };

        const winListeners = new Map<string, (...args: any[]) => any>();
        const webContentsListeners = new Map<string, (...args: any[]) => any>();
        let windowOpenHandler: ((details: { url: string }) => any) | null = null;

        const mockWindowInstance: any = {
            id: 1,
            isDestroyed: vi.fn(() => false),
            isMinimized: vi.fn(() => false),
            restore: vi.fn(),
            focus: vi.fn(),
            destroy: vi.fn(),
            removeMenu: vi.fn(),
            setMenuBarVisibility: vi.fn(),
            loadFile: vi.fn(async () => {}),
            loadURL: vi.fn(async () => {}),
            on: vi.fn((event: string, cb: (...args: any[]) => void) => {
                winListeners.set(event, cb);
            }),
            emit: (event: string, ...args: any[]) => {
                winListeners.get(event)?.(...args);
            },
            webContents: {
                on: vi.fn((event: string, cb: (...args: any[]) => void) => {
                    webContentsListeners.set(event, cb);
                }),
                emit: (event: string, ...args: any[]) => {
                    webContentsListeners.get(event)?.(...args);
                },
                setWindowOpenHandler: vi.fn((cb: (details: { url: string }) => any) => {
                    windowOpenHandler = cb;
                }),
                getWindowOpenHandler: () => windowOpenHandler,
            },
        };

        const mockBrowserWindow: any = vi.fn(function () { return mockWindowInstance; });
        mockBrowserWindow.fromWebContents = vi.fn(() => mockWindowInstance);
        mockBrowserWindow.getFocusedWindow = vi.fn(() => mockWindowInstance);

        const options: any = {
            app: mockApp,
            ipcMain: mockIpcMain,
            libraryState: mockLibraryState,
            saveFolderResolver: mockSaveFolderResolver,
            saveEditorService: {},
            paths: {
                preloadPath: 'preload.js',
                mainWindowIconPath: 'icon.png',
                saveEditorHtmlPath: path.join('D:', 'Projects', 'YumeShelf', 'dist', 'renderer', 'save-editor.html'),
            },
            shell: mockShell,
            dialog: mockDialog,
            browserWindow: mockBrowserWindow,
            ...customOverrides,
        };

        const controller = new SaveEditorIpcController(options);
        controller.registerHandlers();

        return {
            controller,
            handlers,
            listeners,
            mockApp,
            mockIpcMain,
            mockLibraryState,
            mockSaveFolderResolver,
            mockShell,
            mockDialog,
            mockBrowserWindow,
            mockWindowInstance,
        };
    }

    describe('save-folder:open', () => {
        it('returns ok: true with normalized native path on success', async () => {
            const { handlers, mockShell } = createIpcHarness();
            const handler = handlers.get('save-folder:open')!;
            expect(handler).toBeDefined();

            const res = await handler({}, 'valid-game');
            expect(res).toEqual({
                ok: true,
                path: path.normalize('C:\\Games\\Valid\\savedata'),
            });
            expect(mockShell.openPath).toHaveBeenCalledWith(path.normalize('C:\\Games\\Valid\\savedata'));
        });

        it('returns error: no-record when game record is missing or has no exePath', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-folder:open')!;

            const resUnknown = await handler({}, 'unknown-game');
            expect(resUnknown).toEqual({ ok: false, error: 'no-record' });
        });

        it('returns error: override-missing when override is configured but missing on disk', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-folder:open')!;

            const res = await handler({}, 'missing-override-game');
            expect(res).toEqual({ ok: false, error: 'override-missing' });
        });

        it('returns shell error message when shell.openPath fails', async () => {
            const { handlers, mockShell } = createIpcHarness();
            mockShell.openPath.mockResolvedValueOnce('Failed to open directory');
            const handler = handlers.get('save-folder:open')!;

            const res = await handler({}, 'valid-game');
            expect(res).toEqual({ ok: false, error: 'Failed to open directory' });
        });

        it('returns error: no-shell when shell or shell.openPath is missing', async () => {
            const { handlers } = createIpcHarness({ shell: {} });
            const handler = handlers.get('save-folder:open')!;

            const res = await handler({}, 'valid-game');
            expect(res).toEqual({ ok: false, error: 'no-shell' });
        });

        it('returns error: invalid-payload on prototype pollution keys or empty gameKey', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-folder:open')!;

            for (const badKey of [
                '__proto__',
                'constructor',
                'prototype',
                '../evil',
                'a/../b',
                'a/__proto__',
                'a\\b',
                '/abs',
                'a/',
                'a//b',
                '',
                '   ',
                null,
                undefined,
                123 as any,
            ]) {
                const res = await handler({}, badKey);
                expect(res).toEqual({ ok: false, error: 'invalid-payload' });
            }
            expect(await handler({}, 'Parent/Game')).toEqual({ ok: false, error: 'no-record' });
        });
    });

    describe('save-editor:select-directory', () => {
        it('returns folderPath when user selects a directory', async () => {
            const { handlers, mockDialog } = createIpcHarness();
            const handler = handlers.get('save-editor:select-directory')!;

            const res = await handler({});
            expect(res).toEqual({ canceled: false, folderPath: 'C:\\Selected\\SaveFolder' });
            expect(mockDialog.showOpenDialog).toHaveBeenCalled();
        });

        it('returns canceled: true when user cancels dialog or no path selected', async () => {
            const { handlers, mockDialog } = createIpcHarness();
            mockDialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
            const handler = handlers.get('save-editor:select-directory')!;

            const res = await handler({});
            expect(res).toEqual({ canceled: true, folderPath: null });
        });

        it('returns canceled: true without throwing when dialog throws or is missing', async () => {
            const { handlers, mockDialog } = createIpcHarness();
            mockDialog.showOpenDialog.mockRejectedValueOnce(new Error('Dialog crashed'));
            const handler = handlers.get('save-editor:select-directory')!;

            const res = await handler({});
            expect(res).toEqual({ canceled: true, folderPath: null });

            const { handlers: noDialogHandlers } = createIpcHarness({ dialog: null });
            const noDialogHandler = noDialogHandlers.get('save-editor:select-directory')!;
            const noDialogRes = await noDialogHandler({});
            expect(noDialogRes).toEqual({ canceled: true, folderPath: null });
        });

        it('falls back to getFocusedWindow when fromWebContents returns null, and windowless when both null', async () => {
            const focusedWin = { id: 2 };
            const mockBrowserWindow = {
                fromWebContents: vi.fn(() => null),
                getFocusedWindow: vi.fn(() => focusedWin),
            };
            const mockDialog = {
                showOpenDialog: vi.fn(async (_winOrOpts: any) => ({ canceled: false, filePaths: ['C:\\Focused\\SaveFolder'] })),
            };
            const { handlers } = createIpcHarness({ browserWindow: mockBrowserWindow, dialog: mockDialog });
            const handler = handlers.get('save-editor:select-directory')!;

            const res = await handler({});
            expect(res).toEqual({ canceled: false, folderPath: 'C:\\Focused\\SaveFolder' });
            expect(mockDialog.showOpenDialog).toHaveBeenCalledWith(focusedWin, expect.anything());

            // When both are null, it calls showOpenDialog without window parameter
            mockBrowserWindow.getFocusedWindow.mockReturnValueOnce(null as any);
            await handler({});
            expect(mockDialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ properties: ['openDirectory'] }));
        });
    });

    describe('save-editor:open-window lifecycle, diagnostics, and security', () => {
        it('logs warning and does not crash when BrowserWindowConstructor is not available', () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const { listeners } = createIpcHarness({ browserWindow: null });
                const listener = listeners.get('save-editor:open-window');
                expect(listener).toBeDefined();
                expect(() => listener!({}, 'valid-game')).not.toThrow();
                expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('BrowserWindowConstructor is not available'));
            } finally {
                warnSpy.mockRestore();
            }
        });

        it('validates gameKey ingress, configures sandbox: true, reuses/restores existing window, and cleans up on closed', () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { listeners, mockBrowserWindow, mockWindowInstance } = createIpcHarness();
            const listener = listeners.get('save-editor:open-window')!;

            listener({}, '');
            listener({}, '   ');
            listener({}, null);
            listener({}, '../evil');
            listener({}, 'a\\b');
            listener({}, 'a/__proto__');
            expect(mockBrowserWindow).not.toHaveBeenCalled();

            listener({}, 'valid-game');
            expect(mockBrowserWindow).toHaveBeenCalledTimes(1);
            expect(mockBrowserWindow).toHaveBeenCalledWith(
                expect.objectContaining({
                    webPreferences: expect.objectContaining({
                        sandbox: true,
                        contextIsolation: true,
                        nodeIntegration: false,
                    }),
                })
            );

            mockWindowInstance.isMinimized.mockReturnValueOnce(true);
            listener({}, 'valid-game');
            expect(mockBrowserWindow).toHaveBeenCalledTimes(1);
            expect(mockWindowInstance.restore).toHaveBeenCalledTimes(1);
            expect(mockWindowInstance.focus).toHaveBeenCalledTimes(1);

            mockWindowInstance.emit('closed');
            listener({}, 'valid-game');
            expect(mockBrowserWindow).toHaveBeenCalledTimes(2);
            warnSpy.mockRestore();
        });

        it('buffers sanitized console-message entries and filters getLogEntries via sanitized gameKey', () => {
            const { controller, listeners, mockWindowInstance } = createIpcHarness({ diagnosticBufferCapacity: 3 });
            const listener = listeners.get('save-editor:open-window')!;

            listener({}, 'C:/Users/alice/game-1');
            mockWindowInstance.webContents.emit(
                'console-message',
                {
                    sender: { isDestroyed: () => false },
                    level: 'warning',
                    message: 'Loaded C:\\Users\\alice\\save.dat'
                }
            );
            controller.getLogBuffer('C:/Users/alice/game-1').push('[2026-01-01T00:00:00.000Z][level:info][<USER_DIR>/game-2] Other game entry');

            const buf = controller.getLogBuffer('C:/Users/alice/game-1');
            expect(buf.toArray()).toHaveLength(2);
            expect(buf.toArray()[0]).toContain('[level:warning]');
            expect(buf.toArray()[0]).toContain('<USER_DIR>\\save.dat');
            expect(buf.toArray()[0]).not.toContain('alice');

            const filtered = controller.getLogEntries('C:/Users/alice/game-1');
            expect(filtered).toHaveLength(1);
            expect(filtered[0]).toContain('<USER_DIR>/game-1');
            expect(filtered[0]).not.toContain('game-2');
        });

        it('handles render-process-gone crash recovery dialog (reopen on 0, close on 1, suppress on clean-exit / isQuitting)', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const { listeners, mockApp, mockBrowserWindow, mockDialog, mockWindowInstance } = createIpcHarness();
            const listener = listeners.get('save-editor:open-window')!;

            listener({}, 'valid-game');
            expect(mockBrowserWindow).toHaveBeenCalledTimes(1);

            // Reopen when user chooses 0
            mockDialog.showMessageBox.mockResolvedValueOnce({ response: 0 });
            await mockWindowInstance.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
            expect(mockDialog.showMessageBox).toHaveBeenCalledTimes(1);
            expect(mockBrowserWindow).toHaveBeenCalledTimes(2);

            // Clean exit suppresses dialog
            mockDialog.showMessageBox.mockClear();
            await mockWindowInstance.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
            expect(mockDialog.showMessageBox).not.toHaveBeenCalled();

            // isQuitting suppresses dialog
            listener({}, 'valid-game');
            mockApp.emit('before-quit');
            await mockWindowInstance.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 });
            expect(mockDialog.showMessageBox).not.toHaveBeenCalled();
        });

        it('enforces setWindowOpenHandler and will-navigate containment in dev and Windows case-insensitive prod', () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            vi.stubEnv('VITE_DEV_SERVER_URL', 'http://localhost:5173');
            const { listeners, mockShell, mockWindowInstance } = createIpcHarness({ platform: 'win32' });
            const listener = listeners.get('save-editor:open-window')!;

            listener({}, 'valid-game');
            expect(mockWindowInstance.loadURL).toHaveBeenCalledWith(
                'http://localhost:5173/save-editor.html?gameKey=valid-game'
            );

            const openHandler = mockWindowInstance.webContents.getWindowOpenHandler()!;
            expect(openHandler({ url: 'https://example.com' })).toEqual({ action: 'deny' });
            expect(mockShell.openExternal).toHaveBeenCalledWith('https://example.com/');

            // Dev origin allowed
            const devEvt = { preventDefault: vi.fn() };
            mockWindowInstance.webContents.emit('will-navigate', devEvt, 'http://localhost:5173/other');
            expect(devEvt.preventDefault).not.toHaveBeenCalled();

            // Case-insensitive Windows file path allowed
            const winFileEvt = { preventDefault: vi.fn() };
            mockWindowInstance.webContents.emit(
                'will-navigate',
                winFileEvt,
                'file:///d:/projects/yumeshelf/dist/renderer/save-editor.html?gameKey=valid-game'
            );
            expect(winFileEvt.preventDefault).not.toHaveBeenCalled();

            // Sibling directory traversal blocked
            const siblingEvt = { preventDefault: vi.fn() };
            mockWindowInstance.webContents.emit(
                'will-navigate',
                siblingEvt,
                'file:///D:/Projects/YumeShelf/dist/renderer-evil/save-editor.html'
            );
            expect(siblingEvt.preventDefault).toHaveBeenCalledTimes(1);
            warnSpy.mockRestore();
        });
    });

    describe('set-save-folder-override & save-editor:set-save-folder-override', () => {
        it('is registered under both channels', () => {
            const { handlers } = createIpcHarness();
            expect(handlers.has('set-save-folder-override')).toBe(true);
            expect(handlers.has('save-editor:set-save-folder-override')).toBe(true);
        });

        it('sets valid absolute folder path successfully', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const validAbsolute = path.resolve(process.cwd(), 'custom_save');
            const res = await handler({}, { gameKey: 'valid-game', folderPath: validAbsolute });
            expect(res).toEqual({ ok: true, saveFolderOverride: validAbsolute });
        });

        it('clears override when folderPath is empty string, whitespace, or null', async () => {
            const { handlers, mockLibraryState } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const resEmpty = await handler({}, { gameKey: 'valid-game', folderPath: '' });
            expect(resEmpty).toEqual({ ok: true, saveFolderOverride: null });

            const resWhitespace = await handler({}, { gameKey: 'valid-game', folderPath: '   ' });
            expect(resWhitespace).toEqual({ ok: true, saveFolderOverride: null });

            const resNull = await handler({}, { gameKey: 'valid-game', folderPath: null });
            expect(resNull).toEqual({ ok: true, saveFolderOverride: null });
            expect(mockLibraryState.setSaveFolderOverride).toHaveBeenLastCalledWith('valid-game', '');
        });

        it('sanitizes null bytes (\0 or %00) without throwing', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const withNullByte = path.resolve(process.cwd(), 'save\0%00folder');
            const expectedResolved = path.resolve(process.cwd(), 'savefolder');
            const res = await handler({}, { gameKey: 'valid-game', folderPath: withNullByte });
            expect(res).toEqual({ ok: true, saveFolderOverride: expectedResolved });
        });

        it('accepts Windows drive paths on all platforms without mangling', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const res = await handler({}, { gameKey: 'valid-game', folderPath: 'C:\\Games\\Valid\\save' });
            expect(res).toEqual({ ok: true, saveFolderOverride: 'C:\\Games\\Valid\\save' });
        });

        it('rejects prototype pollution keys in gameKey', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const safePath = path.resolve(process.cwd(), 'valid_save');
            for (const badKey of [
                '__proto__',
                'constructor',
                'prototype',
                '../evil',
                'a/../b',
                'a/__proto__',
                'a\\b',
                '',
                '   ',
                null,
                undefined,
            ]) {
                const res = await handler({}, { gameKey: badKey, folderPath: safePath });
                expect(res).toEqual({ ok: false, error: 'invalid-payload' });
            }
        });

        it('rejects non-string/non-null or missing folderPath with invalid-payload', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            for (const badPath of [undefined, 123, true, {}, []]) {
                const res = await handler({}, { gameKey: 'valid-game', folderPath: badPath });
                expect(res).toEqual({ ok: false, error: 'invalid-payload' });
            }
        });

        it('rejects UNC network paths and mixed slash variants with invalid-payload', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const uncPaths = [
                '\\\\server\\share\\saves',
                '//server/share/saves',
                '\\/server/share/saves',
                '/\\server/share/saves',
            ];

            for (const unc of uncPaths) {
                const res = await handler({}, { gameKey: 'valid-game', folderPath: unc });
                expect(res).toEqual({ ok: false, error: 'invalid-payload' });
            }
        });

        it('rejects relative paths with invalid-payload', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const res = await handler({}, { gameKey: 'valid-game', folderPath: './relative/path' });
            expect(res).toEqual({ ok: false, error: 'invalid-payload' });
        });

        it('returns error: game-not-found when database record is missing', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:set-save-folder-override')!;

            const testPath = path.resolve(process.cwd(), 'valid_save');
            const res = await handler({}, { gameKey: 'nonexistent-game', folderPath: testPath });
            expect(res).toEqual({ ok: false, error: 'game-not-found' });
        });
    });

    describe('SaveEditorService.listSaveFiles shielding', () => {
        it('immediately returns [] when saveFolderResolver returns overrideMissing: true', async () => {
            const mockLibraryState = {
                getGameRecord: vi.fn(async () => ({
                    name: 'Missing Save Game',
                    exePath: 'C:\\Games\\Missing\\game.exe',
                    saveFolderOverride: 'C:\\Missing\\Save',
                })),
            };

            const mockSaveFolderResolver = {
                resolveSaveFolder: vi.fn(async () => ({
                    path: 'C:\\Missing\\Save',
                    engine: 'user-override' as const,
                    confidence: 'none' as const,
                    source: 'override' as const,
                    overrideMissing: true,
                })),
            };

            const service = createSaveEditorService({
                libraryState: mockLibraryState,
                saveFolderResolver: mockSaveFolderResolver,
            });

            const files = await service.listSaveFiles('missing-game');
            expect(files).toEqual([]);
        });
    });

    describe('save-editor:load-data and save-editor:write-data options sanitization & contracted envelopes', () => {
        it('strips legacy data/metadata envelopes from save-editor:load-data to return strictly NormalizedSaveDto and sanitizes options', async () => {
            const mockNormalizedDto = {
                gameKey: 'valid-game',
                fileName: 'saveSlot1.json',
                strategy: 'tinc-double-aes-json',
                tabs: [{ id: 'variables', label: 'Variables', count: 1 }],
                fields: [{ id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 500, type: 'number' }],
            };
            const mockSaveEditorService = {
                loadSaveData: vi.fn(async (_gameKey: string, _fileName: string, _options?: Record<string, unknown>) => ({
                    ...mockNormalizedDto,
                    data: { gold: 500, _userMappings: [] },
                    metadata: { variables: ['Gold'], switches: [] },
                })),
                writeSaveData: vi.fn(async (_gameKey: string, _fileName: string, _data: unknown, _options?: Record<string, unknown>) => ({ ok: true })),
            };
            const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
            const handler = handlers.get('save-editor:load-data')!;
            expect(handler).toBeDefined();

            const maliciousOptions = {
                outerKey: 'testOuterKey',
                outerIv: 'testOuterIv',
                innerKey: 'testInnerKey',
                innerIv: 'testInnerIv',
                rawPlaintextFields: ['data_custom'],
                disallowedField: 'shouldBeStripped',
                __proto__: { evil: true },
                constructor: 'corrupt',
                prototype: 'polluted',
            };

            const res = await handler(
                { sender: { isDestroyed: () => false, send: vi.fn() } },
                {
                    gameKey: 'valid-game',
                    fileName: 'saveSlot1.json',
                    earlyExit: false,
                    stalenessTimeoutMs: 5000,
                    options: maliciousOptions,
                }
            );

            expect(res).toEqual(mockNormalizedDto);
            expect('data' in res).toBe(false);
            expect('metadata' in res).toBe(false);

            expect(mockSaveEditorService.loadSaveData).toHaveBeenCalledTimes(1);
            const callArgs = mockSaveEditorService.loadSaveData.mock.calls[0];
            expect(callArgs[0]).toBe('valid-game');
            expect(callArgs[1]).toBe('saveSlot1.json');
            const passedOptions = callArgs[2] as any;
            expect(passedOptions.outerKey).toBe('testOuterKey');
            expect(passedOptions.outerIv).toBe('testOuterIv');
            expect(passedOptions.innerKey).toBe('testInnerKey');
            expect(passedOptions.innerIv).toBe('testInnerIv');
            expect(passedOptions.rawPlaintextFields).toEqual(['data_custom']);
            expect(passedOptions.earlyExit).toBe(false);
            expect(passedOptions.stalenessTimeoutMs).toBe(5000);
            expect(passedOptions.disallowedField).toBeUndefined();
            expect(passedOptions.__proto__?.evil).toBeUndefined();
            expect(passedOptions.constructor).toBe(Object);
            expect(passedOptions.prototype).toBeUndefined();
            expect(typeof passedOptions.onProgress).toBe('function');
            expect(typeof passedOptions.shouldCancel).toBe('function');
        });

        it('sanitizes options, removes prototype pollution, and forwards valid updates to writeSaveData', async () => {
            const mockSaveEditorService: any = {
                loadSaveData: vi.fn(async () => ({})),
                writeSaveData: vi.fn(async () => ({ ok: true })),
            };
            const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
            const handler = handlers.get('save-editor:write-data')!;
            expect(handler).toBeDefined();

            const maliciousOptions = {
                outerKey: 'writeOuterKey',
                innerKey: 'writeInnerKey',
                injectedEvil: 'dropTable',
                __proto__: { hacked: true },
            };

            const res = await handler(
                {},
                {
                    gameKey: 'valid-game',
                    fileName: 'saveSlot1.json',
                    updates: { 'variables:1': 100 },
                    options: maliciousOptions,
                }
            );
            expect(res).toEqual({ ok: true });

            expect(mockSaveEditorService.writeSaveData).toHaveBeenCalledTimes(1);
            const [gameKey, fileName, updates, sanitizedOpts] = mockSaveEditorService.writeSaveData.mock.calls[0];
            expect(gameKey).toBe('valid-game');
            expect(fileName).toBe('saveSlot1.json');
            expect(updates).toEqual({ 'variables:1': 100 });
            expect(sanitizedOpts.outerKey).toBe('writeOuterKey');
            expect(sanitizedOpts.innerKey).toBe('writeInnerKey');
            expect(sanitizedOpts.isUpdates).toBe(true);
            expect(sanitizedOpts.injectedEvil).toBeUndefined();
            expect(sanitizedOpts.__proto__?.hacked).toBeUndefined();
        });

        it('whitelists isUpdates, createBackup, encoding, maxBufferSizeBytes, and allowLargeSaves in ALLOWED_SAVE_OPTIONS and respects autoAllowLargeSaves config', async () => {
            const mockSaveEditorService: any = {
                loadSaveData: vi.fn(async () => ({})),
                writeSaveData: vi.fn(async () => ({ ok: true })),
            };
            const { handlers, mockLibraryState } = createIpcHarness({ saveEditorService: mockSaveEditorService });
            mockLibraryState.resolveLibraryConfig = vi.fn(async () => ({ autoAllowLargeSaves: true }));
            const writeHandler = handlers.get('save-editor:write-data')!;
            const loadHandler = handlers.get('save-editor:load-data')!;

            await loadHandler({}, { gameKey: ' Parent/ Game ', fileName: 'save01.json' });
            expect(mockSaveEditorService.loadSaveData).toHaveBeenCalledWith(
                ' Parent/ Game ',
                'save01.json',
                expect.objectContaining({
                    allowLargeSaves: true,
                    maxBufferSizeBytes: Number.POSITIVE_INFINITY,
                })
            );

            await writeHandler(
                {},
                {
                    gameKey: 'valid-game',
                    fileName: 'save01.json',
                    updates: { 'variables:1': 42 },
                    options: {
                        isUpdates: true,
                        createBackup: true,
                        encoding: 'utf8',
                        maxBufferSizeBytes: 1024 * 1024,
                        allowLargeSaves: false,
                        unknownOpt: 'stripped',
                    },
                }
            );
            const [, , , sanitizedOpts] = mockSaveEditorService.writeSaveData.mock.calls[0];
            expect(sanitizedOpts.maxBufferSizeBytes).toBe(Number.POSITIVE_INFINITY);
            expect(sanitizedOpts.allowLargeSaves).toBe(true);
            expect(sanitizedOpts.unknownOpt).toBeUndefined();
        });

        it('whitelists explicit maxBufferSizeBytes when autoAllowLargeSaves is false', async () => {
            const mockSaveEditorService: any = {
                writeSaveData: vi.fn(async () => ({ ok: true })),
            };
            const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
            const handler = handlers.get('save-editor:write-data')!;

            await handler(
                {},
                {
                    gameKey: 'valid-game',
                    fileName: 'save01.json',
                    updates: { 'variables:1': 42 },
                    options: {
                        isUpdates: true,
                        createBackup: true,
                        encoding: 'utf8',
                        maxBufferSizeBytes: 1024 * 1024,
                        unknownOpt: 'stripped',
                    },
                }
            );

            expect(mockSaveEditorService.writeSaveData).toHaveBeenCalledTimes(1);
            const [, , , sanitizedOpts] = mockSaveEditorService.writeSaveData.mock.calls[0];
            expect(sanitizedOpts.isUpdates).toBe(true);
            expect(sanitizedOpts.createBackup).toBe(true);
            expect(sanitizedOpts.encoding).toBe('utf8');
            expect(sanitizedOpts.maxBufferSizeBytes).toBe(1024 * 1024);
            expect(sanitizedOpts.unknownOpt).toBeUndefined();
        });

        it('strips untrusted renderer-supplied options.dialects on save-editor:load-data and save-editor:write-data', async () => {
            const mockSaveEditorService = {
                loadSaveData: vi.fn(
                    async (_gameKey: string, _fileName: string, _options?: Record<string, unknown>) => ({
                        gameKey: 'valid-game',
                        fileName: 'save01.json',
                        strategy: 'pure-json',
                        tabs: [],
                        fields: [],
                    })
                ),
                writeSaveData: vi.fn(
                    async (
                        _gameKey: string,
                        _fileName: string,
                        _updates: Record<string, unknown>,
                        _options?: Record<string, unknown>
                    ) => ({ ok: true })
                ),
            };
            const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
            const untrustedDialects = [{ id: 'untrusted-renderer-dialect' }];

            await handlers.get('save-editor:load-data')!(
                {},
                { gameKey: 'valid-game', fileName: 'save01.json', options: { allowLargeSaves: false, dialects: untrustedDialects } }
            );
            expect(mockSaveEditorService.loadSaveData).toHaveBeenCalledTimes(1);
            const [, , loadOpts] = mockSaveEditorService.loadSaveData.mock.calls[0];
            expect(loadOpts).toBeDefined();
            expect(Object.hasOwn(loadOpts!, 'dialects')).toBe(false);
            expect(loadOpts!.dialects).toBeUndefined();

            const writeRes = await handlers.get('save-editor:write-data')!(
                {},
                {
                    gameKey: 'valid-game',
                    fileName: 'save01.json',
                    updates: { 'variables:1': 42 },
                    options: { isUpdates: true, createBackup: true, dialects: untrustedDialects },
                }
            );
            expect(writeRes).toEqual({ ok: true });
            expect(mockSaveEditorService.writeSaveData).toHaveBeenCalledTimes(1);
            const [, , , writeOpts] = mockSaveEditorService.writeSaveData.mock.calls[0];
            expect(writeOpts).toBeDefined();
            expect(Object.hasOwn(writeOpts!, 'dialects')).toBe(false);
            expect(writeOpts!.dialects).toBeUndefined();
        });

        it('passes real YumeEngine.extractSaveSchema Fungus field.ids through save-editor:write-data sanitization unstripped', async () => {
            const fungusPayload = {
                saveDate: '2026-04-01',
                savedVariables: [
                    {
                        flowchartName: 'Opening & Dialogue',
                        key: '.constructor',
                        variableType: 'String',
                        stringValue: 'proto-safe',
                    },
                    {
                        flowchartName: 'Opening & Dialogue',
                        key: 'Love',
                        variableType: 'Float',
                        floatValue: 1.5,
                    },
                    {
                        flowchartName: 'Chapter 1: Prologue',
                        key: 'MetHeroine',
                        variableType: 'Boolean',
                        boolValue: false,
                    },
                    {
                        flowchartName: 'Chapter 1: Prologue',
                        key: 'SpawnPos',
                        variableType: 'Vector2',
                        vector2Value: { x: 1, y: 2 },
                    },
                    {
                        flowchartName: 'メイン',
                        key: '好感度',
                        variableType: 'Integer',
                        intValue: 10,
                    },
                ],
                extraVariables: [
                    {
                        flowchartName: 'Main',
                        key: 'BonusFlag',
                        variableType: 'Boolean',
                        boolValue: true,
                    },
                ],
            };

            const dto = YumeEngine.extractSaveSchema('pure-json', fungusPayload, {
                gameKey: 'valid-game',
                fileName: 'fungus-save.json',
            });

            const tabIds = dto.tabs.map((t) => t.id);
            expect(tabIds).toContain('flow_Opening_20_26_20Dialogue');
            expect(tabIds).toContain('flow_Chapter_201_3A_20Prologue');
            expect(tabIds).toContain('flow__E3_83_A1_E3_82_A4_E3_83_B3');
            expect(tabIds).toContain('flow_extraVariables-Main');

            const tabLabelById = new Map(dto.tabs.map((t) => [t.id, t.label]));
            expect(tabLabelById.get('flow_Opening_20_26_20Dialogue')).toBe('Opening & Dialogue');
            expect(tabLabelById.get('flow_Chapter_201_3A_20Prologue')).toBe('Chapter 1: Prologue');
            expect(tabLabelById.get('flow__E3_83_A1_E3_82_A4_E3_83_B3')).toBe('メイン');
            expect(tabLabelById.get('flow_extraVariables-Main')).toBe('extraVariables / Main');

            const expectedFieldCount = 8;
            expect(dto.fields).toHaveLength(expectedFieldCount);
            expect(
                dto.fields.some(
                    (f) => f.tabId === 'flow_Opening_20_26_20Dialogue' && f.label === '.constructor'
                )
            ).toBe(true);

            const updates: Record<string, string | number | boolean> = {};
            for (const field of dto.fields) {
                if (field.type === 'boolean') {
                    updates[field.id] = !Boolean(field.value);
                } else if (field.type === 'number') {
                    updates[field.id] = Number(field.value) + 1;
                } else {
                    updates[field.id] = `${String(field.value)}_edited`;
                }
            }

            const mockSaveEditorService = {
                writeSaveData: vi.fn(
                    async (
                        _gameKey: string,
                        _fileName: string,
                        _updates: Record<string, unknown>,
                        _options?: Record<string, unknown>
                    ) => ({ ok: true })
                ),
            };
            const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
            const writeHandler = handlers.get('save-editor:write-data')!;

            const res = await writeHandler(
                {},
                {
                    gameKey: 'valid-game',
                    fileName: 'fungus-save.json',
                    updates,
                    options: { isUpdates: true, createBackup: true },
                }
            );

            expect(res).toEqual({ ok: true });
            expect(mockSaveEditorService.writeSaveData).toHaveBeenCalledTimes(1);
            const [forwardedGameKey, forwardedFileName, forwardedUpdates] =
                mockSaveEditorService.writeSaveData.mock.calls[0];
            expect(forwardedGameKey).toBe('valid-game');
            expect(forwardedFileName).toBe('fungus-save.json');
            expect(Object.getPrototypeOf(forwardedUpdates)).toBeNull();
            expect(Object.keys(forwardedUpdates)).toHaveLength(expectedFieldCount);
            expect(forwardedUpdates).toEqual(updates);
        });
    });

    describe('Channel-differentiated ingress validation, dual-envelope bridge, and error sanitization', () => {
        const BAD_FILENAMES = [
            '__proto__',
            'constructor',
            'prototype',
            '../evil.json',
            'sub/save.json',
            'sub\\save.json',
            'CON',
            'PRN.txt',
            'AUX',
            'NUL',
            'COM1',
            'LPT9.sav',
            'save.json:ads',
            'save\x00.json',
            'save\x07.json',
            'save.json.',
            'save.json ',
            '',
        ];

        it('save-editor:load-data throws invalid-payload on malformed gameKey or unsafe fileName and sanitizes service errors', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const mockSaveEditorService = {
                    loadSaveData: vi.fn(async () => {
                        const err = new Error('ENOENT: C:\\Users\\John Doe\\AppData\\Local\\Saves\\save01.json missing');
                        err.stack = 'Error: ENOENT\n    at C:\\Users\\John Doe\\app\\main.js:10:5';
                        throw err;
                    }),
                };
                const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
                const handler = handlers.get('save-editor:load-data')!;

                for (const badKey of [
                    '',
                    '  ',
                    '__proto__',
                    'constructor',
                    'prototype',
                    '../evil',
                    'a/../b',
                    './a',
                    '/abs',
                    'a/',
                    'a//b',
                    'a\\b',
                    'a/__proto__',
                    'a/constructor',
                    'a\0b',
                    null,
                ]) {
                    await expect(handler({}, { gameKey: badKey, fileName: 'save01.json' })).rejects.toThrow('invalid-payload');
                }
                for (const badFile of BAD_FILENAMES) {
                    await expect(handler({}, { gameKey: 'valid-game', fileName: badFile })).rejects.toThrow('invalid-payload');
                }
                expect(mockSaveEditorService.loadSaveData).not.toHaveBeenCalled();

                await expect(handler({}, { gameKey: 'Parent/Game', fileName: 'save01.json' })).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });

                await expect(handler({}, { gameKey: 'valid-game', fileName: 'save01.json' })).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });
                expect(errSpy).toHaveBeenCalledWith(
                    '[IPC][save-editor:load-data] Failed to load save file:',
                    expect.objectContaining({
                        gameKey: 'valid-game',
                        fileName: 'save01.json',
                        error: expect.not.stringContaining('John Doe'),
                        stack: expect.not.stringContaining('John Doe'),
                    })
                );
            } finally {
                warnSpy.mockRestore();
                errSpy.mockRestore();
            }
        });

        it('save-editor:list-files throws invalid-payload on malformed gameKey and sanitizes service errors', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const mockSaveEditorService = {
                    listSaveFiles: vi.fn(async () => {
                        throw new Error('EACCES: C:\\Users\\John Doe\\AppData\\Roaming\\Saves denied');
                    }),
                };
                const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
                const handler = handlers.get('save-editor:list-files')!;

                for (const badKey of [
                    '',
                    '  ',
                    '__proto__',
                    'constructor',
                    'prototype',
                    '../evil',
                    'a/../b',
                    './a',
                    '/abs',
                    'a/',
                    'a//b',
                    'a\\b',
                    'a/__proto__',
                    'a/constructor',
                    'a\0b',
                    null,
                    123,
                ]) {
                    await expect(handler({}, badKey)).rejects.toThrow('invalid-payload');
                }
                expect(mockSaveEditorService.listSaveFiles).not.toHaveBeenCalled();

                await expect(handler({}, 'Parent/Game')).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });

                await expect(handler({}, 'valid-game')).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });
                expect(errSpy).toHaveBeenCalledWith(
                    '[IPC][save-editor:list-files] Failed to list save files:',
                    expect.objectContaining({
                        error: expect.not.stringContaining('John Doe'),
                    })
                );
            } finally {
                warnSpy.mockRestore();
                errSpy.mockRestore();
            }
        });

        it('save-editor:cancel-load resolves { cancelled: false } on malformed parameters', async () => {
            const { handlers } = createIpcHarness();
            const handler = handlers.get('save-editor:cancel-load')!;

            expect(await handler({}, null)).toEqual({ cancelled: false });
            expect(await handler({}, { gameKey: '__proto__', fileName: 'save01.json' })).toEqual({ cancelled: false });
            expect(await handler({}, { gameKey: 'valid-game', fileName: '../evil.json' })).toEqual({ cancelled: false });
            expect(await handler({}, { gameKey: 'valid-game', fileName: 'save01.json' })).toEqual({ cancelled: false });
        });

        it('save-editor:rename-file and save-editor:delete-file validate filenames/gameKey and sanitize rethrown errors', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const mockSaveEditorService = {
                    renameSaveFile: vi.fn(async () => {
                        throw new Error('EBUSY: C:\\Users\\John Doe\\Saves\\old.json locked');
                    }),
                    deleteSaveFile: vi.fn(async () => {
                        throw new Error('EPERM: C:\\Users\\John Doe\\Saves\\del.json denied');
                    }),
                };
                const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
                const renameHandler = handlers.get('save-editor:rename-file')!;
                const deleteHandler = handlers.get('save-editor:delete-file')!;

                for (const badFile of BAD_FILENAMES) {
                    expect(await renameHandler({}, { gameKey: 'valid-game', oldFileName: badFile, newFileName: 'ok.json' })).toEqual({
                        ok: false,
                        error: 'invalid-payload',
                    });
                    expect(await renameHandler({}, { gameKey: 'valid-game', oldFileName: 'ok.json', newFileName: badFile })).toEqual({
                        ok: false,
                        error: 'invalid-payload',
                    });
                    expect(await deleteHandler({}, { gameKey: 'valid-game', fileName: badFile })).toEqual({
                        ok: false,
                        error: 'invalid-payload',
                    });
                }
                for (const badKey of ['../evil', 'a/../b', 'a/__proto__', 'a\\b', '/abs', 'a/', 'a//b']) {
                    expect(await renameHandler({}, { gameKey: badKey, oldFileName: 'ok.json', newFileName: 'ok2.json' })).toEqual({
                        ok: false,
                        error: 'invalid-payload',
                    });
                    expect(await deleteHandler({}, { gameKey: badKey, fileName: 'ok.json' })).toEqual({
                        ok: false,
                        error: 'invalid-payload',
                    });
                }
                expect(mockSaveEditorService.renameSaveFile).not.toHaveBeenCalled();
                expect(mockSaveEditorService.deleteSaveFile).not.toHaveBeenCalled();

                await expect(
                    renameHandler({}, { gameKey: 'Parent/Game', oldFileName: 'old.json', newFileName: 'new.json' })
                ).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });

                await expect(
                    renameHandler({}, { gameKey: 'valid-game', oldFileName: 'old.json', newFileName: 'new.json' })
                ).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });

                await expect(deleteHandler({}, { gameKey: 'valid-game', fileName: 'del.json' })).rejects.toSatisfy((e: Error) => {
                    expect(e.message).not.toContain('John Doe');
                    expect(e.message).toContain('<USER_DIR>');
                    return true;
                });
            } finally {
                warnSpy.mockRestore();
                errSpy.mockRestore();
            }
        });

        it('decommissions dead IPC channel save-editor:update-mapping', () => {
            const { handlers } = createIpcHarness();
            expect(handlers.has('save-editor:update-mapping')).toBe(false);
        });

        it('save-editor:write-data enforces mandatory updates, rejects legacy data-only payloads, path traversal, and prototype pollution with { ok: false, error: "invalid-payload" }', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const mockSaveEditorService = {
                    writeSaveData: vi.fn(async () => ({ ok: true })),
                };
                const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
                const handler = handlers.get('save-editor:write-data')!;

                // Missing updates or malformed root payload
                expect(await handler({}, { gameKey: 'valid-game', fileName: 'save01.json' })).toEqual({
                    ok: false,
                    error: 'invalid-payload',
                });
                expect(await handler({}, null)).toEqual({ ok: false, error: 'invalid-payload' });
                expect(await handler({}, [])).toEqual({ ok: false, error: 'invalid-payload' });

                // Legacy data-only payloads must resolve { ok: false, error: 'invalid-payload' }
                expect(
                    await handler({}, { gameKey: 'valid-game', fileName: 'save01.json', data: { gold: 5 } })
                ).toEqual({ ok: false, error: 'invalid-payload' });
                expect(
                    await handler(
                        {},
                        { gameKey: 'valid-game', fileName: 'save01.json', data: { gold: 5 }, options: { isUpdates: true } }
                    )
                ).toEqual({ ok: false, error: 'invalid-payload' });

                // Path traversal & prototype pollution identifiers in gameKey / fileName
                for (const badKey of [
                    '',
                    '  ',
                    '__proto__',
                    'constructor',
                    'prototype',
                    '../evil',
                    'a/../b',
                    './a',
                    '/abs',
                    'a/',
                    'a//b',
                    'a\\b',
                    'a/__proto__',
                    'a/constructor',
                    'a\0b',
                    null,
                ]) {
                    expect(
                        await handler({}, { gameKey: badKey, fileName: 'save01.json', updates: { 'variables:1': 5 } })
                    ).toEqual({ ok: false, error: 'invalid-payload' });
                }

                // Nested relative gameKeys must be accepted by write-data
                expect(
                    await handler({}, { gameKey: 'Parent/Game', fileName: 'save01.json', updates: { 'variables:1': 5 } })
                ).toEqual({ ok: true });
                expect(mockSaveEditorService.writeSaveData).toHaveBeenCalledWith(
                    'Parent/Game',
                    'save01.json',
                    { 'variables:1': 5 },
                    { isUpdates: true }
                );
                mockSaveEditorService.writeSaveData.mockClear();
                for (const badFile of BAD_FILENAMES) {
                    expect(
                        await handler({}, { gameKey: 'valid-game', fileName: badFile, updates: { 'variables:1': 5 } })
                    ).toEqual({ ok: false, error: 'invalid-payload' });
                }

                // Invalid updates type (null, array, primitive)
                for (const badUpdates of [null, [], 'str', 123, true]) {
                    expect(
                        await handler({}, { gameKey: 'valid-game', fileName: 'save01.json', updates: badUpdates })
                    ).toEqual({ ok: false, error: 'invalid-payload' });
                }

                // Envelope/option mismatch
                expect(
                    await handler(
                        {},
                        { gameKey: 'valid-game', fileName: 'save01.json', updates: { 'variables:1': 5 }, options: { isUpdates: false } }
                    )
                ).toEqual({ ok: false, error: 'invalid-payload' });
                expect(mockSaveEditorService.writeSaveData).not.toHaveBeenCalled();

                // Truly empty updates -> safe no-op { ok: true } without calling service
                expect(await handler({}, { gameKey: 'valid-game', fileName: 'save01.json', updates: {} })).toEqual({ ok: true });
                expect(mockSaveEditorService.writeSaveData).not.toHaveBeenCalled();

                // Non-empty updates where all keys are stripped -> { ok: false, error: 'invalid-payload' }
                const allBadUpdates = JSON.parse(
                    '{"__proto__:1":1,"constructor:1":2,"prototype:1":3,"variables:__proto__":4,"variables:a.prototype.b":5,"variables:constructor":6,"badkey":7,"variables:nan":null,"variables:obj":{}}'
                );
                delete allBadUpdates['variables:nan'];
                allBadUpdates['variables:nan'] = Number.NaN;
                expect(
                    await handler({}, { gameKey: 'valid-game', fileName: 'save01.json', updates: allBadUpdates })
                ).toEqual({ ok: false, error: 'invalid-payload' });
                expect(mockSaveEditorService.writeSaveData).not.toHaveBeenCalled();

                // Mixed valid + dangerous updates -> null-prototype dict with only valid scalars
                const mixedUpdates = JSON.parse(
                    '{"__proto__:x":1,"variables:a.__proto__.b":2,"variables:1":99,"switches:2":true,"strings:3":"hero","flags:4":null,"bad:arr":[1]}'
                );
                expect(
                    await handler({}, { gameKey: 'valid-game', fileName: 'save01.json', updates: mixedUpdates })
                ).toEqual({ ok: true });
                expect(mockSaveEditorService.writeSaveData).toHaveBeenCalledTimes(1);
                const [, , forwardedUpdates, forwardedOpts] = mockSaveEditorService.writeSaveData.mock.calls[0] as any[];
                expect(Object.getPrototypeOf(forwardedUpdates)).toBeNull();
                expect(forwardedUpdates).toEqual({
                    'variables:1': 99,
                    'switches:2': true,
                    'strings:3': 'hero',
                    'flags:4': null,
                });
                expect(forwardedOpts.isUpdates).toBe(true);
            } finally {
                warnSpy.mockRestore();
            }
        });

        it('save-editor:write-data preserves EBUSY code and sanitizes paths on updates failure', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const busyErr: any = new Error('EBUSY: resource busy, open C:\\Users\\John Doe\\Saves\\save01.json');
                busyErr.code = 'EBUSY';
                busyErr.stack = 'Error: EBUSY\n    at C:\\Users\\John Doe\\app\\fs.js:1:1';

                const mockSaveEditorService = {
                    writeSaveData: vi.fn(async () => {
                        throw busyErr;
                    }),
                };
                const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
                const handler = handlers.get('save-editor:write-data')!;

                const res = await handler(
                    {},
                    { gameKey: 'valid-game', fileName: 'save01.json', updates: { 'variables:1': 10 } }
                );
                expect(res.ok).toBe(false);
                expect(res.code).toBe('EBUSY');
                expect(res.error).not.toContain('John Doe');
                expect(res.error).toContain('<USER_DIR>');
                expect(errSpy).toHaveBeenCalledWith(
                    '[IPC][save-editor:write-data] Write save data failed:',
                    expect.objectContaining({
                        code: 'EBUSY',
                        error: expect.not.stringContaining('John Doe'),
                        stack: expect.not.stringContaining('John Doe'),
                    })
                );
            } finally {
                errSpy.mockRestore();
                warnSpy.mockRestore();
            }
        });

        it('save-editor:load-translations and save-editor:save-translations validate BCP-47, limits, prototype keys, and sanitize errors', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const mockSaveEditorService = {
                    loadTranslations: vi.fn(async () => ({ 'hero/name': 'Hero' })),
                    saveTranslations: vi.fn(async () => ({ ok: true })),
                };
                const { handlers } = createIpcHarness({ saveEditorService: mockSaveEditorService });
                const loadHandler = handlers.get('save-editor:load-translations')!;
                const saveHandler = handlers.get('save-editor:save-translations')!;

                // Invalid BCP-47 returns {} cleanly with sanitized warn
                expect(await loadHandler({}, 'C:\\Users\\John Doe\\bad')).toEqual({});
                expect(warnSpy).toHaveBeenCalledWith(
                    '[IPC][save-editor:load-translations] Invalid BCP-47 language tag:',
                    expect.objectContaining({ lang: expect.not.stringContaining('John Doe') })
                );
                expect(await loadHandler({}, 'en-US')).toEqual({ 'hero/name': 'Hero' });

                // Empty translations -> { ok: true } without calling service
                expect(await saveHandler({}, { lang: 'en', translations: {} })).toEqual({ ok: true });
                expect(mockSaveEditorService.saveTranslations).not.toHaveBeenCalled();

                // > 10,000 entries rejected
                const huge: Record<string, string> = {};
                for (let i = 0; i < 10001; i++) huge[`k${i}`] = 'v';
                expect(await saveHandler({}, { lang: 'en', translations: huge })).toEqual({
                    ok: false,
                    error: 'invalid-payload',
                });

                // All entries stripped (prototype keys / oversized key or value)
                const allBad = JSON.parse('{"__proto__":"x","constructor":"y"}');
                allBad['k'.repeat(301)] = 'ok';
                allBad['ok'] = 'v'.repeat(4097);
                expect(await saveHandler({}, { lang: 'en', translations: allBad })).toEqual({
                    ok: false,
                    error: 'invalid-payload',
                });

                // Slashes allowed in variable keys
                expect(
                    await saveHandler({}, { lang: 'ja', translations: { 'hero/hp': 'HP', constructor: 'bad' } })
                ).toEqual({ ok: true });
                expect(mockSaveEditorService.saveTranslations).toHaveBeenCalledWith('ja', { 'hero/hp': 'HP' });

                // Service rejection is caught, logged, and sanitized
                mockSaveEditorService.saveTranslations.mockRejectedValueOnce(
                    new Error('EACCES: C:\\Users\\John Doe\\translations.json denied')
                );
                const failRes = await saveHandler({}, { lang: 'ja', translations: { 'hero/hp': 'HP' } });
                expect(failRes.ok).toBe(false);
                expect(failRes.error).not.toContain('John Doe');
                expect(failRes.error).toContain('<USER_DIR>');
                expect(errSpy).toHaveBeenCalledWith(
                    '[IPC][save-editor:save-translations] Save translations failed:',
                    expect.objectContaining({
                        lang: 'ja',
                        error: expect.not.stringContaining('John Doe'),
                    })
                );
            } finally {
                warnSpy.mockRestore();
                errSpy.mockRestore();
            }
        });
    });

    describe('save-editor:translate-batch & save-editor:cancel-translate', () => {
        function createMockOrchestrator(overrides: Record<string, any> = {}) {
            return {
                translateBatch: vi.fn(async (texts: readonly string[]) => {
                    const out: Record<string, string> = {};
                    for (const t of texts) {
                        out[t] = `T:${t}`;
                    }
                    return out;
                }),
                getConfigStatus: vi.fn(async () => ({
                    config: { provider: 'google-gtx' as const },
                    secretStatus: {
                        persistenceMode: 'os-keychain' as const,
                        configured: { azure: false, deepl: false, openai: false },
                    },
                })),
                updateConfig: vi.fn(async (patch: any) => ({
                    config: { provider: patch?.provider ?? 'google-gtx', ...(patch?.openai ? { openai: patch.openai } : {}) },
                    secretStatus: {
                        persistenceMode: 'os-keychain' as const,
                        configured: { azure: false, deepl: false, openai: Boolean(patch?.apiKey) },
                    },
                })),
                testProvider: vi.fn(async () => ({ ok: true as const, latencyMs: 42 })),
                getCacheStats: vi.fn(async () => ({
                    totalEntries: 12,
                    totalBytes: 2048,
                    languages: { ja: { entries: 12, bytes: 2048 } },
                })),
                clearCache: vi.fn(async () => {}),
                flushCache: vi.fn(async () => {}),
                ...overrides,
            };
        }

        function createEventSender() {
            const listeners = new Map<string, Set<(...args: any[]) => void>>();
            let destroyed = false;
            return {
                sender: {
                    isDestroyed: vi.fn(() => destroyed),
                    send: vi.fn(),
                    once: vi.fn((ev: string, fn: (...args: any[]) => void) => {
                        if (!listeners.has(ev)) listeners.set(ev, new Set());
                        listeners.get(ev)!.add(fn);
                    }),
                    removeListener: vi.fn((ev: string, fn: (...args: any[]) => void) => {
                        listeners.get(ev)?.delete(fn);
                    }),
                },
                destroy: () => {
                    destroyed = true;
                    const set = listeners.get('destroyed');
                    if (set) {
                        for (const fn of [...set]) {
                            set.delete(fn);
                            fn();
                        }
                    }
                },
                listenerCount: (ev: string) => listeners.get(ev)?.size ?? 0,
            };
        }

        it('returns {} immediately on empty texts without calling orchestrator', async () => {
            const orchestrator = createMockOrchestrator();
            const { handlers } = createIpcHarness({ saveEditorTranslationOrchestrator: orchestrator });
            const handler = handlers.get('save-editor:translate-batch')!;

            expect(await handler({}, [], 'ja')).toEqual({});
            expect(await handler({}, { texts: [], targetLang: 'ja' })).toEqual({});
            expect(orchestrator.translateBatch).not.toHaveBeenCalled();
        });

        it('validates ingress types, dual-format payloads, BCP-47 targetLang, jobId, and DoS batch bounds', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const orchestrator = createMockOrchestrator();
            const { handlers } = createIpcHarness({ saveEditorTranslationOrchestrator: orchestrator });
            const handler = handlers.get('save-editor:translate-batch')!;

            try {
                for (const bad of [null, 123, 'hello', ['ok', 42]]) {
                    await expect(handler({}, bad, 'ja')).rejects.toThrow('invalid-texts-array');
                }

                for (const badLang of ['', 'english', '123', 'ja/en', null, undefined]) {
                    await expect(handler({}, ['hello'], badLang)).rejects.toThrow('invalid-target-lang');
                }

                // Invalid jobId bounds
                await expect(handler({}, ['hello'], 'ja', { jobId: '' })).rejects.toThrow('invalid-job-id');
                await expect(handler({}, ['hello'], 'ja', { jobId: '   ' })).rejects.toThrow('invalid-job-id');
                await expect(handler({}, ['hello'], 'ja', { jobId: 'j'.repeat(129) })).rejects.toThrow('invalid-job-id');

                // > 10_000 items
                await expect(handler({}, Array.from({ length: 10_001 }, () => 'a'), 'ja')).rejects.toThrow('batch-query-too-large');
                // custom maxBatchSize
                await expect(handler({}, ['a', 'b', 'c'], 'ja', { maxBatchSize: 2 })).rejects.toThrow('batch-query-too-large');
                // single string > 500 chars
                await expect(handler({}, ['x'.repeat(501)], 'ja')).rejects.toThrow('batch-query-too-large');

                expect(orchestrator.translateBatch).not.toHaveBeenCalled();

                // Dual-format object payload works and clamps timeoutMs to <= 600_000
                const res = await handler({}, { texts: ['hello'], targetLang: 'ja', options: { jobId: 'job-1', timeoutMs: 999_999 } });
                expect(res).toEqual({ hello: 'T:hello' });
                expect(orchestrator.translateBatch).toHaveBeenCalledTimes(1);
                expect(orchestrator.translateBatch).toHaveBeenCalledWith(
                    ['hello'],
                    'ja',
                    expect.objectContaining({ timeoutMs: 600_000 })
                );
            } finally {
                warnSpy.mockRestore();
            }
        });

        it('forwards save-editor:translate-progress events and strips DANGEROUS_KEYS from progress and final results', async () => {
            const ev = createEventSender();
            const orchestrator = createMockOrchestrator({
                translateBatch: vi.fn(async (_texts: readonly string[], _lang: string, opts: any) => {
                    opts.onProgress?.({
                        completed: 1,
                        total: 2,
                        status: 'translating',
                        partialTranslations: Object.assign(Object.create(null), {
                            hello: 'こんにちは',
                            __proto__: 'evil',
                            constructor: 'evil',
                            prototype: 'evil',
                        }),
                    });
                    return Object.assign(Object.create(null), {
                        hello: 'こんにちは',
                        __proto__: 'evil',
                        constructor: 'evil',
                        prototype: 'evil',
                    });
                }),
            });

            const { handlers } = createIpcHarness({ saveEditorTranslationOrchestrator: orchestrator });
            const handler = handlers.get('save-editor:translate-batch')!;

            const res = await handler({ sender: ev.sender }, ['hello'], 'ja', { jobId: 'job-prog' });
            expect(res).toEqual({ hello: 'こんにちは' });
            expect(Object.prototype.hasOwnProperty.call(res, '__proto__')).toBe(false);
            expect(Object.prototype.hasOwnProperty.call(res, 'constructor')).toBe(false);
            expect(Object.prototype.hasOwnProperty.call(res, 'prototype')).toBe(false);

            expect(ev.sender.send).toHaveBeenCalledWith(
                'save-editor:translate-progress',
                expect.objectContaining({
                    jobId: 'job-prog',
                    completed: 1,
                    total: 2,
                    status: 'translating',
                    partialTranslations: { hello: 'こんにちは' },
                })
            );
            const sentPartial = ev.sender.send.mock.calls[0][1].partialTranslations;
            expect(Object.prototype.hasOwnProperty.call(sentPartial, '__proto__')).toBe(false);
            expect(Object.prototype.hasOwnProperty.call(sentPartial, 'constructor')).toBe(false);
            expect(Object.prototype.hasOwnProperty.call(sentPartial, 'prototype')).toBe(false);
        });

        it('supports save-editor:cancel-translate, duplicate jobId replacement, window-destroy abort, before-quit abort, and sender cleanup', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            try {
                const signals: AbortSignal[] = [];
                const hangingOrchestrator = createMockOrchestrator({
                    translateBatch: vi.fn((_texts: readonly string[], _lang: string, opts: any) => {
                        const sig: AbortSignal = opts.signal;
                        signals.push(sig);
                        return new Promise<Record<string, string>>((_resolve, reject) => {
                            if (sig.aborted) {
                                reject(new DOMException('Aborted', 'AbortError'));
                                return;
                            }
                            sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
                        });
                    }),
                });

                const { handlers, mockApp } = createIpcHarness({ saveEditorTranslationOrchestrator: hangingOrchestrator });
                const translate = handlers.get('save-editor:translate-batch')!;
                const cancel = handlers.get('save-editor:cancel-translate')!;

                // Invalid / unknown / oversized jobIds resolve { cancelled: false }
                expect(await cancel({}, {})).toEqual({ cancelled: false });
                expect(await cancel({}, { jobId: '' })).toEqual({ cancelled: false });
                expect(await cancel({}, { jobId: 123 })).toEqual({ cancelled: false });
                expect(await cancel({}, { jobId: 'j'.repeat(129) })).toEqual({ cancelled: false });
                expect(await cancel({}, { jobId: 'unknown-job' })).toEqual({ cancelled: false });

                // Duplicate jobId replacement aborts job1 while keeping job2 cancellable
                const ev1 = createEventSender();
                const ev2 = createEventSender();
                const job1 = translate({ sender: ev1.sender }, ['hello'], 'ja', { jobId: 'job-dup' });
                await vi.waitFor(() => expect(signals.length).toBe(1));

                const job2 = translate({ sender: ev2.sender }, ['world'], 'ja', { jobId: 'job-dup' });
                await vi.waitFor(() => expect(signals.length).toBe(2));

                expect(signals[0].aborted).toBe(true);
                await expect(job1).rejects.toMatchObject({ name: 'AbortError' });
                expect(ev1.listenerCount('destroyed')).toBe(0);

                expect(signals[1].aborted).toBe(false);
                expect(await cancel({}, { jobId: 'job-dup' })).toEqual({ cancelled: true });
                expect(signals[1].aborted).toBe(true);
                await expect(job2).rejects.toMatchObject({ name: 'AbortError' });
                expect(ev2.listenerCount('destroyed')).toBe(0);
                expect(await cancel({}, { jobId: 'job-dup' })).toEqual({ cancelled: false });

                // Window destruction mid-flight aborts and cleans up
                const evDestroy = createEventSender();
                const destroyJob = translate({ sender: evDestroy.sender }, ['hi'], 'ja', { jobId: 'job-win' });
                await vi.waitFor(() => expect(signals.length).toBe(3));
                evDestroy.destroy();
                await expect(destroyJob).rejects.toMatchObject({ name: 'AbortError' });
                expect(await cancel({}, { jobId: 'job-win' })).toEqual({ cancelled: false });

                // App before-quit aborts all active translations immediately
                const evQuit = createEventSender();
                const quitJob = translate({ sender: evQuit.sender }, ['bye'], 'ja', { jobId: 'job-quit' });
                await vi.waitFor(() => expect(signals.length).toBe(4));
                mockApp.emit('before-quit');
                expect(signals[3].aborted).toBe(true);
                await expect(quitJob).rejects.toMatchObject({ name: 'AbortError' });
                expect(evQuit.listenerCount('destroyed')).toBe(0);
            } finally {
                logSpy.mockRestore();
            }
        });

        it('registers and validates the 5 translation config, test, and cache IPC handlers with secret redaction', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const orchestrator = createMockOrchestrator();
                const { handlers, controller } = createIpcHarness({ saveEditorTranslationOrchestrator: orchestrator });

                const getConfig = handlers.get('save-editor:get-translation-config')!;
                const updateConfig = handlers.get('save-editor:update-translation-config')!;
                const testProvider = handlers.get('save-editor:test-translation-provider')!;
                const getCacheStats = handlers.get('save-editor:get-translation-cache-stats')!;
                const clearCache = handlers.get('save-editor:clear-translation-cache')!;

                expect(getConfig).toBeTypeOf('function');
                expect(updateConfig).toBeTypeOf('function');
                expect(testProvider).toBeTypeOf('function');
                expect(getCacheStats).toBeTypeOf('function');
                expect(clearCache).toBeTypeOf('function');

                // get-translation-config flattens secretStatus
                expect(await getConfig({})).toEqual({
                    config: { provider: 'google-gtx' },
                    persistenceMode: 'os-keychain',
                    configured: { azure: false, deepl: false, openai: false },
                });

                // update-translation-config happy path (allows loopback HTTP for openai)
                const updated = await updateConfig({}, {
                    provider: 'openai',
                    openai: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
                    apiKey: 'sk-test-secret-1234',
                });
                expect(updated).toEqual({
                    config: { provider: 'openai', openai: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' } },
                    persistenceMode: 'os-keychain',
                    configured: { azure: false, deepl: false, openai: true },
                });

                // update-translation-config rejects invalid ingress
                await expect(updateConfig({}, null)).rejects.toThrow('invalid-payload');
                await expect(updateConfig({}, { provider: 'unknown-engine' })).rejects.toThrow('invalid-provider');
                await expect(updateConfig({}, { apiKey: 'bad\nkey' })).rejects.toThrow('invalid-api-key');
                await expect(updateConfig({}, { azure: { region: 'eastus', endpoint: 'http://127.0.0.1:8080' } })).rejects.toThrow();

                // test-translation-provider supports undefined payload (probe saved config) and draft payload
                expect(await testProvider({}, undefined)).toEqual({ ok: true, latencyMs: 42 });
                expect(orchestrator.testProvider).toHaveBeenCalledWith(undefined);

                const badUrlRes = await testProvider({}, { provider: 'openai', openai: { baseUrl: 'ftp://evil.example', model: 'gpt-4o-mini' } });
                expect(badUrlRes.ok).toBe(false);

                // Secret redaction when updateConfig or testProvider throws containing raw apiKey
                const secretValue = 'sk-super-secret-value-9999';
                orchestrator.updateConfig.mockRejectedValueOnce(new Error(`Upstream rejected key ${secretValue}`));
                await expect(updateConfig({}, { provider: 'openai', apiKey: secretValue })).rejects.toThrow(/\[REDACTED\]/);
                expect(JSON.stringify(errSpy.mock.calls)).not.toContain(secretValue);
                expect(JSON.stringify(controller.getLogEntries())).not.toContain(secretValue);

                errSpy.mockClear();
                orchestrator.testProvider.mockRejectedValueOnce(new Error(`Auth failed for ${secretValue}`));
                const failedTest = await testProvider({}, { provider: 'openai', apiKey: secretValue });
                expect(failedTest.ok).toBe(false);
                if (!failedTest.ok) {
                    expect(failedTest.message).not.toContain(secretValue);
                }
                expect(JSON.stringify(errSpy.mock.calls)).not.toContain(secretValue);
                expect(JSON.stringify(controller.getLogEntries())).not.toContain(secretValue);

                // Cache stats & clear cache
                expect(await getCacheStats({}, undefined)).toEqual({
                    totalEntries: 12,
                    totalBytes: 2048,
                    languages: { ja: { entries: 12, bytes: 2048 } },
                });
                await expect(getCacheStats({}, 'not/valid')).rejects.toThrow('invalid-target-lang');

                expect(await clearCache({}, 'ja')).toEqual({ ok: true, clearedEntries: 12 });
                expect(orchestrator.clearCache).toHaveBeenCalledWith('ja');
                expect(await clearCache({}, 'not/valid')).toEqual({ ok: false, error: 'invalid-target-lang' });
            } finally {
                errSpy.mockRestore();
            }
        });
    });

    describe('Unity ES3 Auto-Key Resolution, Verify-Before-Commit & IPC Hardening', () => {
        function encodeUnityString(str: string): Buffer {
            const strBuf = Buffer.from(str, 'utf8');
            const padLen = (4 - (strBuf.length % 4)) % 4;
            const out = Buffer.alloc(4 + strBuf.length + padLen);
            out.writeUInt32LE(strBuf.length, 0);
            strBuf.copy(out, 4);
            return out;
        }

        function buildSyntheticEs3Assets(strings: string[], prefixPaddingBytes = 32): Buffer {
            const header = Buffer.alloc(20);
            header.writeUInt32BE(64, 0);
            header.writeUInt32BE(256, 4);
            header.writeUInt32BE(21, 8);
            header.writeUInt32BE(20 + prefixPaddingBytes, 12);
            const pad = Buffer.alloc(prefixPaddingBytes);
            const parts: Buffer[] = [header, pad, encodeUnityString('ES3Defaults')];
            for (const s of strings) {
                parts.push(encodeUnityString(s));
            }
            return Buffer.concat(parts);
        }

        function createMemoryFsPromises(initialFiles: Record<string, Buffer> = {}, initialMtimes: Record<string, number> = {}) {
            const files = new Map<string, Buffer>();
            const mtimes = new Map<string, number>();
            const errors = new Map<string, NodeJS.ErrnoException>();

            const norm = (p: string) => path.normalize(p.replaceAll('\\', '/'));
            for (const [k, v] of Object.entries(initialFiles)) {
                files.set(norm(k), Buffer.from(v));
                mtimes.set(norm(k), initialMtimes[k] ?? 1000);
            }

            const makeEnoent = (p: string) => {
                const err = new Error(`ENOENT: no such file or directory, open '${p}'`) as NodeJS.ErrnoException;
                err.code = 'ENOENT';
                return err;
            };

            const stat = vi.fn(async (p: string) => {
                const np = norm(p);
                if (errors.has(np)) throw errors.get(np)!;
                const buf = files.get(np);
                if (buf) {
                    return {
                        isFile: () => true,
                        isDirectory: () => false,
                        size: buf.length,
                        mtimeMs: mtimes.get(np) ?? 1000,
                    };
                }
                const prefix = np.endsWith(path.sep) ? np : np + path.sep;
                for (const key of files.keys()) {
                    if (key.startsWith(prefix)) {
                        return {
                            isFile: () => false,
                            isDirectory: () => true,
                            size: 0,
                            mtimeMs: 1000,
                        };
                    }
                }
                throw makeEnoent(p);
            });

            const access = vi.fn(async (p: string) => {
                await stat(p);
            });

            const readFile = vi.fn(async (p: string, encoding?: BufferEncoding) => {
                const np = norm(p);
                if (errors.has(np)) throw errors.get(np)!;
                const buf = files.get(np);
                if (!buf) throw makeEnoent(p);
                return encoding ? buf.toString(encoding) : Buffer.from(buf);
            });

            const readdir = vi.fn(async (dirPath: string, opts?: { withFileTypes?: boolean }) => {
                const nd = norm(dirPath);
                const prefix = nd.endsWith(path.sep) ? nd : nd + path.sep;
                const names = new Set<string>();
                for (const k of files.keys()) {
                    if (k.startsWith(prefix)) {
                        const rest = k.slice(prefix.length);
                        const firstSeg = rest.split(path.sep)[0];
                        if (firstSeg) names.add(firstSeg);
                    }
                }
                const arr = Array.from(names);
                if (opts?.withFileTypes) {
                    return arr.map((name) => ({
                        name,
                        isFile: () => files.has(path.join(nd, name)),
                        isSymbolicLink: () => false,
                        isDirectory: () => !files.has(path.join(nd, name)),
                    }));
                }
                return arr;
            });

            const open = vi.fn(async (p: string, mode = 'r') => {
                const np = norm(p);
                if (errors.has(np)) throw errors.get(np)!;
                if (mode === 'w') {
                    let written = Buffer.alloc(0);
                    return {
                        writeFile: vi.fn(async (data: Buffer | string) => {
                            written = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8');
                            files.set(np, written);
                            mtimes.set(np, Date.now());
                        }),
                        sync: vi.fn(async () => {}),
                        close: vi.fn(async () => {}),
                    };
                }
                const buf = files.get(np);
                if (!buf) throw makeEnoent(p);
                return {
                    read: vi.fn(async (arg0: Buffer | number, offsetOrLen?: number, length?: number, position?: number) => {
                        if (Buffer.isBuffer(arg0)) {
                            const off = offsetOrLen ?? 0;
                            const len = length ?? arg0.length;
                            const pos = position ?? 0;
                            const slice = buf.subarray(pos, pos + len);
                            slice.copy(arg0, off);
                            return { bytesRead: slice.length, buffer: arg0 };
                        }
                        const pos = arg0;
                        const len = offsetOrLen ?? buf.length;
                        return Buffer.from(buf.subarray(pos, pos + len));
                    }),
                    readFile: vi.fn(async (opts?: { encoding?: BufferEncoding }) =>
                        opts?.encoding ? buf.toString(opts.encoding) : Buffer.from(buf)
                    ),
                    close: vi.fn(async () => {}),
                };
            });

            const mkdir = vi.fn(async () => undefined);
            const copyFile = vi.fn(async (src: string, dest: string) => {
                const buf = files.get(norm(src));
                if (!buf) throw makeEnoent(src);
                files.set(norm(dest), Buffer.from(buf));
                mtimes.set(norm(dest), mtimes.get(norm(src)) ?? 1000);
            });
            const rename = vi.fn(async (src: string, dest: string) => {
                const ns = norm(src);
                const nd = norm(dest);
                const buf = files.get(ns);
                if (!buf) throw makeEnoent(src);
                files.set(nd, buf);
                mtimes.set(nd, mtimes.get(ns) ?? 1000);
                files.delete(ns);
                mtimes.delete(ns);
            });
            const unlink = vi.fn(async (p: string) => {
                files.delete(norm(p));
                mtimes.delete(norm(p));
            });

            return {
                files,
                mtimes,
                errors,
                fsPromises: { stat, access, readFile, readdir, open, mkdir, copyFile, rename, unlink } as any,
            };
        }

        async function makeEncryptedEs3Save(password: string, gold = 500): Promise<Buffer> {
            const payload = Buffer.from(JSON.stringify({ gold: { __type: 'int', value: gold } }), 'utf8');
            const iv = crypto.randomBytes(16);
            const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
            const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
            return Buffer.concat([iv, cipher.update(payload), cipher.final()]);
        }

        it('auto-extracts ES3 password without persisting manual key, and invalidates cache when exePath mtimeMs changes on load and write', async () => {
            const gameDir = 'C:/Users/Alice/Games/UnityAuto';
            const exePath = path.join(gameDir, 'Game.exe');
            const assetsPath = path.join(gameDir, 'Game_Data', 'resources.assets');
            const saveDir = path.join(gameDir, 'Saves');
            const savePath = path.join(saveDir, 'slot1.es3');

            const keyV1 = 'auto-secret-v1';
            const keyV2 = 'auto-secret-v2';
            const mem = createMemoryFsPromises({
                [exePath]: Buffer.from('MZ'),
                [assetsPath]: buildSyntheticEs3Assets([keyV1]),
                [savePath]: await makeEncryptedEs3Save(keyV1, 100),
            }, { [exePath]: 1000 });

            let storedManualKey: string | undefined;
            const libraryState = {
                getGameRecord: vi.fn(async () => ({
                    name: 'Unity Auto',
                    engine: 'Unity',
                    exePath,
                    es3Password: storedManualKey,
                })),
                setGameEs3Password: vi.fn(async (_k: string, pw: string | null) => {
                    storedManualKey = pw ?? undefined;
                    return { ok: true, hasEs3Password: Boolean(storedManualKey) };
                }),
            };
            const saveFolderResolver = {
                resolveSaveFolder: vi.fn(async () => ({
                    path: saveDir,
                    engine: 'unity',
                    confidence: 'high',
                    source: 'deterministic',
                })),
            };

            const service = createSaveEditorService({
                libraryState,
                saveFolderResolver,
                fsPromises: mem.fsPromises,
            });

            const loaded1 = await service.loadSaveData('unity-auto', 'slot1.es3');
            expect(loaded1.data.gold.value).toBe(100);
            expect(libraryState.setGameEs3Password).not.toHaveBeenCalled();

            // Simulate game update: exe mtime changes + assets & save re-keyed to keyV2
            mem.mtimes.set(path.normalize(exePath), 2000);
            mem.files.set(path.normalize(assetsPath), buildSyntheticEs3Assets([keyV2]));
            mem.files.set(path.normalize(savePath), await makeEncryptedEs3Save(keyV2, 250));

            const loaded2 = await service.loadSaveData('unity-auto', 'slot1.es3');
            expect(loaded2.data.gold.value).toBe(250);
            expect(libraryState.setGameEs3Password).not.toHaveBeenCalled();

            // Now change exe mtime again between loadSaveData and surgical writeSaveData
            mem.mtimes.set(path.normalize(exePath), 3000);
            const keyV3 = 'auto-secret-v3';
            mem.files.set(path.normalize(assetsPath), buildSyntheticEs3Assets([keyV3]));
            mem.files.set(path.normalize(savePath), await makeEncryptedEs3Save(keyV3, 300));

            mem.fsPromises.readFile.mockClear();
            const writeRes = await service.writeSaveData('unity-auto', 'slot1.es3', { 'variables:gold': 999 });
            expect(writeRes.ok).toBe(true);
            const saveReadCalls = mem.fsPromises.readFile.mock.calls.filter(
                ([p]: [string]) => path.normalize(p) === path.normalize(savePath)
            );
            expect(saveReadCalls).toHaveLength(1);

            const reDecoded = await YumeEngine.decodeSaveFile('unity-es3', mem.files.get(path.normalize(savePath))!, {
                fileName: 'slot1.es3',
                options: { password: keyV3 },
            });
            expect(reDecoded.gold.value).toBe(999);
        });

        it('enforces ES3_KEY_REQUIRED vs ES3_KEY_INVALID precedence with SaveCodecError cause and verify-before-commit', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const gameDir = 'C:/Users/Alice/Games/UnityPrecedence';
                const exePath = path.join(gameDir, 'Game.exe');
                const saveDir = path.join(gameDir, 'Saves');
                const savePath = path.join(saveDir, 'slot1.es3');
                const realKey = 'real-il2cpp-key-99';

                const mem = createMemoryFsPromises({
                    [exePath]: Buffer.from('MZ'),
                    [savePath]: await makeEncryptedEs3Save(realKey, 777),
                });

                let storedManualKey: string | undefined;
                const libraryState = {
                    getGameRecord: vi.fn(async () => ({
                        name: 'Unity Precedence',
                        engine: 'Unity',
                        exePath,
                        es3Password: storedManualKey,
                    })),
                    setGameEs3Password: vi.fn(async (_k: string, pw: string | null) => {
                        storedManualKey = pw ?? undefined;
                        return { ok: true, hasEs3Password: Boolean(storedManualKey) };
                    }),
                };
                const saveFolderResolver = {
                    resolveSaveFolder: vi.fn(async () => ({
                        path: saveDir,
                        engine: 'unity',
                        confidence: 'high',
                        source: 'deterministic',
                    })),
                };

                const service = createSaveEditorService({
                    libraryState,
                    saveFolderResolver,
                    fsPromises: mem.fsPromises,
                });

                // (a) Initial load with no manual key -> [ES3_KEY_REQUIRED]
                let errRequired: unknown;
                try {
                    await service.loadSaveData('unity-prec', 'slot1.es3');
                } catch (e) {
                    errRequired = e;
                }
                expect(errRequired).toBeInstanceOf(Error);
                expect((errRequired as Error).message).toContain('[ES3_KEY_REQUIRED]');
                expect((errRequired as Error).cause).toBeInstanceOf(SaveCodecError);
                expect(((errRequired as Error).cause as SaveCodecError).code).toBe('ES3_KEY_REQUIRED');

                // (b) Explicit empty string '' or wrong password -> [ES3_KEY_INVALID] without persisting
                let errEmpty: unknown;
                try {
                    await service.loadSaveData('unity-prec', 'slot1.es3', { password: '' });
                } catch (e) {
                    errEmpty = e;
                }
                expect(errEmpty).toBeInstanceOf(Error);
                expect((errEmpty as Error).message).toContain('[ES3_KEY_INVALID]');
                expect((errEmpty as Error).cause).toBeInstanceOf(SaveCodecError);
                expect(((errEmpty as Error).cause as SaveCodecError).code).toBe('ES3_KEY_INVALID');
                expect(libraryState.setGameEs3Password).not.toHaveBeenCalled();

                // Stale persisted manual key -> [ES3_KEY_INVALID], and bad explicit key must not overwrite it
                storedManualKey = 'stale-manual-key';
                let errStale: unknown;
                try {
                    await service.loadSaveData('unity-prec', 'slot1.es3');
                } catch (e) {
                    errStale = e;
                }
                expect((errStale as Error).message).toContain('[ES3_KEY_INVALID]');
                expect((errStale as Error).cause).toBeInstanceOf(SaveCodecError);
                expect(((errStale as Error).cause as SaveCodecError).code).toBe('ES3_KEY_INVALID');

                await expect(
                    service.loadSaveData('unity-prec', 'slot1.es3', { password: 'wrong-explicit-key' })
                ).rejects.toThrow('[ES3_KEY_INVALID]');
                expect(libraryState.setGameEs3Password).not.toHaveBeenCalled();
                expect(storedManualKey).toBe('stale-manual-key');

                // Valid explicit key -> verify-before-commit persists key
                const unlocked = await service.loadSaveData('unity-prec', 'slot1.es3', { password: realKey });
                expect(unlocked.data.gold.value).toBe(777);
                expect(libraryState.setGameEs3Password).toHaveBeenCalledWith('unity-prec', realKey);
                expect(storedManualKey).toBe(realKey);

                // Ensure causeChain logged and no plaintext password in console.error
                const loggedJson = JSON.stringify(errSpy.mock.calls);
                expect(loggedJson).toContain('causeChain');
                expect(loggedJson).toContain('SaveCodecError');
                expect(loggedJson).not.toContain('wrong-explicit-key');
                expect(loggedJson).not.toContain('stale-manual-key');
                expect(loggedJson).not.toContain(realKey);
            } finally {
                errSpy.mockRestore();
            }
        });

        it('resolves paths.engine === unity when record.engine === Unity and saveFolderOverride is set across list, load, and rename', async () => {
            const gameDir = 'C:/Games/UnityOverride';
            const exePath = path.join(gameDir, 'Game.exe');
            const overrideDir = 'D:\\CustomSaves\\UnitySlot';
            const slotPath = path.join(overrideDir, 'GameSaveSlot_0');
            const es3Buf = await YumeEngine.encodeSaveFile(
                'unity-es3',
                { gold: { __type: 'int', value: 42 } },
                { fileName: 'GameSaveSlot_0' }
            );

            const mem = createMemoryFsPromises({
                [exePath]: Buffer.from('MZ'),
                [slotPath]: es3Buf,
            });

            const service = createSaveEditorService({
                libraryState: {
                    getGameRecord: vi.fn(async () => ({
                        name: 'Unity Override',
                        engine: 'Unity',
                        exePath,
                        saveFolderOverride: overrideDir,
                    })),
                },
                saveFolderResolver: {
                    resolveSaveFolder: vi.fn(async () => ({
                        path: overrideDir,
                        engine: 'user-override',
                        confidence: 'high',
                        source: 'override',
                    })),
                },
                fsPromises: mem.fsPromises,
            });

            const listed = await service.listSaveFiles('unity-override');
            expect(listed).toEqual(['GameSaveSlot_0']);

            const loaded = await service.loadSaveData('unity-override', 'GameSaveSlot_0');
            expect(loaded.strategy).toBe('unity-es3');
            expect(loaded.data.gold.value).toBe(42);

            const renamed = await service.renameSaveFile('unity-override', 'GameSaveSlot_0', 'GameSaveSlot_1');
            expect(renamed).toEqual({ ok: true, renamed: true, fileName: 'GameSaveSlot_1' });
        });

        it('strips options.password at IPC and service writeSaveData (object and positional) and preserves string password on load-data', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const loadCalls: any[] = [];
                const writeCalls: any[] = [];
                const mockSvc = {
                    loadSaveData: vi.fn(async (g: string, f: string, o: any) => {
                        loadCalls.push({ g, f, o });
                        return { gameKey: g, fileName: f, strategy: 'unity-es3', tabs: [], fields: [] };
                    }),
                    writeSaveData: vi.fn(async (g: string, f: string, u: any, o: any) => {
                        writeCalls.push({ g, f, u, o });
                        return { ok: true };
                    }),
                    clearEs3Password: vi.fn(async () => ({ ok: true })),
                };
                const { handlers, controller } = createIpcHarness({ saveEditorService: mockSvc });

                // load-data preserves string password (including '') and strips non-string
                await handlers.get('save-editor:load-data')!({}, {
                    gameKey: 'g1',
                    fileName: 'slot1.es3',
                    options: { password: '' },
                });
                expect(loadCalls[0].o.password).toBe('');

                await handlers.get('save-editor:load-data')!({}, {
                    gameKey: 'g1',
                    fileName: 'slot1.es3',
                    options: { password: 123 },
                });
                expect('password' in loadCalls[1].o).toBe(false);

                await handlers.get('save-editor:load-data')!({}, {
                    gameKey: 'g1',
                    fileName: 'slot1.es3',
                    options: { password: {} },
                });
                expect('password' in loadCalls[2].o).toBe(false);

                // write-data strips password at IPC
                await handlers.get('save-editor:write-data')!({}, {
                    gameKey: 'g1',
                    fileName: 'slot1.es3',
                    updates: { 'variables:gold': 10 },
                    options: { password: 'attacker-password' },
                });
                expect('password' in writeCalls[0].o).toBe(false);

                // Direct service writeSaveData ignores injected options.password in both signatures
                const gameDir = 'C:/Games/WriteStrip';
                const exePath = path.join(gameDir, 'Game.exe');
                const saveDir = path.join(gameDir, 'Saves');
                const savePath = path.join(saveDir, 'slot1.es3');
                const trueKey = 'main-resolved-key';
                const mem = createMemoryFsPromises({
                    [exePath]: Buffer.from('MZ'),
                    [savePath]: await makeEncryptedEs3Save(trueKey, 10),
                }, { [exePath]: 1000 });

                const service = createSaveEditorService({
                    libraryState: {
                        getGameRecord: vi.fn(async () => ({
                            name: 'WriteStrip',
                            engine: 'Unity',
                            exePath,
                            es3Password: trueKey,
                        })),
                    },
                    saveFolderResolver: {
                        resolveSaveFolder: vi.fn(async () => ({
                            path: saveDir,
                            engine: 'unity',
                            confidence: 'high',
                            source: 'deterministic',
                        })),
                    },
                    fsPromises: mem.fsPromises,
                });

                const resPos = await service.writeSaveData(
                    'write-strip',
                    'slot1.es3',
                    { 'variables:gold': 55 },
                    { password: 'injected-wrong-password' }
                );
                expect(resPos.ok).toBe(true);

                const resObj = await service.writeSaveData({
                    gameKey: 'write-strip',
                    fileName: 'slot1.es3',
                    updates: { 'variables:gold': 88 },
                    options: { password: 'injected-wrong-password' },
                });
                expect(resObj.ok).toBe(true);

                const decodedAfter = await YumeEngine.decodeSaveFile('unity-es3', mem.files.get(path.normalize(savePath))!, {
                    fileName: 'slot1.es3',
                    options: { password: trueKey },
                });
                expect(decodedAfter.gold.value).toBe(88);
                expect(controller.getLogEntries()).toEqual([]);
            } finally {
                errSpy.mockRestore();
            }
        });

        it('validates and clears ES3 passwords via save-editor:clear-es3-password and service.clearEs3Password', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const clearMock = vi.fn(async () => ({ ok: true }));
                const { handlers } = createIpcHarness({
                    saveEditorService: { clearEs3Password: clearMock },
                });
                const clearHandler = handlers.get('save-editor:clear-es3-password')!;

                expect(await clearHandler({}, '../evil')).toEqual({ ok: false, error: 'invalid-payload' });
                expect(await clearHandler({}, '')).toEqual({ ok: false, error: 'invalid-payload' });
                expect(clearMock).not.toHaveBeenCalled();

                expect(await clearHandler({}, 'valid-game')).toEqual({ ok: true });
                expect(clearMock).toHaveBeenCalledWith('valid-game');

                clearMock.mockRejectedValueOnce(new Error('DB write failed at C:\\Users\\Alice\\db.json'));
                const failRes = await clearHandler({}, 'valid-game');
                expect(failRes.ok).toBe(false);
                expect(failRes.error).not.toContain('Alice');
                expect(errSpy).toHaveBeenCalled();

                // Direct service test: populates autoKeyCache, clears via clearEs3Password, and verifies re-extraction fails
                const gameDir = 'C:/Users/Alice/Games/ClearCache';
                const exePath = path.join(gameDir, 'Game.exe');
                const assetsPath = path.join(gameDir, 'Game_Data', 'resources.assets');
                const saveDir = path.join(gameDir, 'Saves');
                const savePath = path.join(saveDir, 'slot1.es3');
                const autoKey = 'cached-auto-key-77';

                const mem = createMemoryFsPromises({
                    [exePath]: Buffer.from('MZ'),
                    [assetsPath]: buildSyntheticEs3Assets([autoKey]),
                    [savePath]: await makeEncryptedEs3Save(autoKey, 123),
                }, { [exePath]: 5000 });

                const libraryState = {
                    getGameRecord: vi.fn(async () => ({
                        name: 'ClearCache',
                        engine: 'Unity',
                        exePath,
                    })),
                    setGameEs3Password: vi.fn(async () => ({ ok: true, hasEs3Password: false })),
                };
                const service = createSaveEditorService({
                    libraryState,
                    saveFolderResolver: {
                        resolveSaveFolder: vi.fn(async () => ({
                            path: saveDir,
                            engine: 'unity',
                            confidence: 'high',
                            source: 'deterministic',
                        })),
                    },
                    fsPromises: mem.fsPromises,
                });

                const firstLoad = await service.loadSaveData('clear-cache', 'slot1.es3');
                expect(firstLoad.data.gold.value).toBe(123);

                await service.clearEs3Password('clear-cache');
                expect(libraryState.setGameEs3Password).toHaveBeenCalledWith('clear-cache', null);

                // Remove resources.assets so re-extraction cannot find autoKey
                mem.files.delete(path.normalize(assetsPath));
                await expect(service.loadSaveData('clear-cache', 'slot1.es3')).rejects.toThrow('[ES3_KEY_REQUIRED]');
            } finally {
                errSpy.mockRestore();
            }
        });

        it('logs sanitized EPERM extractor warnings, suppresses secrets across console and ring buffer, and handles ENOENT stat, single-read fallback, stale manual write, and deterministic shouldCancel', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const gameDir = 'C:/Users/Alice/Games/EdgeCases';
                const exePath = path.join(gameDir, 'Game.exe');
                const assetsPath = path.join(gameDir, 'Game_Data', 'resources.assets');
                const saveDir = path.join(gameDir, 'Saves');
                const savePath = path.join(saveDir, 'slot1.es3');
                const cand1 = 'wrong-cand-1';
                const cand2 = 'winning-cand-2';

                const mem = createMemoryFsPromises({
                    [exePath]: Buffer.from('MZ'),
                    [assetsPath]: buildSyntheticEs3Assets([cand1, cand2]),
                    [savePath]: await makeEncryptedEs3Save(cand2, 50),
                }, { [exePath]: 1000 });

                // 1) EPERM on resources.assets -> console.warn receives sanitized [es3-key-extractor] warning
                const epermErr = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
                epermErr.code = 'EPERM';
                mem.errors.set(path.normalize(assetsPath), epermErr);

                let storedManual: string | undefined = 'stale-manual-secret';
                const libraryState = {
                    getGameRecord: vi.fn(async () => ({
                        name: 'EdgeCases',
                        engine: 'Unity',
                        exePath,
                        es3Password: storedManual,
                    })),
                    setGameEs3Password: vi.fn(async () => ({ ok: true, hasEs3Password: false })),
                };
                const service = createSaveEditorService({
                    libraryState,
                    saveFolderResolver: {
                        resolveSaveFolder: vi.fn(async () => ({
                            path: saveDir,
                            engine: 'unity',
                            confidence: 'high',
                            source: 'deterministic',
                        })),
                    },
                    fsPromises: mem.fsPromises,
                });

                await expect(service.loadSaveData('edge', 'slot1.es3')).rejects.toThrow('[ES3_KEY_INVALID]');
                const warnCallsJson = JSON.stringify(warnSpy.mock.calls);
                expect(warnCallsJson).toContain('[es3-key-extractor]');
                expect(warnCallsJson).toContain('EPERM');
                expect(warnCallsJson).not.toContain('Alice');
                expect(warnCallsJson).not.toContain('stale-manual-secret');

                // 2) Restore resources.assets -> single readFile on loadSaveData across multiple candidates, and subsequent writeSaveData succeeds using auto key
                mem.errors.delete(path.normalize(assetsPath));
                mem.fsPromises.readFile.mockClear();

                const loaded = await service.loadSaveData('edge', 'slot1.es3');
                expect(loaded.data.gold.value).toBe(50);
                expect(
                    mem.fsPromises.readFile.mock.calls.filter(([p]: [string]) => path.normalize(p) === path.normalize(savePath))
                ).toHaveLength(1);

                const writeAfterStale = await service.writeSaveData('edge', 'slot1.es3', { 'variables:gold': 75 });
                expect(writeAfterStale.ok).toBe(true);

                // 3) Fresh service with stale manual key + surgical writeSaveData falling back across multiple candidates -> single readFile on savePath
                const service2 = createSaveEditorService({
                    libraryState,
                    saveFolderResolver: {
                        resolveSaveFolder: vi.fn(async () => ({
                            path: saveDir,
                            engine: 'unity',
                            confidence: 'high',
                            source: 'deterministic',
                        })),
                    },
                    fsPromises: mem.fsPromises,
                });
                mem.fsPromises.readFile.mockClear();
                const surgicalRes = await service2.writeSaveData('edge', 'slot1.es3', { 'variables:gold': 90 });
                expect(surgicalRes.ok).toBe(true);
                expect(
                    mem.fsPromises.readFile.mock.calls.filter(([p]: [string]) => path.normalize(p) === path.normalize(savePath))
                ).toHaveLength(1);

                // 4) Missing exePath (ENOENT on stat) still decodes with Stage 3 default key ('password')
                const missingExe = 'C:/Users/Alice/Missing/Game.exe';
                const stage3SavePath = path.join(saveDir, 'stage3.es3');
                mem.files.set(path.normalize(stage3SavePath), await makeEncryptedEs3Save('password', 33));
                const stage3Service = createSaveEditorService({
                    libraryState: {
                        getGameRecord: vi.fn(async () => ({
                            name: 'MissingExe',
                            engine: 'Unity',
                            exePath: missingExe,
                        })),
                    },
                    saveFolderResolver: {
                        resolveSaveFolder: vi.fn(async () => ({
                            path: saveDir,
                            engine: 'unity',
                            confidence: 'high',
                            source: 'deterministic',
                        })),
                    },
                    fsPromises: mem.fsPromises,
                });
                const stage3Loaded = await stage3Service.loadSaveData('missing-exe', 'stage3.es3');
                expect(stage3Loaded.data.gold.value).toBe(33);

                // 5) Deterministic shouldCancel during candidate fallback -> rejects with AbortError, does not populate autoKeyCache or persist
                let cancelFlag = false;
                const extractSpy = vi.spyOn(YumeEngine, 'extractEs3PasswordCandidates').mockImplementationOnce(async () => {
                    cancelFlag = true;
                    return [cand1, cand2];
                });
                const cancelService = createSaveEditorService({
                    libraryState: {
                        getGameRecord: vi.fn(async () => ({
                            name: 'CancelTest',
                            engine: 'Unity',
                            exePath,
                        })),
                        setGameEs3Password: vi.fn(),
                    },
                    saveFolderResolver: {
                        resolveSaveFolder: vi.fn(async () => ({
                            path: saveDir,
                            engine: 'unity',
                            confidence: 'high',
                            source: 'deterministic',
                        })),
                    },
                    fsPromises: mem.fsPromises,
                });
                await expect(
                    cancelService.loadSaveData('cancel-test', 'slot1.es3', { shouldCancel: () => cancelFlag })
                ).rejects.toMatchObject({ name: 'AbortError' });
                extractSpy.mockRestore();

                // 6) Zero plaintext password substrings in console.error, console.warn, and controller.getLogEntries() on IPC failures
                const { handlers, controller } = createIpcHarness({
                    saveEditorService: {
                        loadSaveData: vi.fn(async () => {
                            throw new Error('[ES3_KEY_INVALID] Invalid ES3 password');
                        }),
                        writeSaveData: vi.fn(async () => {
                            throw new Error('Write failed');
                        }),
                    },
                });
                await expect(
                    handlers.get('save-editor:load-data')!({}, {
                        gameKey: 'g1',
                        fileName: 'slot1.es3',
                        options: { password: 'ultra-secret-password' },
                    })
                ).rejects.toThrow('[ES3_KEY_INVALID]');
                await handlers.get('save-editor:write-data')!({}, {
                    gameKey: 'g1',
                    fileName: 'slot1.es3',
                    updates: { 'variables:gold': 1 },
                    options: { password: 'ultra-secret-password' },
                });

                const allLogs = JSON.stringify([
                    ...errSpy.mock.calls,
                    ...warnSpy.mock.calls,
                    ...controller.getLogEntries(),
                ]);
                expect(allLogs).not.toContain('ultra-secret-password');
                expect(allLogs).not.toContain('stale-manual-secret');
                expect(allLogs).not.toContain(cand2);
            } finally {
                warnSpy.mockRestore();
                errSpy.mockRestore();
            }
        });
    });

    describe('save-editor:export-json', () => {
        it('opens save dialog in the active save folder and writes exported JSON content', async () => {
            const handlers = new Map<string, (...args: any[]) => any>();
            const ipcMain = { handle: vi.fn((ch: string, fn: any) => handlers.set(ch, fn)), on: vi.fn() } as any;
            const saveDir = path.join('C:', 'Games', 'Sample', 'Save');
            const targetOut = path.join(saveDir, 'slot1.sav.fields.json');
            const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: targetOut }));
            const writeFile = vi.fn(async () => undefined);

            const controller = new SaveEditorIpcController({
                app: { getPath: vi.fn(() => '/mock-userData') } as any,
                ipcMain,
                dialog: { showSaveDialog } as any,
                libraryState: {
                    getGameRecord: vi.fn(async () => ({
                        name: 'Sample',
                        engine: 'Unity',
                        exePath: path.join('C:', 'Games', 'Sample', 'Game.exe'),
                    })),
                } as any,
                saveFolderResolver: {
                    resolveSaveFolder: vi.fn(async () => ({ path: saveDir, engine: 'unity' })),
                } as any,
                fsPromises: { writeFile } as any,
                appUpdateServices: {} as any,
                categoryState: {} as any,
            } as any);
            controller.registerHandlers();

            const handler = handlers.get('save-editor:export-json')!;
            expect(await handler({}, { gameKey: '../bad', defaultFileName: 'a.json', content: '{}' })).toEqual({
                ok: false,
                canceled: false,
                error: 'invalid-payload',
            });

            const res = await handler({}, {
                gameKey: 'sample',
                defaultFileName: 'slot1.sav.fields.json',
                content: '{"fields":[]}',
            });
            expect(showSaveDialog).toHaveBeenCalledWith(
                expect.objectContaining({
                    defaultPath: path.join(saveDir, 'slot1.sav.fields.json'),
                    filters: [{ name: 'JSON', extensions: ['json'] }],
                })
            );
            expect(writeFile).toHaveBeenCalledWith(targetOut, '{"fields":[]}', 'utf8');
            expect(res.ok).toBe(true);
            expect(res.canceled).toBe(false);
        });
    });

    describe('Bergamot translation provider & wire error propagation', () => {
        it('save-editor:test-translation-provider preserves MODEL_MISSING and WORKER_CRASHED error codes', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const testProvider = vi
                    .fn()
                    .mockResolvedValueOnce({
                        ok: false,
                        code: 'MODEL_MISSING',
                        error: 'Missing local models: ja-en',
                    })
                    .mockResolvedValueOnce({
                        ok: false,
                        code: 'WORKER_CRASHED',
                        error: 'Worker exited with code 1',
                    })
                    .mockRejectedValueOnce(
                        new TranslationError('MODEL_MISSING', 'Missing model under C:\\Users\\alice\\AppData\\models', {
                            missingPairs: ['ja-en'],
                        })
                    )
                    .mockRejectedValueOnce(new TranslationError('WORKER_CRASHED', 'Worker crashed'));

                const { handlers } = createIpcHarness({
                    saveEditorTranslationOrchestrator: { testProvider },
                });
                const handler = handlers.get('save-editor:test-translation-provider')!;

                expect(await handler({}, { provider: 'bergamot' })).toEqual({
                    ok: false,
                    errorCode: 'MODEL_MISSING',
                    message: 'Missing local models: ja-en',
                });

                expect(await handler({}, { provider: 'bergamot' })).toEqual({
                    ok: false,
                    errorCode: 'WORKER_CRASHED',
                    message: 'Worker exited with code 1',
                });

                const thrownMissing = await handler({}, { provider: 'bergamot' });
                expect(thrownMissing.ok).toBe(false);
                expect(thrownMissing.errorCode).toBe('MODEL_MISSING');
                expect(thrownMissing.message).not.toContain('alice');
                expect(thrownMissing.message).toContain('<USER_DIR>');

                expect(await handler({}, { provider: 'bergamot' })).toEqual({
                    ok: false,
                    errorCode: 'WORKER_CRASHED',
                    message: 'Worker crashed',
                });
            } finally {
                errSpy.mockRestore();
            }
        });

        it('save-editor:translate-batch encodes TranslationError wire payload with missingPairs and sanitized paths', async () => {
            const translateBatch = vi
                .fn()
                .mockRejectedValueOnce(
                    new TranslationError(
                        'MODEL_MISSING',
                        'Missing models in C:\\Users\\alice\\AppData\\Local\\bergamot',
                        { missingPairs: ['ja-en', 'en-vi'] }
                    )
                )
                .mockRejectedValueOnce(new TranslationError('WORKER_CRASHED', 'Bergamot worker crashed'));

            const { handlers } = createIpcHarness({
                saveEditorTranslationOrchestrator: { translateBatch },
            });
            const handler = handlers.get('save-editor:translate-batch')!;

            let caughtMissing: unknown;
            try {
                await handler({}, { texts: ['勇者'], targetLang: 'vi' });
            } catch (err) {
                caughtMissing = err;
            }
            expect(caughtMissing).toBeInstanceOf(Error);
            const parsedMissing = parseTranslationIpcError(caughtMissing);
            expect(parsedMissing).toEqual({
                code: 'MODEL_MISSING',
                message: expect.stringContaining('<USER_DIR>'),
                missingPairs: ['ja-en', 'en-vi'],
            });
            expect(parsedMissing?.message).not.toContain('alice');

            let caughtCrashed: unknown;
            try {
                await handler({}, { texts: ['勇者'], targetLang: 'en' });
            } catch (err) {
                caughtCrashed = err;
            }
            expect(parseTranslationIpcError(caughtCrashed)).toEqual({
                code: 'WORKER_CRASHED',
                message: 'Bergamot worker crashed',
            });
        });

        it('save-editor:update-translation-config forwards valid bergamot.idleTimeoutMs and rejects invalid boundary values', async () => {
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const updateConfig = vi.fn(async (patch: any) => ({
                    config: {
                        provider: patch.provider ?? 'bergamot',
                        ...(patch.bergamot ? { bergamot: patch.bergamot } : {}),
                    },
                    secretStatus: {
                        persistenceMode: 'os-keychain' as const,
                        configured: { azure: false, deepl: false, openai: false },
                    },
                }));

                const { handlers } = createIpcHarness({
                    saveEditorTranslationOrchestrator: { updateConfig },
                });
                const handler = handlers.get('save-editor:update-translation-config')!;

                const okRes = await handler({}, { provider: 'bergamot', bergamot: { idleTimeoutMs: 120_000 } });
                expect(updateConfig).toHaveBeenCalledTimes(1);
                expect(updateConfig).toHaveBeenCalledWith({
                    provider: 'bergamot',
                    bergamot: { idleTimeoutMs: 120_000 },
                });
                expect(okRes.config).toEqual({
                    provider: 'bergamot',
                    bergamot: { idleTimeoutMs: 120_000 },
                });

                updateConfig.mockClear();

                for (const badPayload of [
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: -1 } },
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: 0 } },
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: Number.NaN } },
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: Number.POSITIVE_INFINITY } },
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: Number.NEGATIVE_INFINITY } },
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: '120000' } },
                    { provider: 'bergamot', bergamot: { idleTimeoutMs: null } },
                    { provider: 'bergamot', bergamot: 'invalid' },
                    { provider: 'bergamot', bergamot: null },
                    { provider: 'bergamot', bergamot: [] },
                ]) {
                    await expect(handler({}, badPayload)).rejects.toThrow('invalid-payload');
                }
                expect(updateConfig).not.toHaveBeenCalled();
            } finally {
                errSpy.mockRestore();
            }
        });
    });
});
