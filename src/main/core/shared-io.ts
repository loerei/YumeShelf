import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import {
    sanitizeUserPaths,
    extractSanitizedCauseChain
} from '../../shared/path-sanitizer';
import {
    resilientRename,
    type ResilientRenameFs,
    type ResilientRenameFsPromises
} from './resilient-rename';

export interface AtomicFileHandle {
    writeFile(data: string, encoding?: BufferEncoding): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
}

export interface AtomicFsAdapter {
    writeFile(path: string, data: string): Promise<void>;
    open?(path: string, flags: string): Promise<AtomicFileHandle>;
    readFile?(path: string, encoding: BufferEncoding): Promise<string>;
    stat?(path: string): Promise<{ size?: number; mode?: number }>;
    chmod?(path: string, mode: number): Promise<void>;
    rename?(oldPath: string, newPath: string): Promise<void>;
    copyFile?(src: string, dest: string): Promise<void>;
    unlink?(path: string): Promise<void>;
    mkdir?(path: string, options?: { recursive?: boolean }): Promise<string | undefined | void>;
}

export interface AtomicWriteOptions {
    fs?: AtomicFsAdapter;
    tmpSuffix?: string;
    retryCount?: number;
    retryDelayMs?: number;
}

export interface QuarantineFileOptions {
    fs?: AtomicFsAdapter;
    nowProvider?: () => number;
    nextQuarantineSequence?: () => number;
}

export interface BackupRecoveryOptions<T> {
    fs?: AtomicFsAdapter;
    retryCount?: number;
    retryDelayMs?: number;
    hasLoadedBefore?: boolean;
    validate?: (raw: unknown) => raw is T;
    onBackupRestored?: (recovered: T) => void | Promise<void>;
    nowProvider?: () => number;
    nextQuarantineSequence?: () => number;
}

export type BackupRecoveryResult<T> =
    | { status: 'ok'; data: T }
    | { status: 'cold-start' }
    | { status: 'restored'; data: T }
    | {
        status: 'degraded';
        reason: 'zero-byte-file' | 'read-error' | 'invalid-shape' | 'missing-after-load';
        error?: unknown;
        backupError?: unknown;
      };

function buildResilientRenameFs(adapter?: AtomicFsAdapter): ResilientRenameFs {
    if (!adapter) {
        return fsSync;
    }
    const promisesAdapter: ResilientRenameFsPromises = {
        rename: (oldP, newP) => adapter.rename!(oldP, newP),
        ...(typeof adapter.stat === 'function' ? { stat: (p) => adapter.stat!(p) } : {}),
        ...(typeof adapter.chmod === 'function' ? { chmod: (p, mode) => adapter.chmod!(p, mode) } : {}),
        ...(typeof adapter.copyFile === 'function' ? { copyFile: (src, dest) => adapter.copyFile!(src, dest) } : {}),
        ...(typeof adapter.open === 'function' ? { open: (p, flags) => adapter.open!(p, flags) } : {}),
        ...(typeof adapter.unlink === 'function' ? { unlink: (p) => adapter.unlink!(p) } : {})
    };
    return { promises: promisesAdapter };
}

async function writeAtomicString(
    filePath: string,
    json: string,
    options?: AtomicWriteOptions
): Promise<void> {
    const parentDir = path.dirname(filePath);

    if (options?.fs) {
        await options.fs.mkdir?.(parentDir, { recursive: true });
    } else {
        await fs.mkdir(parentDir, { recursive: true });
    }

    if (options?.fs && typeof options.fs.rename !== 'function') {
        await options.fs.writeFile(filePath, json);
        return;
    }

    const highEntropy = crypto.randomBytes(6).toString('hex');
    const tmpSuffix = options?.tmpSuffix || `tmp.${process.pid}.${Date.now()}.${highEntropy}`;
    const tmpPath = `${filePath}.${tmpSuffix}`;

    const openFn: ((p: string, flags: string) => Promise<AtomicFileHandle>) | null = options?.fs
        ? (typeof options.fs.open === 'function' ? (p, flags) => options.fs!.open!(p, flags) : null)
        : (p, flags) => fs.open(p, flags);

    const unlinkFn = options?.fs
        ? async (p: string) => { await options.fs!.unlink?.(p); }
        : async (p: string) => { await fs.unlink(p); };

    const renameFs = buildResilientRenameFs(options?.fs);
    const maxAttempts = Math.max(1, (options?.retryCount ?? 4) + 1);
    const initialBackoffMs = options?.retryDelayMs ?? 50;

    let handle: AtomicFileHandle | undefined;
    try {
        if (openFn) {
            handle = await openFn(tmpPath, 'w');
            await handle.writeFile(json, 'utf8');
            await handle.sync();
            const openHandle = handle;
            handle = undefined;
            await openHandle.close();
        } else {
            await options!.fs!.writeFile(tmpPath, json);
        }

        await resilientRename(tmpPath, filePath, maxAttempts, initialBackoffMs, renameFs);
    } catch (error: unknown) {
        if (handle) {
            const openHandle = handle;
            handle = undefined;
            try {
                await openHandle.close();
            } catch {
                // Safely suppress secondary close errors while rethrowing primary error
            }
        }
        try {
            await unlinkFn(tmpPath);
        } catch {
            // Safely suppress secondary unlink errors while rethrowing primary error
        }
        throw error;
    }
}

