import * as path from 'node:path';
import { nativeImage } from 'electron';
import {
    cropTransparentPaddingFromBuffer,
    type NativeImageFactoryLike,
    type NativeImageLike,
    type NativeImageSummary
} from './cropper';
import {
    createIconCacheStore,
    type IconCacheStoreOptions
} from './cache';
import {
    createWorkerPool,
    type WorkerPoolOptions
} from './worker-pool';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import {
    YumeEngine,
    type ExtractIconOptions,
    type ExtractedGameIcon,
    resolveBundleRoot,
    findLocalGameImageSync,
    type LocalGameImageResult
} from '@yumeshelf/engine';

export interface IconPipelineAppInterface {
    getPath(name: string): string;
    getAppPath(): string;
    getFileIcon(
        path: string,
        options?: { size: 'small' | 'normal' | 'large' }
    ): Promise<NativeImageLike | null | undefined>;
}

export interface IconPipelineProtocolInterface {
    handle(scheme: string, handler: (request: Request) => Promise<Response> | Response): void;
}

export interface IconPipelineIpcMainInterface {
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

export interface IconPipelineOptions {
    app: IconPipelineAppInterface;
    protocol: IconPipelineProtocolInterface;
    ipcMain: IconPipelineIpcMainInterface;
    sourceRootDir: string;
    nativeImage?: NativeImageFactoryLike | null;
    extractIconOptions?: Partial<ExtractIconOptions>;
    targetPlatform?: NodeJS.Platform;
    cacheStoreOptions?: IconCacheStoreOptions;
    workerPoolOptions?: Pick<
        WorkerPoolOptions,
        'bootTimeoutMs' | 'extractTimeoutMs' | 'killTimeoutMs' | 'bootFailureCooldownMs' | 'forkImpl'
    >;
}

export interface IconPayload {
    dataUrl: string;
    fit: 'cover' | 'contain';
    source: string;
    debug: unknown;
}

export interface ProcessedIconResult {
    buffer: Buffer;
    mimeType: string;
    source:
        | 'cached-high-res'
        | 'local-image'
        | 'desktop-entry'
        | 'pe-rsrc-extracted'
        | 'pe-rsrc-ico-converted'
        | 'pe-rsrc-ico'
        | 'app-bundle-extracted'
        | 'extracted-high-res'
        | 'app-file-icon-fallback';
    width?: number;
    height?: number;
    crop?: NativeImageSummary | null;
    debug?: Record<string, unknown> | null;
}

export interface ConvertIcoFileHandle {
    writeFile(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
}

export interface ConvertIcoFs {
    open(targetPath: string, flags: string, mode?: number): Promise<ConvertIcoFileHandle>;
    unlink(targetPath: string): Promise<void>;
}

export function findLocalGameImage(targetPath: string): LocalGameImageResult | null {
    const result = findLocalGameImageSync(targetPath);
    if (!result) return null;
    return {
        ...result,
        imgPath: path.normalize(result.imgPath)
    };
}
export { getImageMimeType, LOCAL_IMAGE_CANDIDATE_PATTERNS, LOCAL_IMAGE_EXTENSIONS } from '@yumeshelf/engine';
export type { LocalGameImageResult } from '@yumeshelf/engine';

export const defensiveHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'"
};

export function isValidIconTargetPath(targetPath: string): boolean {
    if (!targetPath || typeof targetPath !== 'string') return false;
    // Reject null bytes and URL-encoded null bytes
    if (targetPath.includes('\0') || targetPath.includes('%00')) return false;
    // Reject remote UNC paths (\\server\share or //server/share or multiple slashes)
    if (/^[\\/]{2}/.test(targetPath)) return false;
    // Reject Windows NT device namespace prefixes (\??\UNC\... or /?/UNC/...) and question mark characters
    if (targetPath.includes('?') || /^[\\/]\?/.test(targetPath)) return false;
    // Disallow colons beyond drive letter designation at index 1 (blocks NTFS ADS and DOS device suffixes)
    if (targetPath.slice(2).includes(':')) return false;
    // Cross-platform absolute path verification
    const isAbsolute = path.isAbsolute(targetPath) || path.posix.isAbsolute(targetPath) || path.win32.isAbsolute(targetPath);
    if (!isAbsolute) return false;

    // Reject Windows DOS device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9, CONIN$, CONOUT$) across all path segments
    const normalized = targetPath.replaceAll('\\', '/');
    const segments = normalized.split('/').filter(Boolean);
    const dosDeviceRegex = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)([.:\s].*)?$/i;
    if (segments.some(seg => dosDeviceRegex.test(seg))) return false;

