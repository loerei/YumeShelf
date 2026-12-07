import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BergamotDownloadProgressEvent, BergamotModelListItem } from '../../../shared/types/ipc';
import { BergamotIpcController } from './bergamot.controller';

function createDeferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createSampleModels(installed = false): BergamotModelListItem[] {
    return [
        {
            pairId: 'ja-en',
            from: 'ja',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 1000,
            state: installed ? { kind: 'installed', sizeBytes: 1000 } : { kind: 'not-installed' },
        },
    ];
}

function createHarness(overrides: Record<string, any> = {}) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const appListeners = new Map<string, Array<(...args: any[]) => any>>();

    const ipcMain: any = {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
            handlers.set(channel, handler);
        }),
    };

    const app: any = {
        on: vi.fn((event: string, listener: (...args: any[]) => any) => {
            const list = appListeners.get(event) ?? [];
            list.push(listener);
            appListeners.set(event, list);
        }),
        emit: (event: string, ...args: any[]) => {
            for (const fn of appListeners.get(event) ?? []) {
                fn(...args);
            }
        },
    };

    const bergamotModelManager: any = overrides.bergamotModelManager ?? {
        listModels: vi.fn(async () => createSampleModels(false)),
        downloadModel: vi.fn(async (pairId: string) => ({
            pairId,
            dir: `/models/${pairId}`,
            sizeBytes: 1000,
            files: { model: `/models/${pairId}/model.bin` },
        })),
        deleteModel: vi.fn(async () => undefined),
    };

    const bergamotWorkerHost: any = overrides.bergamotWorkerHost ?? {
        getStatus: vi.fn(() => ({
            loaded: false,
            loadedPairs: [],
            pid: null,
            idleTimeoutMs: 300_000,
        })),
        unload: vi.fn(async () => undefined),
    };

    const controller = new BergamotIpcController({
        app,
        ipcMain,
        appUpdateServices: {},
        categoryState: {},
        languagePackServices: {},
        libraryState: {},
        playtimeSessionManager: {},
        saveFolderResolver: {},
        saveEditorService: {},
        translationService: {},
        startupServices: {},
        defaultGamesDir: '/games',
        paths: overrides.paths ?? undefined,
        platform: overrides.platform,
        bergamotModelManager,
        bergamotWorkerHost,
        now: overrides.now,
    });
    controller.registerHandlers();

    return {
        controller,
        handlers,
        app,
        bergamotModelManager,
        bergamotWorkerHost,
    };
}

function createMockEvent(opts?: { destroyed?: boolean; frameUrl?: string }) {
    const sent: Array<{ channel: string; payload: BergamotDownloadProgressEvent }> = [];
    const send = vi.fn((channel: string, payload: BergamotDownloadProgressEvent) => {
        sent.push({ channel, payload });
    });
    const isDestroyed = vi.fn(() => Boolean(opts?.destroyed));
    return {
        event: {
            sender: { send, isDestroyed },
            ...(opts?.frameUrl ? { senderFrame: { url: opts.frameUrl } } : {}),
        },
        sent,
        send,
        isDestroyed,
    };
}