export async function writeAtomicJson(
    filePath: string,
    data: unknown,
    options?: AtomicWriteOptions
): Promise<void> {
    const json = JSON.stringify(data, null, 2);
    await writeAtomicString(filePath, json, options);
}

export async function writeAtomicJsonWithBackup(
    filePath: string,
    data: unknown,
    options?: AtomicWriteOptions
): Promise<void> {
    const json = JSON.stringify(data, null, 2);
    await writeAtomicString(filePath, json, options);

    try {
        await writeAtomicString(`${filePath}.bak`, json, options);
    } catch (backupErr: unknown) {
        console.warn('[SHARED_IO][BACKUP_WRITE_FAIL] Failed to update rolling .bak snapshot:', {
            filePath: sanitizeUserPaths(filePath),
            errorChain: extractSanitizedCauseChain(backupErr)
        });
    }
}

let quarantineSequence = 0;

export async function quarantineCorruptFile(
    filePath: string,
    options?: QuarantineFileOptions
): Promise<string | null> {
    const nowMs = typeof options?.nowProvider === 'function' ? options.nowProvider() : Date.now();
    const seq = typeof options?.nextQuarantineSequence === 'function'
        ? options.nextQuarantineSequence()
        : ++quarantineSequence;
    const quarantinePath = `${filePath}.corrupt.${nowMs}.${seq}`;
    try {
        if (options?.fs) {
            if (typeof options.fs.rename === 'function') {
                await options.fs.rename(filePath, quarantinePath);
            } else if (typeof options.fs.copyFile === 'function') {
                await options.fs.copyFile(filePath, quarantinePath);
                await options.fs.unlink?.(filePath);
            } else if (typeof options.fs.readFile === 'function') {
                const raw = await options.fs.readFile(filePath, 'utf8');
                await options.fs.writeFile(quarantinePath, raw);
                await options.fs.unlink?.(filePath);
            } else {
                throw new Error('No rename or copyFile available on fs adapter');
            }
        } else {
            await fs.rename(filePath, quarantinePath);
        }
        return quarantinePath;
    } catch (quarantineErr: unknown) {
        console.warn('[SHARED_IO][QUARANTINE_FAIL] Failed to quarantine corrupt file:', {
            filePath: sanitizeUserPaths(filePath),
            errorChain: extractSanitizedCauseChain(quarantineErr)
        });
        return null;
    }
}