    return true;
}

export interface IconPipeline {
    registerIpcHandler(): void;
    registerProtocolHandler(): void;
    flushCache(): Promise<void>;
    dispose(): Promise<void>;
}

function createIconPayload(dataUrl: string, fit = 'contain', source = 'unknown', debug: unknown = null): IconPayload {
    return {
        dataUrl,
        fit: fit === 'cover' ? 'cover' : 'contain',
        source,
        debug
    };
}

/**
 * Strictly guarded pure-JS decoder for single-frame uncompressed 32-bit bottom-up BMP-in-ICO buffers.
 * Returns top-down BGRA pixels suitable for Electron's nativeImage.createFromBitmap(), or null for
 * any ambiguous/legacy/compressed/multi-frame format so callers safely fall back to Stage 4/5 or raw ICO.
 */
export function decodeBmpInIcoToBitmap(
    icoBuffer: Buffer
): { bitmap: Buffer; width: number; height: number } | null {
    if (!Buffer.isBuffer(icoBuffer) || icoBuffer.length < 62) {
        return null;
    }

    const reserved = icoBuffer.readUInt16LE(0);
    const type = icoBuffer.readUInt16LE(2);
    const frameCount = icoBuffer.readUInt16LE(4);
    if (reserved !== 0 || type !== 1 || frameCount !== 1) {
        return null;
    }

    const width = icoBuffer[6] === 0 ? 256 : icoBuffer[6];
    const height = icoBuffer[7] === 0 ? 256 : icoBuffer[7];
    const imageOffset = icoBuffer.readUInt32LE(18);
    if (imageOffset < 22 || imageOffset + 40 > icoBuffer.length) {
        return null;
    }

    const biSize = icoBuffer.readUInt32LE(imageOffset);
    const biWidth = icoBuffer.readInt32LE(imageOffset + 4);
    const biHeight = icoBuffer.readInt32LE(imageOffset + 8);
    const biPlanes = icoBuffer.readUInt16LE(imageOffset + 12);
    const biBitCount = icoBuffer.readUInt16LE(imageOffset + 14);
    const biCompression = icoBuffer.readUInt32LE(imageOffset + 16);

    if (
        biSize !== 40 ||
        biWidth !== width ||
        biHeight !== height * 2 ||
        biPlanes !== 1 ||
        biBitCount !== 32 ||
        biCompression !== 0
    ) {
        return null;
    }

    const rowBytes = width * 4;
    const pixelBytes = rowBytes * height;
    const pixelStart = imageOffset + 40;
    if (pixelStart + pixelBytes > icoBuffer.length) {
        return null;
    }

    const bitmap = Buffer.allocUnsafe(pixelBytes);
    let hasNonZeroAlpha = false;
    for (let y = 0; y < height; y += 1) {
        const srcOffset = pixelStart + (height - 1 - y) * rowBytes;
        const dstOffset = y * rowBytes;
        icoBuffer.copy(bitmap, dstOffset, srcOffset, srcOffset + rowBytes);
        if (!hasNonZeroAlpha) {
            for (let x = 3; x < rowBytes; x += 4) {
                if (bitmap[dstOffset + x] !== 0) {
                    hasNonZeroAlpha = true;
                    break;
                }
            }
        }
    }

    // Reject legacy XP 32-bit BMP-in-ICO buffers that rely on the 1-bit AND mask for alpha.
    if (!hasNonZeroAlpha) {
        return null;
    }

    return { bitmap, width, height };
}

