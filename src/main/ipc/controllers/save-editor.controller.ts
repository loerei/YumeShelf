import fs from 'node:fs';
import path from 'path';
import { BrowserWindow, BrowserWindow as electronBrowserWindow, dialog as electronDialog, shell as electronShell } from 'electron';
import { TranslationError, redactSecrets, validateEndpointUrl } from '@yumeshelf/translator';
import type { SaveEditorTranslationConfig, TranslationErrorCode } from '@yumeshelf/translator/types';
import { RegisterIpcOptions } from '../types';
import { CircularRingBuffer } from '../../../shared/ring-buffer';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../../shared/path-sanitizer';
import { VALID_TRANSLATION_ERROR_CODES, encodeTranslationIpcError } from '../../../shared/translation-error-wire';
import { attachWindowNavigationGuard } from '../../window/navigation-guard';
import type { UpdateTranslationConfigPatch } from '../../save-editor/translation-orchestrator';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_FILENAME_REGEX = /^(?!(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$)[^\\/:*?"<>|\x00-\x1f]+(?<![. ])$/i;
const QUALIFIED_KEY_REGEX = /^[a-zA-Z0-9_-]+:[^\0\r\n\t]+$/;
const BCP47_REGEX = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;

const ALLOWED_SAVE_OPTIONS = new Set([
    'outerKey',
    'outerIv',
    'innerKey',
    'innerIv',
    'rawPlaintextFields',
    'earlyExit',
    'stalenessTimeoutMs',
    'isUpdates',
    'createBackup',
    'encoding',
    'maxBufferSizeBytes',
    'allowLargeSaves',
]);

function isValidGameKey(gameKey: unknown): gameKey is string {
    if (typeof gameKey !== 'string') return false;
    if (!gameKey.trim()) return false;
    if (/[\\\x00-\x1f]/.test(gameKey)) return false;
    if (gameKey.startsWith('/') || gameKey.endsWith('/')) return false;
    const segments = gameKey.split('/');
    for (const seg of segments) {
        const segTrimmed = seg.trim();
        if (!segTrimmed || seg === '.' || seg === '..' || segTrimmed === '.' || segTrimmed === '..' || DANGEROUS_KEYS.has(segTrimmed)) {
            return false;
        }
    }
    return true;
}

function isValidFileName(fileName: unknown): fileName is string {
    if (typeof fileName !== 'string' || !fileName) return false;
    if (DANGEROUS_KEYS.has(fileName)) return false;
    return SAFE_FILENAME_REGEX.test(fileName);
}

function sanitizeSaveOptions(
    rawOptions: any,
    opts?: { allowPassword?: boolean }
): Record<string, any> {
    const safeOptions = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
    const sanitized: Record<string, any> = {};
    for (const key of Object.keys(safeOptions)) {
        if (DANGEROUS_KEYS.has(key)) {
            continue;
        }
        if (ALLOWED_SAVE_OPTIONS.has(key)) {
            sanitized[key] = safeOptions[key];
        }
    }
    if (opts?.allowPassword === true && typeof safeOptions.password === 'string') {
        sanitized.password = safeOptions.password;
    }
    return sanitized;
}

const VALID_TRANSLATION_PROVIDERS = new Set<SaveEditorTranslationConfig['provider']>([
    'google-gtx',
    'azure',
    'deepl',
    'openai',
    'bergamot',
]);
const EXTRA_SECRET_KEYS = ['apiKey', 'secret', 'token', 'password', 'key'];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectSecretsFromObject(obj: Record<string, unknown>, out: string[]): void {
    for (const k of EXTRA_SECRET_KEYS) {
        const v = obj[k];
        if (typeof v === 'string' && v.trim().length > 0) {
            out.push(v.trim());
        }
    }
}

function parseTranslationConfigPatch(
    payload: unknown,
    allowUndefined: boolean
): { patch?: UpdateTranslationConfigPatch; secrets: string[] } {
    if (payload === undefined) {
        if (allowUndefined) {
            return { patch: undefined, secrets: [] };
        }
        throw new Error('invalid-payload');
    }
    if (!isPlainRecord(payload)) {
        throw new Error('invalid-payload');
    }

    const secrets: string[] = [];
    collectSecretsFromObject(payload, secrets);

    let provider: SaveEditorTranslationConfig['provider'] | undefined;
    if (payload.provider !== undefined) {
        if (typeof payload.provider !== 'string' || !VALID_TRANSLATION_PROVIDERS.has(payload.provider as SaveEditorTranslationConfig['provider'])) {
            throw new Error('invalid-provider');
        }
        provider = payload.provider as SaveEditorTranslationConfig['provider'];
    }

    let apiKey: string | undefined;
    if (payload.apiKey !== undefined) {
        if (typeof payload.apiKey !== 'string' || payload.apiKey.length > 2048 || /[\0\r\n]/.test(payload.apiKey)) {
            throw new Error('invalid-api-key');
        }
        apiKey = payload.apiKey;
    }

    let clearApiKey: boolean | undefined;
    if (payload.clearApiKey !== undefined) {
        if (typeof payload.clearApiKey !== 'boolean') {
            throw new Error('invalid-payload');
        }
        clearApiKey = payload.clearApiKey;
    }

    let azure: SaveEditorTranslationConfig['azure'] | undefined;
    if (payload.azure !== undefined) {
        if (!isPlainRecord(payload.azure)) {
            throw new Error('invalid-payload');
        }
        const regionRaw = payload.azure.region;
        if (typeof regionRaw !== 'string' || regionRaw.length > 256) {
            throw new Error('invalid-payload');
        }
        let endpoint: string | undefined;
        if (payload.azure.endpoint !== undefined) {
            if (typeof payload.azure.endpoint !== 'string' || payload.azure.endpoint.length > 1024) {
                throw new Error('invalid-endpoint');
            }
            const trimmed = payload.azure.endpoint.trim();
            if (trimmed.length > 0) {
                validateEndpointUrl(trimmed, { allowLoopbackHttp: false });
                endpoint = trimmed;
            }
        }
        azure = {
            region: regionRaw.trim(),
            ...(endpoint !== undefined ? { endpoint } : {}),
        };
    }

    let deepl: SaveEditorTranslationConfig['deepl'] | undefined;
    if (payload.deepl !== undefined) {
        if (!isPlainRecord(payload.deepl)) {
            throw new Error('invalid-payload');
        }
        let tier: 'auto' | 'free' | 'pro' | undefined;
        if (payload.deepl.tier !== undefined) {
            if (payload.deepl.tier !== 'auto' && payload.deepl.tier !== 'free' && payload.deepl.tier !== 'pro') {
                throw new Error('invalid-payload');
            }
            tier = payload.deepl.tier;
        }
        let endpoint: string | undefined;
        if (payload.deepl.endpoint !== undefined) {
            if (typeof payload.deepl.endpoint !== 'string' || payload.deepl.endpoint.length > 1024) {
                throw new Error('invalid-endpoint');
            }
            const trimmed = payload.deepl.endpoint.trim();
            if (trimmed.length > 0) {
                validateEndpointUrl(trimmed, { allowLoopbackHttp: false });
                endpoint = trimmed;
            }
        }
        deepl = {
            ...(tier !== undefined ? { tier } : {}),
            ...(endpoint !== undefined ? { endpoint } : {}),
        };
    }

    let openai: SaveEditorTranslationConfig['openai'] | undefined;
    if (payload.openai !== undefined) {
        if (!isPlainRecord(payload.openai)) {
            throw new Error('invalid-payload');
        }
        if (typeof payload.openai.baseUrl !== 'string' || payload.openai.baseUrl.length > 1024) {
            throw new Error('invalid-endpoint');
        }
        const trimmedBaseUrl = payload.openai.baseUrl.trim();
        if (trimmedBaseUrl.length > 0) {
            validateEndpointUrl(trimmedBaseUrl, { allowLoopbackHttp: true });
        }
        if (typeof payload.openai.model !== 'string' || payload.openai.model.length > 256) {
            throw new Error('invalid-payload');
        }
        openai = {
            baseUrl: trimmedBaseUrl,
            model: payload.openai.model.trim(),
        };
    }

    let bergamot: SaveEditorTranslationConfig['bergamot'] | undefined;
    if (payload.bergamot !== undefined) {
        if (!isPlainRecord(payload.bergamot)) {
            throw new Error('invalid-payload');
        }
        let idleTimeoutMs: number | undefined;
        if (payload.bergamot.idleTimeoutMs !== undefined) {
            if (
                typeof payload.bergamot.idleTimeoutMs !== 'number' ||
                !Number.isFinite(payload.bergamot.idleTimeoutMs) ||
                payload.bergamot.idleTimeoutMs <= 0
            ) {
                throw new Error('invalid-payload');
            }
            idleTimeoutMs = payload.bergamot.idleTimeoutMs;
        }
        bergamot = {
            ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
        };
    }

    return {
        patch: {
            ...(provider !== undefined ? { provider } : {}),
            ...(azure !== undefined ? { azure } : {}),
            ...(deepl !== undefined ? { deepl } : {}),
            ...(openai !== undefined ? { openai } : {}),
            ...(bergamot !== undefined ? { bergamot } : {}),
            ...(apiKey !== undefined ? { apiKey } : {}),
            ...(clearApiKey !== undefined ? { clearApiKey } : {}),
        },
        secrets,
    };
}

function stripDangerousTranslationKeys(input: Record<string, string>): Record<string, string> {
    const clean: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(input)) {
        if (!DANGEROUS_KEYS.has(k) && typeof v === 'string') {
            clean[k] = v;
        }
    }
    return { ...clean };
}

function collectRawDraftSecrets(payload: unknown): string[] {
    const secrets: string[] = [];
    if (isPlainRecord(payload)) {
        collectSecretsFromObject(payload, secrets);
    }
    return secrets;
}

function toConfigStatusDto(status: {
    config: SaveEditorTranslationConfig;
    secretStatus: {
        persistenceMode: 'os-keychain' | 'session-memory';
        configured: Record<'azure' | 'deepl' | 'openai', boolean>;
    };
}) {
    return {
        config: status.config,
        persistenceMode: status.secretStatus.persistenceMode,
        configured: status.secretStatus.configured,
    };
}

function extractTranslationErrorCode(err: unknown): TranslationErrorCode {
    if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
        const code = (err as { code: string }).code as TranslationErrorCode;
        if (VALID_TRANSLATION_ERROR_CODES.has(code)) {
            return code;
        }
    }
    if (err instanceof Error) {
        if (err.message === 'invalid-endpoint') {
            return 'INVALID_ENDPOINT';
        }
        if (err.message === 'invalid-api-key') {
            return 'AUTH_FAILED';
        }
    }
    return 'UPSTREAM_ERROR';
}