export async function readJsonWithBackupRecovery<T = unknown>(
    filePath: string,
    options: BackupRecoveryOptions<T> = {}
): Promise<BackupRecoveryResult<T>> {
    const statFn: ((p: string) => Promise<{ size?: number; mode?: number }>) | null = options.fs
        ? (typeof options.fs.stat === 'function' ? (p) => options.fs!.stat!(p) : null)
        : (p) => fs.stat(p);

    const quarantineOptions: QuarantineFileOptions = {
        fs: options.fs,
        ...(options.nowProvider ? { nowProvider: options.nowProvider } : {}),
        ...(options.nextQuarantineSequence ? { nextQuarantineSequence: options.nextQuarantineSequence } : {})
    };

    const tryRecoverFromBackup = async (
        primaryReason: 'cold-start' | 'zero-byte-file' | 'read-error' | 'invalid-shape' | 'missing-after-load',
        primaryError?: unknown
    ): Promise<BackupRecoveryResult<T>> => {
        const bakPath = `${filePath}.bak`;

        if (statFn) {
            try {
                const bakStats = await statFn(bakPath);
                if (bakStats?.size === 0) {
                    return {
                        status: 'degraded',
                        reason: primaryReason === 'cold-start' ? 'zero-byte-file' : primaryReason,
                        error: primaryError,
                        backupError: new Error('Backup file is 0 bytes')
                    };
                }
            } catch (bakStatErr: unknown) {
                if ((bakStatErr as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
                    if (primaryReason === 'cold-start') {
                        return { status: 'cold-start' };
                    }
                    return {
                        status: 'degraded',
                        reason: primaryReason,
                        error: primaryError,
                        backupError: bakStatErr
                    };
                }
            }
        }

        let bakRaw: unknown;
        try {
            bakRaw = await readJsonWithRetry<unknown>(bakPath, {
                fs: options.fs,
                retryCount: options.retryCount,
                retryDelayMs: options.retryDelayMs
            });
        } catch (backupErr: unknown) {
            if ((backupErr as NodeJS.ErrnoException | null)?.code === 'ENOENT' && primaryReason === 'cold-start') {
                return { status: 'cold-start' };
            }
            return {
                status: 'degraded',
                reason: primaryReason === 'cold-start' ? 'read-error' : primaryReason,
                error: primaryError,
                backupError: backupErr
            };
        }

        if (options.validate && !options.validate(bakRaw)) {
            return {
                status: 'degraded',
                reason: primaryReason === 'cold-start' ? 'invalid-shape' : primaryReason,
                error: primaryError,
                backupError: new Error('Invalid backup JSON root shape: expected plain object')
            };
        }

        try {
            await writeAtomicJson(filePath, bakRaw, {
                fs: options.fs,
                retryCount: options.retryCount,
                retryDelayMs: options.retryDelayMs
            });
        } catch (restoreWriteErr: unknown) {
            return {
                status: 'degraded',
                reason: 'read-error',
                error: primaryError,
                backupError: restoreWriteErr
            };
        }

        if (options.onBackupRestored) {
            await options.onBackupRestored(bakRaw as T);
        }

        return { status: 'restored', data: bakRaw as T };
    };

    const handlePrimaryMissing = async (enoentErr: unknown): Promise<BackupRecoveryResult<T>> => {
        if (options.hasLoadedBefore) {
            return tryRecoverFromBackup('missing-after-load', enoentErr);
        }
        return tryRecoverFromBackup('cold-start', enoentErr);
    };

    if (statFn) {
        try {
            const stats = await statFn(filePath);
            if (stats?.size === 0) {
                await quarantineCorruptFile(filePath, quarantineOptions);
                return tryRecoverFromBackup('zero-byte-file');
            }
        } catch (statErr: unknown) {
            if ((statErr as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
                return handlePrimaryMissing(statErr);
            }
        }
    }

    let raw: unknown;
    try {
        raw = await readJsonWithRetry<unknown>(filePath, {
            fs: options.fs,
            retryCount: options.retryCount,
            retryDelayMs: options.retryDelayMs
        });
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            return handlePrimaryMissing(err);
        }
        await quarantineCorruptFile(filePath, quarantineOptions);
        return tryRecoverFromBackup('read-error', err);
    }

    if (options.validate && !options.validate(raw)) {
        await quarantineCorruptFile(filePath, quarantineOptions);
        return tryRecoverFromBackup(
            'invalid-shape',
            new Error('Invalid JSON root shape: expected plain object')
        );
    }

    return { status: 'ok', data: raw as T };
}

export async function readJsonWithRetry<T = unknown>(
    filePath: string,
    options?: {
        fs?: AtomicFsAdapter;
        retryCount?: number;
        retryDelayMs?: number;
    }
): Promise<T> {
    const retryCount = options?.retryCount ?? 3;
    const retryDelayMs = options?.retryDelayMs ?? 40;

    const readFileFn = options?.fs?.readFile
        ? (p: string) => options.fs!.readFile!(p, 'utf8')
        : (p: string) => fs.readFile(p, 'utf8');

    let attempt = 0;
    while (true) {
        try {
            const content = await readFileFn(filePath);
            if (!content?.trim()) {
                throw new Error(`Unexpected empty JSON file: ${filePath}`);
            }
            return JSON.parse(content) as T;
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
                throw err;
            }
            attempt++;
            if (attempt <= retryCount) {
                await new Promise(resolve => setTimeout(resolve, retryDelayMs));
                continue;
            }
            throw err;
        }
    }
}

export function createSerializedQueue(): <T>(task: () => Promise<T>) => Promise<T> {
    let pending = Promise.resolve();

    return function enqueue<T>(task: () => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            pending = pending.then(async () => {
                try {
                    const result = await task();
                    resolve(result);
                } catch (err: unknown) {
                    reject(err);
                }
            }).catch(() => {
                // Guaranteed error isolation for subsequent tasks
            });
        });
    };
}