export async function convertIcoBufferToPng(
    icoBuffer: Buffer,
    customNativeImage?: NativeImageFactoryLike | null,
    _fsOverride?: ConvertIcoFs
): Promise<Buffer | null> {
    try {
        const factory: NativeImageFactoryLike | null = customNativeImage ?? nativeImage ?? null;
        if (factory) {
            if (typeof factory.createFromBuffer === 'function') {
                const img = factory.createFromBuffer(icoBuffer);
                if (img && typeof img.isEmpty === 'function' && !img.isEmpty() && typeof img.toPNG === 'function') {
                    return img.toPNG();
                }
            }
            if (typeof factory.createFromBitmap === 'function') {
                const decoded = decodeBmpInIcoToBitmap(icoBuffer);
                if (decoded) {
                    const img = factory.createFromBitmap(decoded.bitmap, {
                        width: decoded.width,
                        height: decoded.height
                    });
                    if (img && typeof img.isEmpty === 'function' && !img.isEmpty() && typeof img.toPNG === 'function') {
                        return img.toPNG();
                    }
                }
            }
        }
    } catch (err: unknown) {
        console.warn('[MAIN][ICON] Failed to convert ICO buffer to PNG:', {
            errorChain: extractSanitizedCauseChain(err)
        });
    }
    return null;
}

