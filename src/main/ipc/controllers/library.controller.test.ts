// @ts-ignore
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LibraryIpcController } from './library.controller';

describe('LibraryIpcController - update-library-config', () => {
    let handlers: Map<string, (...args: any[]) => any>;
    let mockIpcMain: any;
    let mockLibraryState: any;
    let controller: LibraryIpcController;

    beforeEach(() => {
        handlers = new Map();
        mockIpcMain = {
            handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
                handlers.set(channel, handler);
            }),
            on: vi.fn(),
        };

        mockLibraryState = {
            updateLibraryConfig: vi.fn(async (updates: any) => ({
                libraryPaths: ['/games'],
                libraryPath: '/games',
                maxDepth: 5,
                autoLaunch: false,
                minimizeToTray: false,
                ...updates
            }))
        };

        controller = new LibraryIpcController({
            ipcMain: mockIpcMain,
            libraryState: mockLibraryState,
        } as any);

        controller.registerHandlers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('rejects invalid payload: null, undefined, primitive, or array', async () => {
        const handler = handlers.get('update-library-config')!;
        expect(handler).toBeDefined();

        await expect(handler({}, null)).rejects.toThrow('Invalid config updates payload: expected object');
        await expect(handler({}, undefined)).rejects.toThrow('Invalid config updates payload: expected object');
        await expect(handler({}, 'not an object')).rejects.toThrow('Invalid config updates payload: expected object');
        await expect(handler({}, 123)).rejects.toThrow('Invalid config updates payload: expected object');
        await expect(handler({}, ['an', 'array'])).rejects.toThrow('Invalid config updates payload: expected object');
        expect(mockLibraryState.updateLibraryConfig).not.toHaveBeenCalled();
    });

    it('delegates valid updates cleanly to libraryState.updateLibraryConfig', async () => {
        const handler = handlers.get('update-library-config')!;
        const updates = { titleDisplayMode: 'metadata' as const };

        const result = await handler({}, updates);

        expect(mockLibraryState.updateLibraryConfig).toHaveBeenCalledWith(updates);
        expect(result).toMatchObject({ titleDisplayMode: 'metadata' });
    });

    it('delegates legacy telemetryEnabled payloads cleanly to libraryState.updateLibraryConfig without throwing', async () => {
        const handler = handlers.get('update-library-config')!;

        const enabledResult = await handler({}, { telemetryEnabled: true });
        expect(mockLibraryState.updateLibraryConfig).toHaveBeenCalledWith({ telemetryEnabled: true });
        expect(enabledResult).toMatchObject({ telemetryEnabled: true });

        const disabledResult = await handler({}, { telemetryEnabled: false });
        expect(mockLibraryState.updateLibraryConfig).toHaveBeenCalledWith({ telemetryEnabled: false });
        expect(disabledResult).toMatchObject({ telemetryEnabled: false });
    });

    it('propagates rejection when libraryState.updateLibraryConfig rejects', async () => {
        const handler = handlers.get('update-library-config')!;
        mockLibraryState.updateLibraryConfig.mockRejectedValueOnce(new Error('Unauthorized libraryPath in permutation'));

        await expect(handler({}, { telemetryEnabled: true, libraryPaths: ['/bad'] }))
            .rejects.toThrow('Unauthorized libraryPath in permutation');
    });
});

describe('LibraryIpcController - toggle-favorite', () => {
    let handlers: Map<string, (...args: any[]) => any>;
    let mockIpcMain: any;
    let mockLibraryState: any;
    let controller: LibraryIpcController;

    beforeEach(() => {
        handlers = new Map();
        mockIpcMain = {
            handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
                handlers.set(channel, handler);
            }),
            on: vi.fn(),
        };

        mockLibraryState = {
            toggleFavorite: vi.fn(async (_gameKey: string, _targetFavorite?: boolean) => true)
        };

        controller = new LibraryIpcController({
            ipcMain: mockIpcMain,
            libraryState: mockLibraryState,
        } as any);

        controller.registerHandlers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('forwards gameKey and targetFavorite to libraryState.toggleFavorite', async () => {
        const handler = handlers.get('toggle-favorite');
        expect(handler).toBeDefined();

        mockLibraryState.toggleFavorite.mockResolvedValueOnce(true);
        const res1 = await handler!({}, 'game-123', true);
        expect(mockLibraryState.toggleFavorite).toHaveBeenCalledWith('game-123', true);
        expect(res1).toBe(true);

        mockLibraryState.toggleFavorite.mockResolvedValueOnce(false);
        const res2 = await handler!({}, 'game-123', false);
        expect(mockLibraryState.toggleFavorite).toHaveBeenCalledWith('game-123', false);
        expect(res2).toBe(false);

        mockLibraryState.toggleFavorite.mockResolvedValueOnce(true);
        const res3 = await handler!({}, 'game-123', undefined);
        expect(mockLibraryState.toggleFavorite).toHaveBeenCalledWith('game-123', undefined);
        expect(res3).toBe(true);
    });
});