export async function ensureDir(dirPath: string): Promise<void> {
    await fs.mkdir(dirPath, { recursive: true });
}

export async function readJsonFile(
    filePath: string,
    options?: { fs?: Pick<AtomicFsAdapter, 'readFile'> }
): Promise<unknown> {
    const readFileFn = options?.fs?.readFile
        ? (p: string) => options.fs!.readFile!(p, 'utf8')
        : (p: string) => fs.readFile(p, 'utf8');
    try {
        return JSON.parse(await readFileFn(filePath));
    } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT') {
            console.warn('[SHARED_IO][READ_JSON_FAIL]', {
                filePath: sanitizeUserPaths(filePath),
                ...(typeof code === 'string' ? { code } : {}),
                errorChain: extractSanitizedCauseChain(err),
            });
        }
        return null;
    }
}

export function sha256Hex(buffer: Buffer | string): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function isNetworkLikeError(error: any): boolean {
    const msg = String(error?.message || error || '').toLowerCase();
    const code = String(error?.code || '').toLowerCase();
    return [
        'econnreset',
        'econnrefused',
        'enetunreach',
        'ehostunreach',
        'eai_again',
        'timed out',
        'enotfound',
        'socket hang up',
        'offline',
        'network'
    ].some(token => msg.includes(token) || code.includes(token));
}

function executeDownloadStream<T>(
    urlString: string,
    redirectCount: number,
    timeoutMs: number,
    userAgentVersion: string,
    onRedirect: (redirectedUrl: string) => Promise<T>,
    onResponse: (res: http.IncomingMessage, resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: any) => void) => void
): Promise<T> {
    return new Promise((resolve, reject) => {
        if (redirectCount > 5) {
            reject(new Error('Too many redirects while downloading data.'));
            return;
        }

        let requestUrl: URL;
        try {
            requestUrl = new URL(urlString);
        } catch {
            reject(new Error(`Invalid download URL: ${urlString}`));
            return;
        }

        const client = requestUrl.protocol === 'http:' ? http : https;
        const req = client.get(requestUrl, {
            headers: {
                'User-Agent': `YumeShelf/${userAgentVersion}`
            }
        }, (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
                const redirected = new URL(res.headers.location, requestUrl).toString();
                res.resume();
                resolve(onRedirect(redirected));
                return;
            }

            if (status !== 200) {
                res.resume();
                reject(new Error(`HTTP ${status} while downloading ${requestUrl.toString()}`));
                return;
            }

            onResponse(res, resolve, reject);
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('Request timed out.'));
        });
        req.on('error', reject);
    });
}

export function downloadBuffer(
    urlString: string,
    redirectCount = 0,
    timeoutMs = 8000,
    onProgress: ((downloaded: number, total: number) => void) | null = null,
    userAgentVersion = '0.0.0'
): Promise<Buffer> {
    return executeDownloadStream(
        urlString, redirectCount, timeoutMs, userAgentVersion,
        redirected => downloadBuffer(redirected, redirectCount + 1, timeoutMs, onProgress, userAgentVersion),
        (res, resolve) => {
            const total = Number.parseInt(res.headers['content-length'] || '0', 10);
            let downloaded = 0;
            const chunks: Buffer[] = [];
            res.on('data', chunk => {
                chunks.push(Buffer.from(chunk));
                downloaded += chunk.length;
                if (typeof onProgress === 'function' && total) {
                    onProgress(downloaded, total);
                }
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
        }
    );
}

export function downloadFile(
    urlString: string,
    targetPath: string,
    redirectCount = 0,
    timeoutMs = 8000,
    onProgress: ((downloaded: number, total: number) => void) | null = null,
    userAgentVersion = '0.0.0'
): Promise<void> {
    return executeDownloadStream(
        urlString, redirectCount, timeoutMs, userAgentVersion,
        redirected => downloadFile(redirected, targetPath, redirectCount + 1, timeoutMs, onProgress, userAgentVersion),
        (res, resolve, reject) => {
            const total = Number.parseInt(res.headers['content-length'] || '0', 10);
            let downloaded = 0;
            const fileStream = fsSync.createWriteStream(targetPath);
            res.pipe(fileStream);

            res.on('data', chunk => {
                downloaded += chunk.length;
                if (typeof onProgress === 'function' && total) {
                    onProgress(downloaded, total);
                }
            });

            fileStream.on('finish', () => {
                fileStream.close();
                resolve();
            });

            fileStream.on('error', (err) => {
                fileStream.close();
                reject(err);
            });
        }
    );
}