export function createIconPipeline(pipelineOptions: IconPipelineOptions): IconPipeline {
    const {
        app,
        protocol,
        ipcMain,
        sourceRootDir,
        nativeImage: customNativeImage,
        extractIconOptions,
        targetPlatform,
        cacheStoreOptions,
        workerPoolOptions
    } = pipelineOptions;

    const cacheStore = createIconCacheStore(cacheStoreOptions);
    const pool = createWorkerPool({
        app,
        sourceRootDir,
        targetPlatform: extractIconOptions?.targetPlatform ?? targetPlatform,
        ...workerPoolOptions
    });
    const nativeImageFactory: NativeImageFactoryLike | null = customNativeImage ?? nativeImage ?? null;
    let disposed = false;

    function persistIconToCache(
        targetPath: string,
        buffer: Buffer,
        meta?: unknown
    ): void {
        void cacheStore.storeHighResIconInCache(app, targetPath, buffer, meta).catch((err: unknown) => {
            try {
                console.warn('[MAIN][CACHE] Failed to persist high-res icon to cache:', {
                    targetPath: sanitizeUserPaths(targetPath),
                    errorChain: extractSanitizedCauseChain(err),
                });
            } catch {
                // Non-blocking diagnostic sink: never re-reject detached cache-write catch on EPIPE/logger throw
            }
        });
    }

    async function processIconExtraction(
        targetPath: string,
        signal?: AbortSignal,
        options?: Partial<ExtractIconOptions>
    ): Promise<ProcessedIconResult | null> {
        if (!targetPath || typeof targetPath !== 'string') {
            return null;
        }
        if (disposed || signal?.aborted) {
            return null;
        }

        // Stage 1: Disk Cache Lookup
        const cachedBuffer = await cacheStore.tryGetCachedIconBuffer(app, targetPath);
        if (disposed || signal?.aborted) {
            return null;
        }
        if (cachedBuffer) {
            return {
                buffer: cachedBuffer,
                mimeType: 'image/png',
                source: 'cached-high-res'
            };
        }

        const effectiveSignal = signal ?? options?.signal ?? extractIconOptions?.signal;
        const currentPlatform =
            options?.targetPlatform ?? extractIconOptions?.targetPlatform ?? targetPlatform ?? process.platform;

        // Stage 2 & 3: Headless Engine Delegation
        let extracted: ExtractedGameIcon | null = null;
        try {
            const extractOptions: ExtractIconOptions = {
                targetPlatform,
                ...extractIconOptions,
                ...options,
                signal: effectiveSignal
            };
            extracted = await YumeEngine.extractIcon(targetPath, extractOptions);
        } catch (err: unknown) {
            console.warn('[MAIN][ICON] Engine extraction error:', {
                targetPath: sanitizeUserPaths(targetPath),
                errorChain: extractSanitizedCauseChain(err)
            });
            extracted = null;
        }

        if (disposed || effectiveSignal?.aborted) {
            return null;
        }

        if (extracted !== null) {
            if (extracted.source === 'local-image' || extracted.source === 'desktop-entry') {
                return {
                    buffer: extracted.buffer,
                    mimeType: extracted.mimeType,
                    source: extracted.source,
                    debug: extracted.filePath ? { imagePath: extracted.filePath } : null
                };
            }

            if (extracted.source === 'pe-rsrc' || extracted.source === 'pe-resource') {
                if (extracted.isPng) {
                    const { buffer: croppedBuffer, summary: cropSummary } = cropTransparentPaddingFromBuffer(
                        extracted.buffer,
                        { nativeImage: nativeImageFactory }
                    );
                    persistIconToCache(targetPath, croppedBuffer, {
                        source: 'pe-rsrc',
                        width: extracted.width,
                        height: extracted.height
                    });
                    return {
                        buffer: croppedBuffer,
                        mimeType: 'image/png',
                        source: 'pe-rsrc-extracted',
                        width: extracted.width,
                        height: extracted.height,
                        crop: cropSummary
                    };
                } else {
                    const pngBuf = await convertIcoBufferToPng(extracted.buffer, nativeImageFactory);
                    if (disposed || effectiveSignal?.aborted) {
                        return null;
                    }
                    if (pngBuf) {
                        const { buffer: croppedBuffer, summary: cropSummary } = cropTransparentPaddingFromBuffer(
                            pngBuf,
                            { nativeImage: nativeImageFactory }
                        );
                        persistIconToCache(targetPath, croppedBuffer, {
                            source: 'pe-rsrc-ico-converted',
                            width: extracted.width,
                            height: extracted.height
                        });
                        return {
                            buffer: croppedBuffer,
                            mimeType: 'image/png',
                            source: 'pe-rsrc-ico-converted',
                            width: extracted.width,
                            height: extracted.height,
                            crop: cropSummary
                        };
                    } else {
                        return {
                            buffer: extracted.buffer,
                            mimeType: 'image/x-icon',
                            source: 'pe-rsrc-ico',
                            width: extracted.width,
                            height: extracted.height
                        };
                    }
                }
            }

            if (extracted.source === 'app-bundle') {
                if (extracted.isPng) {
                    const { buffer: croppedBuffer, summary: cropSummary } = cropTransparentPaddingFromBuffer(
                        extracted.buffer,
                        { nativeImage: nativeImageFactory }
                    );
                    persistIconToCache(targetPath, croppedBuffer, { source: 'app-bundle' });
                    return {
                        buffer: croppedBuffer,
                        mimeType: 'image/png',
                        source: 'app-bundle-extracted',
                        crop: cropSummary
                    };
                } else if (nativeImageFactory && typeof nativeImageFactory.createFromBuffer === 'function') {
                    try {
                        const img = nativeImageFactory.createFromBuffer(extracted.buffer);
                        if (img && typeof img.isEmpty === 'function' && !img.isEmpty() && typeof img.toPNG === 'function') {
                            const pngBuffer = img.toPNG();
                            const { buffer: croppedBuffer, summary: cropSummary } = cropTransparentPaddingFromBuffer(
                                pngBuffer,
                                { nativeImage: nativeImageFactory }
                            );
                            persistIconToCache(targetPath, croppedBuffer, { source: 'app-bundle' });
                            return {
                                buffer: croppedBuffer,
                                mimeType: 'image/png',
                                source: 'app-bundle-extracted',
                                crop: cropSummary
                            };
                        }
                    } catch (err: unknown) {
                        console.warn('[MAIN][ICON] Failed to convert app-bundle icon buffer to PNG:', {
                            targetPath: sanitizeUserPaths(targetPath),
                            errorChain: extractSanitizedCauseChain(err)
                        });
                    }
                    // Strict PNG egress: if nativeImageFactory is omitted, throws, or produces an empty/invalid image,
                    // DO NOT return raw .icns bytes; fall through to Stage 5 (app.getFileIcon).
                }
            }
        }

        // Stage 4: Windows Native Worker Pool Fallback (PE binaries only)
        const isMacBundle = targetPath.toLowerCase().endsWith('.app') || Boolean(resolveBundleRoot(targetPath));

        if (currentPlatform === 'win32' && !isMacBundle && !disposed && !effectiveSignal?.aborted) {
            try {
                const result = await pool.enqueueExtraction(targetPath, effectiveSignal);
                if (
                    disposed ||
                    effectiveSignal?.aborted ||
                    result?.meta?.cause === 'pool_disposed' ||
                    result?.meta?.cause === 'aborted'
                ) {
                    return null;
                }
                if (result?.base64) {
                    const rawBuffer = Buffer.from(result.base64, 'base64');
                    const { buffer: croppedBuffer, summary: cropSummary } = cropTransparentPaddingFromBuffer(
                        rawBuffer,
                        { nativeImage: nativeImageFactory }
                    );
                    persistIconToCache(targetPath, croppedBuffer, result.meta || null);
                    return {
                        buffer: croppedBuffer,
                        mimeType: 'image/png',
                        source: 'extracted-high-res',
                        crop: cropSummary,
                        debug: { extractor: result.meta || null }
                    };
                }
            } catch (error: unknown) {
                console.error('[MAIN][IPC] extract-file-icon node-worker error:', {
                    targetPath: sanitizeUserPaths(targetPath),
                    errorChain: extractSanitizedCauseChain(error)
                });
            }
        }

        // Stage 5: App Native File Icon Fallback
        if (disposed || effectiveSignal?.aborted) {
            return null;
        }

        try {
            const icon = await app.getFileIcon(targetPath, { size: 'large' });
            if (disposed || effectiveSignal?.aborted) {
                return null;
            }
            if (!icon || (typeof icon.isEmpty === 'function' && icon.isEmpty()) || typeof icon.toPNG !== 'function') {
                return null;
            }
            const fallbackBuffer = icon.toPNG();
            const { buffer: croppedFallback, summary: cropSummary } = cropTransparentPaddingFromBuffer(
                fallbackBuffer,
                { nativeImage: nativeImageFactory }
            );
            persistIconToCache(targetPath, croppedFallback, {
                source: 'app-file-icon-fallback'
            });
            return {
                buffer: croppedFallback,
                mimeType: 'image/png',
                source: 'app-file-icon-fallback',
                crop: cropSummary
            };
        } catch (err: unknown) {
            console.warn('[MAIN][ICON] app.getFileIcon fallback failed:', {
                targetPath: sanitizeUserPaths(targetPath),
                errorChain: extractSanitizedCauseChain(err)
            });
            return null;
        }
    }

    async function resolveIconDataUrl(targetPath: string): Promise<IconPayload | null> {
        if (!isValidIconTargetPath(targetPath)) {
            return null;
        }

        const result = await processIconExtraction(
            targetPath,
            undefined,
            extractIconOptions
        );
        if (!result) {
            return createIconPayload('', 'contain', 'unknown', null);
        }

        const dataUrl = `data:${result.mimeType};base64,${result.buffer.toString('base64')}`;
        let debug: unknown = result.debug ?? null;
        if (!result.debug) {
            if (result.source === 'app-file-icon-fallback') {
                debug = result.crop || null;
            } else if (result.source === 'pe-rsrc-ico') {
                debug = {
                    ...(result.width !== undefined ? { width: result.width } : {}),
                    ...(result.height !== undefined ? { height: result.height } : {})
                };
            } else if (result.width !== undefined || result.height !== undefined || result.crop) {
                debug = {
                    ...(result.width !== undefined ? { width: result.width } : {}),
                    ...(result.height !== undefined ? { height: result.height } : {}),
                    crop: result.crop || null
                };
            }
        } else if (
            result.source === 'extracted-high-res' &&
            result.crop &&
            !('crop' in result.debug)
        ) {
            debug = { ...result.debug, crop: result.crop || null };
        }

        return createIconPayload(dataUrl, 'contain', result.source, debug);
    }

    async function handleProtocolRequest(request: Request): Promise<Response> {
        let targetPath: string | null = null;
        try {
            if (request.signal?.aborted) {
                return new Response(null, { status: 499, headers: defensiveHeaders });
            }

            const urlObj = new URL(request.url);
            targetPath = urlObj.searchParams.get('path');
            if (!targetPath || !isValidIconTargetPath(targetPath)) {
                return new Response('Invalid or forbidden path', {
                    status: 400,
                    headers: defensiveHeaders
                });
            }

            const result = await processIconExtraction(
                targetPath,
                request.signal,
                extractIconOptions
            );

            if (result === null) {
                if (request.signal?.aborted) {
                    return new Response(null, { status: 499, headers: defensiveHeaders });
                }
                return new Response('Not found', {
                    status: 404,
                    headers: defensiveHeaders
                });
            }

            const responseBody: Uint8Array<ArrayBuffer> =
                result.buffer.buffer instanceof ArrayBuffer
                    ? new Uint8Array(result.buffer.buffer, result.buffer.byteOffset, result.buffer.byteLength)
                    : Uint8Array.from(result.buffer);
            return new Response(responseBody, {
                status: 200,
                headers: {
                    'Content-Type': result.mimeType || 'image/png',
                    ...defensiveHeaders
                }
            });
        } catch (error: unknown) {
            if (request.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
                return new Response(null, { status: 499, headers: defensiveHeaders });
            }
            console.error('[MAIN][PROTOCOL] game-icon error:', {
                ...(targetPath ? { targetPath: sanitizeUserPaths(targetPath) } : {}),
                errorChain: extractSanitizedCauseChain(error)
            });
            return new Response('Internal error', {
                status: 500,
                headers: defensiveHeaders
            });
        }
    }

    function registerProtocolHandler(): void {
        protocol.handle('game-icon', handleProtocolRequest);
    }

    function registerIpcHandler(): void {
        ipcMain.handle('get-icon', async (_event, targetPath) => {
            try {
                if (typeof targetPath !== 'string') {
                    return null;
                }
                return await resolveIconDataUrl(targetPath);
            } catch (error: unknown) {
                console.error('[MAIN][IPC] get-icon top-level error:', {
                    targetPath: sanitizeUserPaths(targetPath),
                    errorChain: extractSanitizedCauseChain(error)
                });
                return null;
            }
        });
    }

    async function dispose(): Promise<void> {
        disposed = true;
        const results = await Promise.allSettled([cacheStore.dispose(app), pool.dispose()]);
        for (const outcome of results) {
            if (outcome.status === 'rejected') {
                try {
                    console.warn('[MAIN][ICON] Pipeline teardown task failed:', {
                        errorChain: extractSanitizedCauseChain(outcome.reason),
                    });
                } catch {
                    // Non-blocking diagnostic sink
                }
            }
        }
    }

    return {
        registerIpcHandler,
        registerProtocolHandler,
        flushCache: () => cacheStore.flush(app),
        dispose
    };
}
