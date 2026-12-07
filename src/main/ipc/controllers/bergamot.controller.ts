import type { IpcMainInvokeEvent } from 'electron';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type {
    BergamotDownloadProgressEvent,
    BergamotModelListItem,
    BergamotRuntimeStatus,
} from '../../../shared/types/ipc';
import {
    DEFAULT_WORKER_IDLE_TIMEOUT_MS,
    type BergamotWorkerHost,
} from '../../save-editor/bergamot/bergamot-worker-host';
import { isValidPairId } from '../../save-editor/bergamot/model-manifest';
import type { BergamotDownloadProgress } from '../../save-editor/bergamot/model-manager';
import { isAllowedWindowNavigation } from '../../window/navigation-guard';
import type { RegisterIpcOptions } from '../types';

const PROGRESS_THROTTLE_MS = 100;

type BergamotManagerProgress = BergamotDownloadProgress & {
    readonly status?: 'downloading' | 'verifying';
};

export class BergamotIpcController {
    private readonly activeDownloads = new Map<string, AbortController>();
    private readonly deletingPairs = new Set<string>();
    private readonly now: () => number;
    private beforeQuitBound = false;

    constructor(private readonly options: RegisterIpcOptions) {
        this.now = options.now ?? (() => performance.now());
    }

    public registerHandlers(): void {
        const { ipcMain, bergamotModelManager, bergamotWorkerHost } = this.options;
        if (!ipcMain) {
            return;
        }

        if (!this.beforeQuitBound && typeof this.options.app?.on === 'function') {
            this.options.app.on('before-quit', () => {
                for (const controller of this.activeDownloads.values()) {
                    controller.abort();
                }
                this.activeDownloads.clear();
            });
            this.beforeQuitBound = true;
        }

        ipcMain.handle('save-editor:bergamot-list-models', async (event): Promise<BergamotModelListItem[]> => {
            const channel = 'save-editor:bergamot-list-models';
            this.assertAllowedSenderFrame(event, channel);
            if (!bergamotModelManager) {
                throw new Error('bergamot-model-manager-unavailable');
            }
            try {
                return await bergamotModelManager.listModels();
            } catch (err: unknown) {
                this.logAndRethrow(channel, undefined, err);
            }
        });

        ipcMain.handle(
            'save-editor:bergamot-download-model',
            async (event, pairId: unknown): Promise<{ ok: boolean; sizeBytes?: number; cancelled?: boolean }> => {
                const channel = 'save-editor:bergamot-download-model';
                this.assertAllowedSenderFrame(event, channel);
                const validPairId = this.assertValidPairId(pairId, channel);
                if (!bergamotModelManager) {
                    throw new Error('bergamot-model-manager-unavailable');
                }
                if (this.deletingPairs.has(validPairId)) {
                    throw new Error(`Model deletion already in progress for ${validPairId}`);
                }
                if (this.activeDownloads.has(validPairId)) {
                    throw new Error(`Model download already in progress for ${validPairId}`);
                }

                const controller = new AbortController();
                this.activeDownloads.set(validPairId, controller);

                let lastEmitAt = -Infinity;
                let lastPercent = -1;

                const emitProgress = (payload: BergamotDownloadProgressEvent): void => {
                    if (!event?.sender?.isDestroyed?.()) {
                        event?.sender?.send?.('save-editor:bergamot-download-progress', payload);
                    }
                };

                try {
                    const installed = await bergamotModelManager.downloadModel(validPairId, {
                        signal: controller.signal,
                        onProgress: (progress: BergamotManagerProgress) => {
                            if (progress.status === 'verifying') {
                                emitProgress({
                                    pairId: validPairId,
                                    status: 'verifying',
                                    downloadedBytes: progress.downloadedBytes,
                                    totalBytes: progress.totalBytes,
                                    percent: progress.percent,
                                });
                                return;
                            }
                            const nowMs = this.now();
                            const flooredPercent = Math.floor(progress.percent);
                            if (nowMs - lastEmitAt >= PROGRESS_THROTTLE_MS || flooredPercent - lastPercent >= 1) {
                                lastEmitAt = nowMs;
                                lastPercent = flooredPercent;
                                emitProgress({
                                    pairId: validPairId,
                                    status: 'downloading',
                                    downloadedBytes: progress.downloadedBytes,
                                    totalBytes: progress.totalBytes,
                                    percent: progress.percent,
                                });
                            }
                        },
                    });
                    emitProgress({
                        pairId: validPairId,
                        status: 'completed',
                        sizeBytes: installed.sizeBytes,
                    });
                    return { ok: true, sizeBytes: installed.sizeBytes };
                } catch (err: unknown) {
                    if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
                        emitProgress({ pairId: validPairId, status: 'cancelled' });
                        return { ok: false, cancelled: true };
                    }
                    const safeMsg = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
                    emitProgress({ pairId: validPairId, status: 'error', message: safeMsg });
                    this.logAndRethrow(channel, validPairId, err);
                } finally {
                    if (this.activeDownloads.get(validPairId) === controller) {
                        this.activeDownloads.delete(validPairId);
                    }
                }
            }
        );