export class SaveEditorIpcController {
    private readonly openWindows = new Map<string, BrowserWindow>();
    private readonly activeTranslations = new Map<string, AbortController>();
    private readonly logBuffer: CircularRingBuffer<string>;
    private isQuitting = false;
    private beforeQuitBound = false;

    constructor(private readonly options: RegisterIpcOptions) {
        const rawCapacity = this.options.diagnosticBufferCapacity;
        const capacity =
            typeof rawCapacity === 'number' && Number.isInteger(rawCapacity) && rawCapacity > 0
                ? rawCapacity
                : 500;
        this.logBuffer = new CircularRingBuffer<string>(capacity);
    }

    public getLogBuffer(_gameKey?: string): CircularRingBuffer<string> {
        return this.logBuffer;
    }

    public getLogEntries(gameKey?: string): string[] {
        const entries = this.logBuffer.toArray();
        const targetKey = gameKey ? sanitizeUserPaths(gameKey) : undefined;
        return targetKey ? entries.filter((e) => e.includes(`[${targetKey}]`)) : entries;
    }

    public registerHandlers(): void {
        const { ipcMain, libraryState, saveFolderResolver, saveEditorService, saveEditorTranslationOrchestrator } = this.options;
        if (!ipcMain) return;

        this.isQuitting = false;
        if (!this.beforeQuitBound && typeof this.options.app?.on === 'function') {
            this.options.app.on('before-quit', () => {
                this.isQuitting = true;
                for (const controller of this.activeTranslations.values()) {
                    controller.abort();
                }
                this.activeTranslations.clear();
            });
            this.beforeQuitBound = true;
        }

        ipcMain.handle('get-save-folder', async (_event, gameKey) => {
            console.log(`[IPC][get-save-folder] Received request for: ${sanitizeUserPaths(gameKey)}`);
            const record = await libraryState?.getGameRecord(gameKey);
            if (!record) {
                console.warn(`[IPC][get-save-folder] Could not resolve record for key: ${sanitizeUserPaths(gameKey)}`);
                return { path: null, engine: null, confidence: 'none' };
            }
            if (!record.exePath) {
                console.warn(`[IPC][get-save-folder] Record found but has no exePath: ${sanitizeUserPaths(record.name)}`);
                return { path: null, engine: null, confidence: 'none' };
            }
            console.log(`[IPC][get-save-folder] Resolved to record: ${sanitizeUserPaths(record.name)} (${sanitizeUserPaths(record.exePath)})`);
            return saveFolderResolver?.resolveSaveFolder(record.exePath, record.saveFolderOverride);
        });

        ipcMain.handle('save-editor:select-directory', async (_event) => {
            const dialog = this.options.dialog || electronDialog;
            if (!dialog?.showOpenDialog) {
                return { canceled: true, folderPath: null };
            }
            try {
                const BrowserWindowConstructor = this.options.browserWindow || electronBrowserWindow;
                const win = typeof BrowserWindowConstructor?.fromWebContents === 'function'
                    ? (BrowserWindowConstructor.fromWebContents(_event?.sender) || BrowserWindowConstructor.getFocusedWindow?.() || null)
                    : null;
                const result = win
                    ? await dialog.showOpenDialog(win, {
                        properties: ['openDirectory'],
                        title: 'Select Save Folder',
                    })
                    : await dialog.showOpenDialog({
                        properties: ['openDirectory'],
                        title: 'Select Save Folder',
                    });
                return {
                    canceled: Boolean(result?.canceled || !result?.filePaths?.length),
                    folderPath: result?.filePaths?.[0] || null,
                };
            } catch (err) {
                console.warn('[IPC][save-editor:select-directory] Dialog open failed:', err);
                return { canceled: true, folderPath: null };
            }
        });

        ipcMain.handle('save-editor:export-json', async (_event, payload) => {
            if (
                !payload ||
                typeof payload !== 'object' ||
                !isValidGameKey(payload.gameKey) ||
                typeof payload.defaultFileName !== 'string' ||
                !payload.defaultFileName.trim() ||
                typeof payload.content !== 'string'
            ) {
                return { ok: false, canceled: false, error: 'invalid-payload' };
            }

            const dialog = this.options.dialog || electronDialog;
            if (!dialog?.showSaveDialog) {
                return { ok: false, canceled: true };
            }

            const safeName = path.basename(payload.defaultFileName.trim()) || 'save.fields.json';
            let defaultPath = safeName;
            try {
                const record = await this.options.libraryState?.getGameRecord?.(payload.gameKey);
                if (record) {
                    const resolved = await this.options.saveFolderResolver?.resolveSaveFolder?.(
                        record.exePath,
                        record.saveFolderOverride
                    );
                    if (resolved?.path) {
                        defaultPath = path.join(resolved.path, safeName);
                    }
                }
            } catch (err) {
                console.warn('[IPC][save-editor:export-json] Failed to resolve save folder:', sanitizeUserPaths(err instanceof Error ? err.message : String(err)));
            }

            try {
                const BrowserWindowCtor = this.options.browserWindow || electronBrowserWindow;
                const win =
                    this.openWindows.get(payload.gameKey) ||
                    BrowserWindowCtor?.getFocusedWindow?.() ||
                    undefined;
                const dialogOptions: Electron.SaveDialogOptions = {
                    defaultPath,
                    filters: [{ name: 'JSON', extensions: ['json'] }],
                };
                const result = win
                    ? await dialog.showSaveDialog(win, dialogOptions)
                    : await dialog.showSaveDialog(dialogOptions);

                if (result?.canceled || !result?.filePath) {
                    return { ok: true, canceled: true };
                }

                const fsImpl = (this.options as { fsPromises?: typeof fs.promises }).fsPromises ?? fs.promises;
                await fsImpl.writeFile(result.filePath, payload.content, 'utf8');
                return { ok: true, canceled: false, filePath: sanitizeUserPaths(result.filePath) };
            } catch (err) {
                console.warn('[IPC][save-editor:export-json] Export failed:', sanitizeUserPaths(err instanceof Error ? err.message : String(err)));
                return {
                    ok: false,
                    canceled: false,
                    error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
                };
            }
        });

        ipcMain.handle('save-folder:open', async (_event, gameKey) => {
            try {
                if (!isValidGameKey(gameKey)) {
                    return { ok: false, error: 'invalid-payload' };
                }
                const shell = this.options.shell || electronShell;
                if (!shell?.openPath) return { ok: false, error: 'no-shell' };
                const record = await libraryState?.getGameRecord(gameKey);
                if (!record?.exePath) return { ok: false, error: 'no-record' };
                const resolved = await saveFolderResolver?.resolveSaveFolder(record.exePath, record.saveFolderOverride);
                if (resolved?.path && !resolved.overrideMissing) {
                    const normalizedPath = path.normalize(resolved.path);
                    const openError = await shell.openPath(normalizedPath);
                    if (openError) {
                        return { ok: false, error: openError };
                    }
                    return { ok: true, path: normalizedPath };
                }
                return { ok: false, error: resolved?.overrideMissing ? 'override-missing' : 'not-found' };
            } catch (err: any) {
                console.warn('[IPC][save-folder:open] Error opening save folder:', err);
                return { ok: false, error: err?.message || 'failed' };
            }
        });

        const handleSetSaveFolderOverride = async (_event: any, payload: any) => {
            try {
                const gameKey = payload?.gameKey;
                if (!isValidGameKey(gameKey)) {
                    return { ok: false, error: 'invalid-payload' };
                }
                if (payload?.folderPath !== null && typeof payload?.folderPath !== 'string') {
                    return { ok: false, error: 'invalid-payload' };
                }
                let folderPath = payload.folderPath === null ? '' : payload.folderPath.trim().replace(/\0|%00/g, '');
                if (folderPath) {
                    const isUnc = /^(\\\\|\/\/|\\\/|\/\\)/.test(folderPath) || (path.win32.isAbsolute(folderPath) && folderPath.startsWith('\\\\'));
                    const isAbsolute = path.isAbsolute(folderPath) || path.win32.isAbsolute(folderPath) || path.posix.isAbsolute(folderPath) || /^[a-zA-Z]:[\\/]/.test(folderPath);
                    if (isUnc || !isAbsolute) {
                        return { ok: false, error: 'invalid-payload' };
                    }
                    if (/^[a-zA-Z]:[\\/]/.test(folderPath)) {
                        folderPath = path.win32.normalize(folderPath);
                    } else {
                        folderPath = path.resolve(folderPath);
                    }
                }
                const result = await libraryState?.setSaveFolderOverride(gameKey, folderPath);
                if (!result || !result.ok) {
                    return { ok: false, error: 'game-not-found' };
                }
                return { ok: true, saveFolderOverride: folderPath || null };
            } catch (err: any) {
                console.warn('[IPC][set-save-folder-override] Error setting override:', err);
                return { ok: false, error: err?.message || 'failed' };
            }
        };

        ipcMain.handle('set-save-folder-override', handleSetSaveFolderOverride);
        ipcMain.handle('save-editor:set-save-folder-override', handleSetSaveFolderOverride);

        ipcMain.handle('save-editor:list-files', async (_event, gameKey) => {
            if (!isValidGameKey(gameKey)) {
                console.warn('[IPC][save-editor:list-files] Invalid gameKey:', {
                    gameKey: typeof gameKey === 'string' ? sanitizeUserPaths(gameKey) : typeof gameKey,
                });
                throw new Error('invalid-payload');
            }
            try {
                return await saveEditorService?.listSaveFiles(gameKey);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                console.error('[IPC][save-editor:list-files] Failed to list save files:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    error: sanitizeUserPaths(rawMsg),
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                });
                throw new Error(sanitizeUserPaths(rawMsg));
            }
        });