describe('LibraryIpcController - library:set-folder-alias', () => {
    let handlers: Map<string, (...args: any[]) => any>;
    let mockIpcMain: any;
    let mockLibraryState: any;
    let controller: LibraryIpcController;

    beforeEach(() => {
        handlers = new Map();
        mockIpcMain = {
            handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
                handlers.set(channel, handler);
            }),
            on: vi.fn(),
        };

        mockLibraryState = {
            setFolderAlias: vi.fn(async (folderPath: string, alias: string) => ({
                ok: true,
                config: {
                    libraryPaths: ['/games'],
                    folderAliases: { [folderPath]: alias }
                }
            }))
        };

        controller = new LibraryIpcController({
            ipcMain: mockIpcMain,
            libraryState: mockLibraryState,
        } as any);

        controller.registerHandlers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('rejects malformed or non-object payloads returning invalid-payload', async () => {
        const handler = handlers.get('library:set-folder-alias');
        expect(handler).toBeDefined();

        const malformedPayloads = [
            null,
            undefined,
            'not an object',
            123,
            [],
            {},
            { folderPath: '/games/rpg' },
            { alias: 'My Alias' },
            { folderPath: 123, alias: 'My Alias' },
            { folderPath: '/games/rpg', alias: 123 },
            { folderPath: null, alias: 'My Alias' }
        ];

        for (const payload of malformedPayloads) {
            const res = await handler!({}, payload);
            expect(res).toEqual({ ok: false, error: 'invalid-payload' });
        }

        expect(mockLibraryState.setFolderAlias).not.toHaveBeenCalled();
    });

    it('delegates valid payload to libraryState.setFolderAlias and returns result', async () => {
        const handler = handlers.get('library:set-folder-alias');
        expect(handler).toBeDefined();

        const validPayload = { folderPath: '/games/my-game', alias: 'My Game Title' };
        const result = await handler!({}, validPayload);

        expect(mockLibraryState.setFolderAlias).toHaveBeenCalledWith('/games/my-game', 'My Game Title');
        expect(result.ok).toBe(true);
        expect(result.config?.folderAliases?.['/games/my-game']).toBe('My Game Title');
    });
});