        ipcMain.handle(
            'save-editor:bergamot-cancel-download',
            async (event, pairId: unknown): Promise<{ cancelled: boolean }> => {
                const channel = 'save-editor:bergamot-cancel-download';
                this.assertAllowedSenderFrame(event, channel);
                const validPairId = this.assertValidPairId(pairId, channel);
                try {
                    const controller = this.activeDownloads.get(validPairId);
                    if (!controller) {
                        return { cancelled: false };
                    }
                    controller.abort();
                    return { cancelled: true };
                } catch (err: unknown) {
                    this.logAndRethrow(channel, validPairId, err);
                }
            }
        );

        ipcMain.handle(
            'save-editor:bergamot-delete-model',
            async (
                event,
                pairId: unknown
            ): Promise<{ models: BergamotModelListItem[]; runtimeStatus: BergamotRuntimeStatus }> => {
                const channel = 'save-editor:bergamot-delete-model';
                this.assertAllowedSenderFrame(event, channel);
                const validPairId = this.assertValidPairId(pairId, channel);
                if (!bergamotModelManager) {
                    throw new Error('bergamot-model-manager-unavailable');
                }
                if (this.activeDownloads.has(validPairId)) {
                    throw new Error(`Model download already in progress for ${validPairId}`);
                }
                if (this.deletingPairs.has(validPairId)) {
                    throw new Error(`Model deletion already in progress for ${validPairId}`);
                }

                this.deletingPairs.add(validPairId);
                try {
                    if (bergamotWorkerHost) {
                        const status = bergamotWorkerHost.getStatus();
                        if (status.loadedPairs.includes(validPairId)) {
                            await bergamotWorkerHost.unload();
                        }
                    }
                    await bergamotModelManager.deleteModel(validPairId);
                    const models = await bergamotModelManager.listModels();
                    return {
                        models,
                        runtimeStatus: this.toRuntimeStatus(bergamotWorkerHost),
                    };
                } catch (err: unknown) {
                    this.logAndRethrow(channel, validPairId, err);
                } finally {
                    this.deletingPairs.delete(validPairId);
                }
            }
        );

        ipcMain.handle('save-editor:bergamot-runtime-status', async (event): Promise<BergamotRuntimeStatus> => {
            const channel = 'save-editor:bergamot-runtime-status';
            this.assertAllowedSenderFrame(event, channel);
            try {
                return this.toRuntimeStatus(bergamotWorkerHost);
            } catch (err: unknown) {
                this.logAndRethrow(channel, undefined, err);
            }
        });

        ipcMain.handle('save-editor:bergamot-unload', async (event): Promise<BergamotRuntimeStatus> => {
            const channel = 'save-editor:bergamot-unload';
            this.assertAllowedSenderFrame(event, channel);
            try {
                if (bergamotWorkerHost) {
                    await bergamotWorkerHost.unload();
                }
                return this.toRuntimeStatus(bergamotWorkerHost);
            } catch (err: unknown) {
                this.logAndRethrow(channel, undefined, err);
            }
        });
    }

    private toRuntimeStatus(host: BergamotWorkerHost | undefined): BergamotRuntimeStatus {
        if (!host) {
            return {
                loaded: false,
                loadedPairs: [],
                idleTimeoutMs: DEFAULT_WORKER_IDLE_TIMEOUT_MS,
            };
        }
        const status = host.getStatus();
        return {
            loaded: status.loaded,
            loadedPairs: [...status.loadedPairs],
            idleTimeoutMs: status.idleTimeoutMs,
        };
    }

    private assertAllowedSenderFrame(event: IpcMainInvokeEvent | undefined, channel: string): void {
        const frameUrl = event?.senderFrame?.url;
        if (!frameUrl) {
            return;
        }
        const allowedHtmlPath = this.options.paths?.indexHtmlPath ?? this.options.paths?.saveEditorHtmlPath;
        const devServerUrl = process.env.VITE_DEV_SERVER_URL;
        if (!allowedHtmlPath && !devServerUrl) {
            return;
        }
        if (
            !isAllowedWindowNavigation(frameUrl, {
                devServerUrl,
                allowedHtmlPath,
                platform: this.options.platform,
            })
        ) {
            console.warn(`[IPC][${channel}] Rejected request from disallowed frame:`, sanitizeUserPaths(frameUrl));
            throw new Error('disallowed-sender-frame');
        }
    }

    private assertValidPairId(pairId: unknown, channel: string): string {
        if (typeof pairId !== 'string' || !isValidPairId(pairId)) {
            console.warn(
                `[IPC][${channel}] Invalid pairId:`,
                typeof pairId === 'string' ? sanitizeUserPaths(pairId) : typeof pairId
            );
            throw new Error('invalid-pair-id');
        }
        return pairId;
    }

    private logAndRethrow(channel: string, pairId: unknown, err: unknown): never {
        const safeMsg = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
        console.error(`[IPC][${channel}] Handler failed:`, {
            pairId: typeof pairId === 'string' ? sanitizeUserPaths(pairId) : pairId,
            error: safeMsg,
            stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
        });
        throw new Error(safeMsg, { cause: err });
    }
}