        const activeLoads = new Map<string, Set<() => void>>();

        ipcMain.handle('save-editor:load-data', async (event, payload: any) => {
            const { gameKey, fileName, earlyExit, stalenessTimeoutMs, options } =
                payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
            if (!isValidGameKey(gameKey) || !isValidFileName(fileName)) {
                console.warn('[IPC][save-editor:load-data] Invalid payload:', {
                    gameKey: typeof gameKey === 'string' ? sanitizeUserPaths(gameKey) : typeof gameKey,
                    fileName: typeof fileName === 'string' ? sanitizeUserPaths(fileName) : typeof fileName,
                });
                throw new Error('invalid-payload');
            }
            const key = `${gameKey}:${fileName}`;
            let cancelled = false;
            const abortController = new AbortController();
            const cancelFn = () => {
                cancelled = true;
                abortController.abort();
            };
            let loadSet = activeLoads.get(key);
            if (!loadSet) {
                loadSet = new Set();
                activeLoads.set(key, loadSet);
            }
            loadSet.add(cancelFn);

            const sanitizedOptions = sanitizeSaveOptions(options, { allowPassword: true });
            let resolvedEarlyExit = true;
            if (earlyExit !== undefined) {
                resolvedEarlyExit = Boolean(earlyExit);
            } else if (sanitizedOptions.earlyExit !== undefined) {
                resolvedEarlyExit = Boolean(sanitizedOptions.earlyExit);
            }

            let resolvedStalenessTimeoutMs = 10000;
            if (stalenessTimeoutMs !== undefined) {
                resolvedStalenessTimeoutMs = Number(stalenessTimeoutMs);
            } else if (sanitizedOptions.stalenessTimeoutMs !== undefined) {
                resolvedStalenessTimeoutMs = Number(sanitizedOptions.stalenessTimeoutMs);
            }

            const libConfig = await libraryState?.resolveLibraryConfig?.();
            const allowLarge =
                sanitizedOptions.allowLargeSaves === true || libConfig?.autoAllowLargeSaves === true;

            const mergedOptions = {
                ...sanitizedOptions,
                ...(allowLarge
                    ? { allowLargeSaves: true, maxBufferSizeBytes: Number.POSITIVE_INFINITY }
                    : {}),
                earlyExit: resolvedEarlyExit,
                stalenessTimeoutMs: resolvedStalenessTimeoutMs,
                onProgress: (prog: { current?: number; total?: number; percent?: number; unit?: string; pos?: number; totalBytes?: number; iterations?: number }) => {
                    if (!event?.sender?.isDestroyed?.()) {
                        const current = prog.current ?? prog.pos ?? 0;
                        const total = prog.total ?? prog.totalBytes ?? 0;
                        const percent = prog.percent ?? (total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0);
                        const unit = prog.unit ?? 'bytes';
                        event?.sender?.send?.('save-editor:load-progress', {
                            gameKey,
                            fileName,
                            current,
                            total,
                            percent,
                            unit,
                            pos: current,
                            totalBytes: total,
                        });
                    }
                },
                signal: abortController.signal,
                shouldCancel: () => cancelled,
            };

            try {
                const loaded = await saveEditorService?.loadSaveData(gameKey, fileName, mergedOptions);
                if (!loaded || typeof loaded !== 'object') {
                    return loaded;
                }
                const { data: _legacyData, metadata: _legacyMetadata, ...normalizedDto } = loaded;
                return normalizedDto;
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                console.error('[IPC][save-editor:load-data] Failed to load save file:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    fileName: sanitizeUserPaths(fileName),
                    error: sanitizeUserPaths(rawMsg),
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                    causeChain: err instanceof Error && err.cause ? extractSanitizedCauseChain(err.cause) : undefined,
                });
                throw new Error(sanitizeUserPaths(rawMsg));
            } finally {
                const currentSet = activeLoads.get(key);
                if (currentSet) {
                    currentSet.delete(cancelFn);
                    if (currentSet.size === 0) {
                        activeLoads.delete(key);
                    }
                }
            }
        });

        ipcMain.handle('save-editor:cancel-load', async (_event, payload: any) => {
            const { gameKey, fileName } =
                payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
            if (!isValidGameKey(gameKey) || !isValidFileName(fileName)) {
                return { cancelled: false };
            }
            const key = `${gameKey}:${fileName}`;
            const cancelFns = activeLoads.get(key);
            if (cancelFns && cancelFns.size > 0) {
                for (const fn of cancelFns) {
                    fn();
                }
                activeLoads.delete(key);
                return { cancelled: true };
            }
            return { cancelled: false };
        });

        ipcMain.handle('save-editor:write-data', async (_event, payload: any) => {
            const { gameKey, fileName, updates, options } =
                payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};

            if (!isValidGameKey(gameKey) || !isValidFileName(fileName)) {
                console.warn('[IPC][save-editor:write-data] Invalid gameKey or fileName:', {
                    gameKey: typeof gameKey === 'string' ? sanitizeUserPaths(gameKey) : typeof gameKey,
                    fileName: typeof fileName === 'string' ? sanitizeUserPaths(fileName) : typeof fileName,
                });
                return { ok: false, error: 'invalid-payload' };
            }

            if (updates === undefined || updates === null || typeof updates !== 'object' || Array.isArray(updates)) {
                console.warn('[IPC][save-editor:write-data] Invalid updates payload type:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    fileName: sanitizeUserPaths(fileName),
                    updatesType: updates === undefined ? 'undefined' : updates === null ? 'null' : Array.isArray(updates) ? 'array' : typeof updates,
                });
                return { ok: false, error: 'invalid-payload' };
            }

            const sanitizedOptions = sanitizeSaveOptions(options, { allowPassword: false });
            if (sanitizedOptions.isUpdates === false) {
                console.warn('[IPC][save-editor:write-data] Rejecting mismatched write envelope and isUpdates option:', {
                    abort_reason: 'ENVELOPE_OPTION_MISMATCH',
                    envelope: 'updates',
                    optionIsUpdates: sanitizedOptions.isUpdates,
                    gameKey: sanitizeUserPaths(gameKey),
                    fileName: sanitizeUserPaths(fileName),
                });
                return { ok: false, error: 'invalid-payload' };
            }
            sanitizedOptions.isUpdates = true;

            const rawEntries = Object.entries(updates);
            if (rawEntries.length === 0) {
                return { ok: true };
            }

            const sanitizedUpdates: Record<string, any> = Object.create(null);
            for (const [rawKey, value] of rawEntries) {
                if (typeof rawKey !== 'string' || !QUALIFIED_KEY_REGEX.test(rawKey)) {
                    continue;
                }

                const colonIdx = rawKey.indexOf(':');
                const tabId = rawKey.slice(0, colonIdx);
                const fieldKey = rawKey.slice(colonIdx + 1);

                if (
                    DANGEROUS_KEYS.has(tabId) ||
                    DANGEROUS_KEYS.has(fieldKey) ||
                    fieldKey.split(/[.:/\\[\]]/).some((seg) => DANGEROUS_KEYS.has(seg))
                ) {
                    continue;
                }

                const isScalar =
                    value === null ||
                    typeof value === 'boolean' ||
                    typeof value === 'string' ||
                    (typeof value === 'number' && Number.isFinite(value));

                if (!isScalar) {
                    continue;
                }

                sanitizedUpdates[rawKey] = value;
            }

            if (Object.keys(sanitizedUpdates).length === 0) {
                console.warn('[IPC][save-editor:write-data] All update keys stripped during sanitization:', {
                    abort_reason: 'ALL_KEYS_STRIPPED',
                    gameKey: sanitizeUserPaths(gameKey),
                    fileName: sanitizeUserPaths(fileName),
                });
                return { ok: false, error: 'invalid-payload' };
            }

            try {
                const libConfig = await libraryState?.resolveLibraryConfig?.();
                const allowLarge =
                    sanitizedOptions.allowLargeSaves === true || libConfig?.autoAllowLargeSaves === true;
                const effectiveOptions = allowLarge
                    ? { ...sanitizedOptions, allowLargeSaves: true, maxBufferSizeBytes: Number.POSITIVE_INFINITY }
                    : sanitizedOptions;
                return await saveEditorService?.writeSaveData(gameKey, fileName, sanitizedUpdates, effectiveOptions);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const errorCode =
                    err && typeof err === 'object' && 'code' in err && typeof (err as any).code === 'string'
                        ? (err as any).code
                        : undefined;
                const sanitizedErrorMsg = sanitizeUserPaths(rawMsg);
                console.error('[IPC][save-editor:write-data] Write save data failed:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    fileName: sanitizeUserPaths(fileName),
                    error: sanitizedErrorMsg,
                    code: errorCode,
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                    causeChain: err instanceof Error && err.cause ? extractSanitizedCauseChain(err.cause) : undefined,
                });
                return {
                    ok: false,
                    error: sanitizedErrorMsg,
                    ...(errorCode ? { code: errorCode } : {}),
                };
            }
        });

        ipcMain.handle('save-editor:clear-es3-password', async (_event, gameKey: unknown) => {
            if (!isValidGameKey(gameKey)) {
                return { ok: false, error: 'invalid-payload' };
            }
            try {
                return await saveEditorService?.clearEs3Password(gameKey);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const sanitizedErrorMsg = sanitizeUserPaths(rawMsg);
                console.error('[IPC][save-editor:clear-es3-password] Failed to clear ES3 password:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    error: sanitizedErrorMsg,
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                });
                return { ok: false, error: sanitizedErrorMsg };
            }
        });

        ipcMain.handle('save-editor:rename-file', async (_event, payload: any) => {
            const { gameKey, oldFileName, newFileName, overwrite } =
                payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
            if (!isValidGameKey(gameKey) || !isValidFileName(oldFileName) || !isValidFileName(newFileName)) {
                console.warn('[IPC][save-editor:rename-file] Invalid payload:', {
                    gameKey: typeof gameKey === 'string' ? sanitizeUserPaths(gameKey) : typeof gameKey,
                    oldFileName: typeof oldFileName === 'string' ? sanitizeUserPaths(oldFileName) : typeof oldFileName,
                    newFileName: typeof newFileName === 'string' ? sanitizeUserPaths(newFileName) : typeof newFileName,
                });
                return { ok: false, error: 'invalid-payload' };
            }
            try {
                return await saveEditorService?.renameSaveFile(gameKey, oldFileName, newFileName, overwrite);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                console.error('[IPC][save-editor:rename-file] Failed to rename save file:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    oldFileName: sanitizeUserPaths(oldFileName),
                    newFileName: sanitizeUserPaths(newFileName),
                    error: sanitizeUserPaths(rawMsg),
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                });
                throw new Error(sanitizeUserPaths(rawMsg));
            }
        });

        ipcMain.handle('save-editor:delete-file', async (_event, payload: any) => {
            const { gameKey, fileName } =
                payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
            if (!isValidGameKey(gameKey) || !isValidFileName(fileName)) {
                console.warn('[IPC][save-editor:delete-file] Invalid payload:', {
                    gameKey: typeof gameKey === 'string' ? sanitizeUserPaths(gameKey) : typeof gameKey,
                    fileName: typeof fileName === 'string' ? sanitizeUserPaths(fileName) : typeof fileName,
                });
                return { ok: false, error: 'invalid-payload' };
            }
            try {
                return await saveEditorService?.deleteSaveFile(gameKey, fileName);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                console.error('[IPC][save-editor:delete-file] Failed to delete save file:', {
                    gameKey: sanitizeUserPaths(gameKey),
                    fileName: sanitizeUserPaths(fileName),
                    error: sanitizeUserPaths(rawMsg),
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                });
                throw new Error(sanitizeUserPaths(rawMsg));
            }
        });

        ipcMain.handle('save-editor:translate-batch', async (event, texts, targetLang, opts) => {
            const [rawTexts, rawTargetLang, rawOpts] = (
                texts !== null &&
                typeof texts === 'object' &&
                !Array.isArray(texts) &&
                'texts' in (texts as Record<string, unknown>)
            )
                ? [
                    (texts as Record<string, unknown>).texts,
                    (texts as Record<string, unknown>).targetLang,
                    ((texts as Record<string, unknown>).options ?? (texts as Record<string, unknown>).opts) as { timeoutMs?: number; maxBatchSize?: number; jobId?: string } | undefined
                ]
                : [texts, targetLang, opts];

            let jobId: string | undefined;
            if (rawOpts?.jobId !== undefined) {
                if (typeof rawOpts.jobId !== 'string') {
                    throw new Error('invalid-job-id');
                }
                const trimmedJobId = rawOpts.jobId.trim();
                if (trimmedJobId.length === 0 || trimmedJobId.length > 128) {
                    throw new Error('invalid-job-id');
                }
                jobId = trimmedJobId;
            }

            if (!Array.isArray(rawTexts) || !rawTexts.every((t) => typeof t === 'string')) {
                console.warn('[save-editor:translate-batch] Ingress validation failed: texts must be an array of strings');
                throw new Error('invalid-texts-array');
            }

            if (rawTexts.length === 0) {
                return {};
            }

            if (typeof rawTargetLang !== 'string' || !BCP47_REGEX.test(rawTargetLang.trim())) {
                throw new Error('invalid-target-lang');
            }
            const cleanTargetLang = rawTargetLang.trim();

            const maxBatch =
                typeof rawOpts?.maxBatchSize === 'number' &&
                Number.isFinite(rawOpts.maxBatchSize) &&
                rawOpts.maxBatchSize > 0
                    ? Math.min(Math.floor(rawOpts.maxBatchSize), 10_000)
                    : 10_000;
            if (rawTexts.length > maxBatch || rawTexts.some((t: string) => t.length > 500)) {
                throw new Error('batch-query-too-large');
            }

            const timeoutMs =
                typeof rawOpts?.timeoutMs === 'number' &&
                Number.isFinite(rawOpts.timeoutMs) &&
                rawOpts.timeoutMs > 0
                    ? Math.min(Math.max(1, Math.floor(rawOpts.timeoutMs)), 600_000)
                    : 600_000;

            if (!saveEditorTranslationOrchestrator) {
                throw new Error('translation-orchestrator-unavailable');
            }

            const controller = new AbortController();
            if (jobId) {
                const existing = this.activeTranslations.get(jobId);
                if (existing) {
                    existing.abort();
                }
                this.activeTranslations.set(jobId, controller);
            }

            const onDestroyed = () => controller.abort();
            if (event?.sender?.isDestroyed?.()) {
                controller.abort();
            } else {
                try {
                    event?.sender?.once?.('destroyed', onDestroyed);
                } catch {
                    controller.abort();
                }
            }

            try {
                const translated = await saveEditorTranslationOrchestrator.translateBatch(rawTexts, cleanTargetLang, {
                    signal: controller.signal,
                    timeoutMs,
                    onProgress: (progress) => {
                        if (!event?.sender?.isDestroyed?.()) {
                            const safePartial = progress.partialTranslations
                                ? stripDangerousTranslationKeys(progress.partialTranslations)
                                : undefined;
                            event?.sender?.send?.('save-editor:translate-progress', {
                                jobId: jobId ?? '',
                                completed: progress.completed,
                                total: progress.total,
                                status: progress.status,
                                ...(safePartial !== undefined ? { partialTranslations: safePartial } : {}),
                                ...(progress.retryAfterMs !== undefined ? { retryAfterMs: progress.retryAfterMs } : {}),
                            });
                        }
                    },
                });
                return stripDangerousTranslationKeys(translated);
            } catch (err: unknown) {
                if (controller.signal.aborted) {
                    console.log('[save-editor:translate-batch] Translation job cancelled:', {
                        jobId: jobId ?? 'unassigned',
                        reason: event?.sender?.isDestroyed?.() ? 'window-destroyed' : 'client-cancelled',
                    });
                    throw new DOMException('Translation batch cancelled by client', 'AbortError');
                }
                if (err instanceof TranslationError) {
                    const safeMsg = sanitizeUserPaths(err.message);
                    throw new Error(encodeTranslationIpcError(err.code, safeMsg, err.missingPairs), { cause: err });
                }
                throw err;
            } finally {
                try {
                    if (!event?.sender?.isDestroyed?.()) {
                        event?.sender?.removeListener?.('destroyed', onDestroyed);
                    }
                } catch {
                    // Ignore destroyed WebContents object error during cleanup
                }
                if (jobId && this.activeTranslations.get(jobId) === controller) {
                    this.activeTranslations.delete(jobId);
                }
            }
        });

        ipcMain.handle('save-editor:cancel-translate', async (_event, payload) => {
            const rawJobId = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>).jobId : undefined;
            const jobId = typeof rawJobId === 'string' ? rawJobId.trim() : '';
            if (jobId && jobId.length <= 128 && this.activeTranslations.has(jobId)) {
                this.activeTranslations.get(jobId)?.abort();
                this.activeTranslations.delete(jobId);
                return { cancelled: true };
            }
            return { cancelled: false };
        });

        ipcMain.handle('save-editor:get-translation-config', async () => {
            if (!saveEditorTranslationOrchestrator) {
                throw new Error('translation-orchestrator-unavailable');
            }
            const status = await saveEditorTranslationOrchestrator.getConfigStatus();
            return toConfigStatusDto(status);
        });

        ipcMain.handle('save-editor:update-translation-config', async (_event, payload: unknown) => {
            if (!saveEditorTranslationOrchestrator) {
                throw new Error('translation-orchestrator-unavailable');
            }
            const rawSecrets = collectRawDraftSecrets(payload);
            let parsedSecrets = rawSecrets;
            try {
                const { patch, secrets } = parseTranslationConfigPatch(payload, false);
                parsedSecrets = secrets.length > 0 ? secrets : rawSecrets;
                const status = await saveEditorTranslationOrchestrator.updateConfig(patch!);
                return toConfigStatusDto(status);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const safeMsg = redactSecrets(sanitizeUserPaths(rawMsg), parsedSecrets);
                const causeChain =
                    err instanceof Error && err.cause
                        ? redactSecrets(JSON.stringify(extractSanitizedCauseChain(err.cause)), parsedSecrets)
                        : undefined;
                console.error('[IPC][save-editor:update-translation-config] Failed to update translation config:', {
                    error: safeMsg,
                    ...(causeChain ? { causeChain } : {}),
                });
                throw new Error(safeMsg);
            }
        });

        ipcMain.handle('save-editor:test-translation-provider', async (_event, payload: unknown) => {
            if (!saveEditorTranslationOrchestrator) {
                return {
                    ok: false,
                    errorCode: 'UPSTREAM_ERROR' as TranslationErrorCode,
                    message: 'translation-orchestrator-unavailable',
                };
            }
            const rawSecrets = collectRawDraftSecrets(payload);
            let parsedSecrets = rawSecrets;
            try {
                const { patch, secrets } = parseTranslationConfigPatch(payload, true);
                parsedSecrets = secrets.length > 0 ? secrets : rawSecrets;
                const result = await saveEditorTranslationOrchestrator.testProvider(patch);
                if (result.ok) {
                    return { ok: true, latencyMs: result.latencyMs };
                }
                const safeError = redactSecrets(sanitizeUserPaths(result.error), parsedSecrets);
                const resolvedCode =
                    typeof result.code === 'string' && VALID_TRANSLATION_ERROR_CODES.has(result.code as TranslationErrorCode)
                        ? (result.code as TranslationErrorCode)
                        : 'UPSTREAM_ERROR';
                return {
                    ok: false,
                    errorCode: resolvedCode,
                    message: safeError,
                };
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const safeMsg = redactSecrets(sanitizeUserPaths(rawMsg), parsedSecrets);
                const causeChain =
                    err instanceof Error && err.cause
                        ? redactSecrets(JSON.stringify(extractSanitizedCauseChain(err.cause)), parsedSecrets)
                        : undefined;
                console.error('[IPC][save-editor:test-translation-provider] Provider test failed:', {
                    error: safeMsg,
                    ...(causeChain ? { causeChain } : {}),
                });
                return {
                    ok: false,
                    errorCode: extractTranslationErrorCode(err),
                    message: safeMsg,
                };
            }
        });

        ipcMain.handle('save-editor:get-translation-cache-stats', async (_event, lang?: unknown) => {
            if (lang !== undefined && (typeof lang !== 'string' || !BCP47_REGEX.test(lang))) {
                throw new Error('invalid-target-lang');
            }
            if (!saveEditorTranslationOrchestrator) {
                return { totalEntries: 0, totalBytes: 0, languages: {} };
            }
            return await saveEditorTranslationOrchestrator.getCacheStats(lang);
        });

        ipcMain.handle('save-editor:clear-translation-cache', async (_event, lang?: unknown) => {
            if (lang !== undefined && (typeof lang !== 'string' || !BCP47_REGEX.test(lang))) {
                return { ok: false, error: 'invalid-target-lang' };
            }
            if (!saveEditorTranslationOrchestrator) {
                return { ok: false, error: 'translation-orchestrator-unavailable' };
            }
            try {
                const before = await saveEditorTranslationOrchestrator.getCacheStats(lang);
                await saveEditorTranslationOrchestrator.clearCache(lang);
                return { ok: true, clearedEntries: before.totalEntries };
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const safeMsg = sanitizeUserPaths(rawMsg);
                console.error('[IPC][save-editor:clear-translation-cache] Failed to clear translation cache:', {
                    lang: typeof lang === 'string' ? sanitizeUserPaths(lang) : 'all',
                    error: safeMsg,
                });
                return { ok: false, error: safeMsg };
            }
        });

        ipcMain.handle('save-editor:load-translations', async (_event, lang: unknown) => {
            if (typeof lang !== 'string' || !BCP47_REGEX.test(lang)) {
                console.warn('[IPC][save-editor:load-translations] Invalid BCP-47 language tag:', {
                    lang: typeof lang === 'string' ? sanitizeUserPaths(lang) : typeof lang,
                });
                return {};
            }
            if (!saveEditorService?.loadTranslations) {
                return {};
            }
            try {
                return await saveEditorService.loadTranslations(lang);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                console.error('[IPC][save-editor:load-translations] Load translations failed:', {
                    lang: sanitizeUserPaths(lang),
                    error: sanitizeUserPaths(rawMsg),
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                });
                return {};
            }
        });

        ipcMain.handle('save-editor:save-translations', async (_event, payload: any) => {
            const { lang, translations } =
                payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
            if (typeof lang !== 'string' || !BCP47_REGEX.test(lang)) {
                console.warn('[IPC][save-editor:save-translations] Invalid BCP-47 language tag:', {
                    lang: typeof lang === 'string' ? sanitizeUserPaths(lang) : typeof lang,
                });
                return { ok: false, error: 'invalid-payload' };
            }
            if (translations === null || typeof translations !== 'object' || Array.isArray(translations)) {
                console.warn('[IPC][save-editor:save-translations] Invalid translations payload:', {
                    lang: sanitizeUserPaths(lang),
                });
                return { ok: false, error: 'invalid-payload' };
            }
            const entries = Object.entries(translations);
            if (entries.length > 10000) {
                console.warn('[IPC][save-editor:save-translations] Translations entry limit exceeded:', {
                    lang: sanitizeUserPaths(lang),
                    count: entries.length,
                });
                return { ok: false, error: 'invalid-payload' };
            }
            if (entries.length === 0) {
                return { ok: true };
            }
            const sanitizedTranslations: Record<string, string> = Object.create(null);
            for (const [k, v] of entries) {
                if (typeof k !== 'string' || DANGEROUS_KEYS.has(k) || k.length === 0 || k.length > 300) {
                    continue;
                }
                if (typeof v !== 'string' || v.length > 4096) {
                    continue;
                }
                sanitizedTranslations[k] = v;
            }
            if (Object.keys(sanitizedTranslations).length === 0) {
                console.warn('[IPC][save-editor:save-translations] All translation entries stripped:', {
                    abort_reason: 'ALL_KEYS_STRIPPED',
                    lang: sanitizeUserPaths(lang),
                });
                return { ok: false, error: 'invalid-payload' };
            }
            if (!saveEditorService?.saveTranslations) {
                return { ok: false, error: 'service-unavailable' };
            }
            try {
                return await saveEditorService.saveTranslations(lang, sanitizedTranslations);
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const sanitizedErrorMsg = sanitizeUserPaths(rawMsg);
                console.error('[IPC][save-editor:save-translations] Save translations failed:', {
                    lang: sanitizeUserPaths(lang),
                    error: sanitizedErrorMsg,
                    stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
                });
                return { ok: false, error: sanitizedErrorMsg };
            }
        });

        ipcMain.on('save-editor:open-window', (_event, gameKey) => {
            this.openSaveEditorWindow(gameKey);
        });
    }

    private openSaveEditorWindow(gameKey: unknown): void {
        if (!isValidGameKey(gameKey)) {
            console.warn(
                '[IPC][save-editor:open-window] Invalid gameKey received:',
                typeof gameKey === 'string' ? sanitizeUserPaths(gameKey) : typeof gameKey
            );
            return;
        }
        const normalizedGameKey = gameKey;

        const existingWin = this.openWindows.get(normalizedGameKey);
        if (existingWin && !existingWin.isDestroyed()) {
            if (existingWin.isMinimized?.()) {
                existingWin.restore?.();
            }
            existingWin.focus?.();
            return;
        }

        const BrowserWindowConstructor = this.options.browserWindow || electronBrowserWindow;
        if (typeof BrowserWindowConstructor !== 'function') {
            console.warn('[IPC][save-editor:open-window] BrowserWindowConstructor is not available in headless runtime');
            return;
        }

        const { paths } = this.options;
        const shell = this.options.shell || electronShell;

        const saveEditorWin = new BrowserWindowConstructor({
            width: 1000,
            height: 700,
            backgroundColor: '#121212',
            autoHideMenuBar: true,
            icon: paths ? paths.mainWindowIconPath : undefined,
            webPreferences: {
                preload: paths ? paths.preloadPath : undefined,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true
            }
        });

        this.openWindows.set(normalizedGameKey, saveEditorWin);

        saveEditorWin.on?.('closed', () => {
            if (this.openWindows.get(normalizedGameKey) === saveEditorWin) {
                this.openWindows.delete(normalizedGameKey);
            }
        });

        saveEditorWin.webContents?.on?.('render-process-gone', async (_event: any, details: any) => {
            const reason = details?.reason ?? 'unknown';
            const exitCode = details?.exitCode ?? -1;
            const sanitizedKey = sanitizeUserPaths(normalizedGameKey);
            const message = `Render process gone for gameKey "${sanitizedKey}": reason=${reason}, exitCode=${exitCode}`;
            console.error(`[save-editor] ${message}`);
            this.logBuffer.push(`[${new Date().toISOString()}][ERROR][${sanitizedKey}] ${message}`);
            if (this.openWindows.get(normalizedGameKey) === saveEditorWin) {
                this.openWindows.delete(normalizedGameKey);
            }
            try {
                if (!saveEditorWin.isDestroyed()) {
                    saveEditorWin.destroy();
                }
            } catch (destroyErr) {
                console.warn('[save-editor] Non-fatal error destroying window after render-process-gone:', {
                    gameKey: sanitizedKey,
                    error: sanitizeUserPaths(destroyErr instanceof Error ? destroyErr.message : destroyErr),
                    stack: destroyErr instanceof Error && destroyErr.stack ? sanitizeUserPaths(destroyErr.stack) : undefined,
                });
            }

            if (reason === 'clean-exit' || this.isQuitting) {
                return;
            }

            const dialog = this.options.dialog || electronDialog;
            if (typeof dialog?.showMessageBox === 'function') {
                try {
                    const res = await dialog.showMessageBox({
                        type: 'error',
                        title: 'Save Editor Crashed',
                        message: 'The Save Editor window terminated unexpectedly.',
                        detail: `Reason: ${reason} (Exit Code: ${exitCode})\n\nAny unsaved edits in that window could not be preserved.`,
                        buttons: ['Reopen Save Editor', 'Close'],
                        defaultId: 0,
                        cancelId: 1,
                        noLink: true,
                    });
                    if (this.isQuitting) {
                        return;
                    }
                    if (res?.response === 0) {
                        this.openSaveEditorWindow(normalizedGameKey);
                    }
                } catch (dialogErr) {
                    console.warn('[save-editor] Failed to display crash recovery dialog:', {
                        gameKey: sanitizedKey,
                        error: sanitizeUserPaths(dialogErr instanceof Error ? dialogErr.message : dialogErr),
                        stack: dialogErr instanceof Error && dialogErr.stack ? sanitizeUserPaths(dialogErr.stack) : undefined,
                    });
                }
            }
        });

        const devServerUrl = process.env.VITE_DEV_SERVER_URL;
        attachWindowNavigationGuard(saveEditorWin.webContents, {
            devServerUrl,
            allowedHtmlPath: paths?.saveEditorHtmlPath,
            platform: this.options?.platform,
            shell,
            logTag: '[save-editor]',
        });

        saveEditorWin.removeMenu?.();
        saveEditorWin.setMenuBarVisibility?.(false);

        saveEditorWin.webContents?.on?.('console-message', (event, legacyLevel, legacyMessage) => {
            if (saveEditorWin.isDestroyed() || (event as any)?.sender?.isDestroyed?.()) return;
            const level = (event as any)?.level ?? legacyLevel;
            const message = typeof (event as any)?.message === 'string' ? (event as any).message : legacyMessage;
            const sanitized = sanitizeUserPaths(message);
            const sanitizedKey = sanitizeUserPaths(normalizedGameKey);
            const entry = `[${new Date().toISOString()}][level:${level}][${sanitizedKey}] ${sanitized}`;
            this.logBuffer.push(entry);
        });

        if (paths) {
            if (process.env.VITE_DEV_SERVER_URL) {
                saveEditorWin.loadURL?.(`${process.env.VITE_DEV_SERVER_URL}/save-editor.html?gameKey=${encodeURIComponent(normalizedGameKey)}`);
            } else {
                saveEditorWin.loadFile?.(paths.saveEditorHtmlPath, {
                    search: `gameKey=${encodeURIComponent(normalizedGameKey)}`
                });
            }
        }
    }
}