describe('LibraryIpcController - library:add-manual-game', () => {
    let handlers: Map<string, (...args: any[]) => any>;
    let mockIpcMain: any;
    let mockLibraryState: any;
    let controller: LibraryIpcController;

    beforeEach(() => {
        handlers = new Map();
        mockIpcMain = {
            handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
                handlers.set(channel, handler);
            }),
            on: vi.fn(),
        };

        mockLibraryState = {
            addManualGame: vi.fn(async (options: any) => ({
                ok: true,
                game: { gameKey: 'RPGGame', folderPath: options?.folderPath || '/games/RPGGame' }
            }))
        };

        controller = new LibraryIpcController({
            ipcMain: mockIpcMain,
            libraryState: mockLibraryState,
        } as any);

        controller.registerHandlers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('registers library:add-manual-game handler on ipcMain', () => {
        expect(handlers.get('library:add-manual-game')).toBeDefined();
    });

    it('delegates valid object payload with folderPath to libraryState.addManualGame', async () => {
        const handler = handlers.get('library:add-manual-game')!;
        const result = await handler({}, { folderPath: '  /games/rpg  ' });

        expect(mockLibraryState.addManualGame).toHaveBeenCalledWith({ folderPath: '/games/rpg' });
        expect(result).toEqual({
            ok: true,
            game: { gameKey: 'RPGGame', folderPath: '/games/rpg' }
        });
    });

    it('drops untrusted keys from object payload (including targetPlatform)', async () => {
        const handler = handlers.get('library:add-manual-game')!;
        await handler({}, { folderPath: '/games/rpg', targetPlatform: 'win32', maliciousKey: 'xyz' });

        expect(mockLibraryState.addManualGame).toHaveBeenCalledWith({ folderPath: '/games/rpg' });
    });

    it('delegates valid string payload to libraryState.addManualGame', async () => {
        const handler = handlers.get('library:add-manual-game')!;
        const result = await handler({}, '  /games/rpg  ');

        expect(mockLibraryState.addManualGame).toHaveBeenCalledWith({ folderPath: '/games/rpg' });
        expect(result.ok).toBe(true);
    });

    it('sanitizes control characters and null bytes to undefined options', async () => {
        const handler = handlers.get('library:add-manual-game')!;
        const invalidPayloads = [
            '/games\0null',
            '/games\nnewline',
            '/games\rcarriage',
            { folderPath: '/games\0null' },
            { folderPath: '/games\nnewline' },
            { folderPath: '/games\rcarriage' }
        ];

        for (const payload of invalidPayloads) {
            mockLibraryState.addManualGame.mockClear();
            await handler({}, payload);
            expect(mockLibraryState.addManualGame).toHaveBeenCalledWith({});
        }
    });

    it('sanitizes prototype pollution keys to undefined options', async () => {
        const handler = handlers.get('library:add-manual-game')!;
        const protoPayloads = [
            '__proto__',
            'constructor',
            'prototype',
            { folderPath: '__proto__' },
            { folderPath: 'constructor' },
            { folderPath: 'prototype' }
        ];

        for (const payload of protoPayloads) {
            mockLibraryState.addManualGame.mockClear();
            await handler({}, payload);
            expect(mockLibraryState.addManualGame).toHaveBeenCalledWith({});
        }
    });

    it('sanitizes empty, non-string, or missing payloads to empty options', async () => {
        const handler = handlers.get('library:add-manual-game')!;
        const emptyPayloads = [
            null,
            undefined,
            '',
            '   ',
            {},
            [],
            123,
            { folderPath: '' },
            { folderPath: '   ' },
            { folderPath: 123 },
            { folderPath: null },
            { folderPath: undefined }
        ];

        for (const payload of emptyPayloads) {
            mockLibraryState.addManualGame.mockClear();
            await handler({}, payload);
            expect(mockLibraryState.addManualGame).toHaveBeenCalledWith({});
        }
    });
});

describe('LibraryIpcController - get-games secret stripping', () => {
    it('strips es3Password and iconData from emitted GameEntry payloads', async () => {
        const handlers = new Map<string, (...args: any[]) => any>();
        const mockIpcMain = {
            handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
                handlers.set(channel, handler);
            }),
            on: vi.fn(),
        };

        const sampleGames = [
            {
                gameId: 'game:unity-1',
                name: 'Unity Game',
                iconData: 'data:image/png;base64,AAA',
                es3Password: 'leaked-password',
                primaryInstance: { gameKey: 'UnityGame', name: 'Unity Game' },
                instances: [{ gameKey: 'UnityGame', name: 'Unity Game' }],
            },
        ];

        const controller = new LibraryIpcController({
            ipcMain: mockIpcMain as any,
            libraryState: {} as any,
            playtimeSessionManager: {
                refreshSessions: vi.fn(async () => {}),
                overlayGames: vi.fn((g: any[]) => g),
            } as any,
            startupServices: {
                resolveLibraryConfig: vi.fn(async () => ({ libraryPaths: ['/games'] })),
                loadGamesForConfig: vi.fn(async () => sampleGames),
            } as any,
        } as any);

        controller.registerHandlers();
        const handler = handlers.get('get-games')!;
        const result = await handler({});

        expect(result).toHaveLength(1);
        expect('iconData' in result[0]).toBe(false);
        expect('es3Password' in result[0]).toBe(false);
        expect('es3Password' in result[0].primaryInstance).toBe(false);
        expect('es3Password' in result[0].instances[0]).toBe(false);
    });
});