describe('BergamotIpcController', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('lists models via save-editor:bergamot-list-models', async () => {
        const expected = createSampleModels(true);
        const { handlers, bergamotModelManager } = createHarness({
            bergamotModelManager: {
                listModels: vi.fn(async () => expected),
                downloadModel: vi.fn(),
                deleteModel: vi.fn(),
            },
        });

        const res = await handlers.get('save-editor:bergamot-list-models')!({});
        expect(res).toEqual(expected);
        expect(bergamotModelManager.listModels).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid pairId across download, cancel, and delete with sanitized console.warn', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { handlers, bergamotModelManager } = createHarness();

        const downloadHandler = handlers.get('save-editor:bergamot-download-model')!;
        const cancelHandler = handlers.get('save-editor:bergamot-cancel-download')!;
        const deleteHandler = handlers.get('save-editor:bergamot-delete-model')!;

        const badIds: unknown[] = ['../ja-en', 'C:\\Users\\alice\\evil', 'JA-EN', '', null, 123];
        for (const badId of badIds) {
            await expect(downloadHandler({}, badId)).rejects.toThrow('invalid-pair-id');
            await expect(cancelHandler({}, badId)).rejects.toThrow('invalid-pair-id');
            await expect(deleteHandler({}, badId)).rejects.toThrow('invalid-pair-id');
        }

        expect(bergamotModelManager.downloadModel).not.toHaveBeenCalled();
        expect(bergamotModelManager.deleteModel).not.toHaveBeenCalled();

        const warnJson = JSON.stringify(warnSpy.mock.calls);
        expect(warnJson).not.toContain('alice');
        expect(warnJson).toContain('<USER_DIR>');
    });

    it('rejects requests from disallowed senderFrame when allowedHtmlPath is configured', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { handlers, bergamotModelManager } = createHarness({
            paths: { indexHtmlPath: '/app/dist/index.html' },
            platform: 'linux',
        });

        const { event: badEvent } = createMockEvent({ frameUrl: 'https://evil.example.com/index.html' });
        await expect(handlers.get('save-editor:bergamot-list-models')!(badEvent)).rejects.toThrow(
            'disallowed-sender-frame'
        );
        expect(bergamotModelManager.listModels).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();

        const { event: goodEvent } = createMockEvent({ frameUrl: 'file:///app/dist/index.html' });
        await expect(handlers.get('save-editor:bergamot-list-models')!(goodEvent)).resolves.toEqual(
            createSampleModels(false)
        );
    });

    it('rejects concurrent download for same pairId without overwriting or clearing active AbortController', async () => {
        const firstDeferred = createDeferred<any>();
        let capturedSignal: AbortSignal | undefined;

        const downloadModel = vi.fn(async (_pairId: string, opts?: { signal?: AbortSignal }) => {
            capturedSignal = opts?.signal;
            return await firstDeferred.promise;
        });

        const { handlers } = createHarness({
            bergamotModelManager: {
                listModels: vi.fn(async () => createSampleModels(false)),
                downloadModel,
                deleteModel: vi.fn(async () => undefined),
            },
        });

        const downloadHandler = handlers.get('save-editor:bergamot-download-model')!;
        const cancelHandler = handlers.get('save-editor:bergamot-cancel-download')!;
        const deleteHandler = handlers.get('save-editor:bergamot-delete-model')!;

        const { event, sent } = createMockEvent();
        const firstPromise = downloadHandler(event, 'ja-en');

        // Duplicate concurrent download must reject immediately without calling downloadModel a second time
        await expect(downloadHandler(event, 'ja-en')).rejects.toThrow('Model download already in progress for ja-en');
        expect(downloadModel).toHaveBeenCalledTimes(1);

        // First download's AbortController must still be registered: delete-model must reject
        await expect(deleteHandler({}, 'ja-en')).rejects.toThrow('Model download already in progress for ja-en');

        // And cancel-download must still abort the first download's AbortController
        const cancelRes = await cancelHandler({}, 'ja-en');
        expect(cancelRes).toEqual({ cancelled: true });
        expect(capturedSignal?.aborted).toBe(true);

        const abortErr = new Error('Operation aborted');
        abortErr.name = 'AbortError';
        firstDeferred.reject(abortErr);

        await expect(firstPromise).resolves.toEqual({ ok: false, cancelled: true });
        expect(sent.map((e) => e.payload)).toEqual([{ pairId: 'ja-en', status: 'cancelled' }]);
    });

    it('throttles downloading progress via injectable now clock and flushes verifying/completed immediately', async () => {
        let nowMs = 0;
        const downloadModel = vi.fn(async (pairId: string, opts?: { onProgress?: (p: any) => void }) => {
            // t=0, 0.0% -> emitted (first event)
            opts?.onProgress?.({ pairId, downloadedBytes: 0, totalBytes: 1000, percent: 0 });
            // t=20, 0.4% -> coalesced (<100ms and <1% delta)
            nowMs = 20;
            opts?.onProgress?.({ pairId, downloadedBytes: 4, totalBytes: 1000, percent: 0.4 });
            // t=50, 1.2% -> emitted (>=1% delta even though <100ms)
            nowMs = 50;
            opts?.onProgress?.({ pairId, downloadedBytes: 12, totalBytes: 1000, percent: 1.2 });
            // t=90, 1.8% -> coalesced (<100ms since 50 and floor(1.8) === 1)
            nowMs = 90;
            opts?.onProgress?.({ pairId, downloadedBytes: 18, totalBytes: 1000, percent: 1.8 });
            // t=150, 1.9% -> emitted (>=100ms since 50 even though <1% delta)
            nowMs = 150;
            opts?.onProgress?.({ pairId, downloadedBytes: 19, totalBytes: 1000, percent: 1.9 });
            // t=155, verifying -> emitted immediately despite <100ms
            nowMs = 155;
            opts?.onProgress?.({
                pairId,
                status: 'verifying',
                downloadedBytes: 1000,
                totalBytes: 1000,
                percent: 100,
            });

            return {
                pairId,
                dir: `/models/${pairId}`,
                sizeBytes: 1000,
                files: { model: `/models/${pairId}/model.bin` },
            };
        });

        const { handlers } = createHarness({
            now: () => nowMs,
            bergamotModelManager: {
                listModels: vi.fn(async () => createSampleModels(true)),
                downloadModel,
                deleteModel: vi.fn(async () => undefined),
            },
        });

        const { event, sent } = createMockEvent();
        const res = await handlers.get('save-editor:bergamot-download-model')!(event, 'ja-en');
        expect(res).toEqual({ ok: true, sizeBytes: 1000 });

        expect(sent.every((e) => e.channel === 'save-editor:bergamot-download-progress')).toBe(true);
        expect(sent.map((e) => e.payload)).toEqual([
            { pairId: 'ja-en', status: 'downloading', downloadedBytes: 0, totalBytes: 1000, percent: 0 },
            { pairId: 'ja-en', status: 'downloading', downloadedBytes: 12, totalBytes: 1000, percent: 1.2 },
            { pairId: 'ja-en', status: 'downloading', downloadedBytes: 19, totalBytes: 1000, percent: 1.9 },
            { pairId: 'ja-en', status: 'verifying', downloadedBytes: 1000, totalBytes: 1000, percent: 100 },
            { pairId: 'ja-en', status: 'completed', sizeBytes: 1000 },
        ]);
    });

    it('aborts all active downloads on app before-quit', async () => {
        const d1 = createDeferred<any>();
        const d2 = createDeferred<any>();
        const signals = new Map<string, AbortSignal>();

        const downloadModel = vi.fn(async (pairId: string, opts?: { signal?: AbortSignal }) => {
            if (opts?.signal) {
                signals.set(pairId, opts.signal);
            }
            return pairId === 'ja-en' ? await d1.promise : await d2.promise;
        });

        const { handlers, app } = createHarness({
            bergamotModelManager: {
                listModels: vi.fn(async () => createSampleModels(false)),
                downloadModel,
                deleteModel: vi.fn(async () => undefined),
            },
        });

        const downloadHandler = handlers.get('save-editor:bergamot-download-model')!;
        const { event } = createMockEvent();
        const p1 = downloadHandler(event, 'ja-en');
        const p2 = downloadHandler(event, 'en-vi');

        // Rejected duplicate call must not disrupt active controller for before-quit
        await expect(downloadHandler(event, 'ja-en')).rejects.toThrow('Model download already in progress for ja-en');

        app.emit('before-quit');

        expect(signals.get('ja-en')?.aborted).toBe(true);
        expect(signals.get('en-vi')?.aborted).toBe(true);

        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        d1.reject(abortErr);
        d2.reject(abortErr);

        await expect(p1).resolves.toEqual({ ok: false, cancelled: true });
        await expect(p2).resolves.toEqual({ ok: false, cancelled: true });
    });

    it('completes without throwing when event.sender.isDestroyed() is true', async () => {
        const downloadModel = vi.fn(async (pairId: string, opts?: { onProgress?: (p: any) => void }) => {
            opts?.onProgress?.({ pairId, downloadedBytes: 500, totalBytes: 1000, percent: 50 });
            opts?.onProgress?.({
                pairId,
                status: 'verifying',
                downloadedBytes: 1000,
                totalBytes: 1000,
                percent: 100,
            });
            return {
                pairId,
                dir: `/models/${pairId}`,
                sizeBytes: 1000,
                files: { model: `/models/${pairId}/model.bin` },
            };
        });

        const { handlers } = createHarness({
            bergamotModelManager: {
                listModels: vi.fn(async () => createSampleModels(true)),
                downloadModel,
                deleteModel: vi.fn(async () => undefined),
            },
        });

        const { event, send } = createMockEvent({ destroyed: true });
        await expect(handlers.get('save-editor:bergamot-download-model')!(event, 'ja-en')).resolves.toEqual({
            ok: true,
            sizeBytes: 1000,
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('unloads a loaded worker before deleting and rejects concurrent download while unload is pending', async () => {
        const unloadDeferred = createDeferred<void>();
        const callOrder: string[] = [];
        let loadedPairs = ['ja-en'];

        const bergamotWorkerHost = {
            getStatus: vi.fn(() => ({
                loaded: loadedPairs.length > 0,
                loadedPairs: [...loadedPairs],
                pid: loadedPairs.length > 0 ? 1234 : null,
                idleTimeoutMs: 300_000,
            })),
            unload: vi.fn(async () => {
                callOrder.push('unload:start');
                await unloadDeferred.promise;
                loadedPairs = [];
                callOrder.push('unload:end');
            }),
        };

        const bergamotModelManager = {
            listModels: vi.fn(async () => createSampleModels(false)),
            downloadModel: vi.fn(async () => {
                callOrder.push('downloadModel');
                return { pairId: 'ja-en', dir: '/m', sizeBytes: 1, files: { model: '/m/a' } };
            }),
            deleteModel: vi.fn(async () => {
                callOrder.push('deleteModel');
            }),
        };

        const { handlers } = createHarness({ bergamotModelManager, bergamotWorkerHost });
        const deleteHandler = handlers.get('save-editor:bergamot-delete-model')!;
        const downloadHandler = handlers.get('save-editor:bergamot-download-model')!;

        const deletePromise = deleteHandler({}, 'ja-en');

        // While unload() is pending, download-model and duplicate delete-model must both be rejected
        await expect(downloadHandler(createMockEvent().event, 'ja-en')).rejects.toThrow(
            'Model deletion already in progress for ja-en'
        );
        await expect(deleteHandler({}, 'ja-en')).rejects.toThrow('Model deletion already in progress for ja-en');
        expect(bergamotModelManager.downloadModel).not.toHaveBeenCalled();

        unloadDeferred.resolve();
        const result = await deletePromise;

        expect(callOrder).toEqual(['unload:start', 'unload:end', 'deleteModel']);
        expect(result).toEqual({
            models: createSampleModels(false),
            runtimeStatus: {
                loaded: false,
                loadedPairs: [],
                idleTimeoutMs: 300_000,
            },
        });
    });

    it('sanitizes user paths in rejected IPC errors, progress error events, and structured console.error logs', async () => {
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fsErr = new Error('EACCES: permission denied, open C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\ja-en');
        fsErr.stack = 'Error: EACCES\n    at C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\app.js:12:3';

        const { handlers } = createHarness({
            bergamotModelManager: {
                listModels: vi.fn(async () => {
                    throw fsErr;
                }),
                downloadModel: vi.fn(async () => {
                    throw fsErr;
                }),
                deleteModel: vi.fn(async () => {
                    throw fsErr;
                }),
            },
        });

        // Download failure sanitizes IPC error, progress error event, and console.error
        const { event, sent } = createMockEvent();
        await expect(handlers.get('save-editor:bergamot-download-model')!(event, 'ja-en')).rejects.toSatisfy(
            (e: Error) => {
                expect(e.message).not.toContain('alice');
                expect(e.message).toContain('<USER_DIR>');
                return true;
            }
        );
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.status).toBe('error');
        if (sent[0].payload.status === 'error') {
            expect(sent[0].payload.message).not.toContain('alice');
            expect(sent[0].payload.message).toContain('<USER_DIR>');
        }

        // Delete failure sanitizes IPC error and console.error
        await expect(handlers.get('save-editor:bergamot-delete-model')!({}, 'ja-en')).rejects.toSatisfy((e: Error) => {
            expect(e.message).not.toContain('alice');
            expect(e.message).toContain('<USER_DIR>');
            return true;
        });

        // List failure sanitizes IPC error and console.error
        await expect(handlers.get('save-editor:bergamot-list-models')!({})).rejects.toSatisfy((e: Error) => {
            expect(e.message).not.toContain('alice');
            expect(e.message).toContain('<USER_DIR>');
            return true;
        });

        expect(errSpy).toHaveBeenCalledTimes(3);
        const errJson = JSON.stringify(errSpy.mock.calls);
        expect(errJson).not.toContain('alice');
        expect(errJson).toContain('<USER_DIR>');
    });

    it('reports runtime status and unloads worker via save-editor:bergamot-runtime-status and save-editor:bergamot-unload', async () => {
        let loaded = true;
        let loadedPairs = ['ja-en', 'en-vi'];
        const bergamotWorkerHost = {
            getStatus: vi.fn(() => ({
                loaded,
                loadedPairs: [...loadedPairs],
                pid: loaded ? 4321 : null,
                idleTimeoutMs: 180_000,
            })),
            unload: vi.fn(async () => {
                loaded = false;
                loadedPairs = [];
            }),
        };

        const { handlers } = createHarness({ bergamotWorkerHost });

        expect(await handlers.get('save-editor:bergamot-runtime-status')!({})).toEqual({
            loaded: true,
            loadedPairs: ['ja-en', 'en-vi'],
            idleTimeoutMs: 180_000,
        });

        expect(await handlers.get('save-editor:bergamot-unload')!({})).toEqual({
            loaded: false,
            loadedPairs: [],
            idleTimeoutMs: 180_000,
        });
        expect(bergamotWorkerHost.unload).toHaveBeenCalledTimes(1);
    });
});
