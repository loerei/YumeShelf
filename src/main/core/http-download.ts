/**
 * Hardened HTTP/HTTPS download helpers for first-party and checksum-verified endpoints
 * (permitting local `http://127.0.0.1` update test harnesses). Untrusted third-party
 * URLs must continue using `@yumeshelf/addons`'s `SSRFValidator`.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resilientRename, type ResilientRenameFileHandle } from './resilient-rename';

export const DEFAULT_DOWNLOAD_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DOWNLOAD_FILE_MAX_BYTES = 512 * 1024 * 1024;

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 8000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface DownloadFileHandle extends ResilientRenameFileHandle {
  createWriteStream?(options?: { autoClose?: boolean }): NodeJS.WritableStream;
}

export interface DownloadFileFs {
  mkdir?(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined | void>;
  open?(targetPath: string, flags: string): Promise<DownloadFileHandle>;
  unlink?(targetPath: string): Promise<void>;
  createWriteStream?(targetPath: string, options?: { flags?: string }): NodeJS.WritableStream;
}

export interface HttpDownloadOptions {
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  userAgentVersion?: string;
  onProgress?: (downloaded: number, total: number) => void;
  httpClient?: Pick<typeof http, 'get'>;
  httpsClient?: Pick<typeof https, 'get'>;
}

export interface DownloadFileOptions extends HttpDownloadOptions {
  fs?: DownloadFileFs;
  renameFn?: (src: string, dest: string) => Promise<void>;
}

export function sha256Hex(buffer: Buffer | string): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function safeLowerString(value: unknown): string {
  if (value === null || value === undefined) return '';
  try {
    return String(value).toLowerCase();
  } catch {
    return '';
  }
}

export function isNetworkLikeError(error: unknown): boolean {
  const errObj = typeof error === 'object' && error !== null
    ? (error as { message?: unknown; code?: unknown })
    : null;
  const msg = safeLowerString(errObj?.message ?? error);
  const code = safeLowerString(errObj?.code);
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
    'network',
  ].some((token) => msg.includes(token) || code.includes(token));
}

function normalizeAbortReason(rawReason: unknown): Error {
  if (rawReason instanceof Error) return rawReason;
  return new Error(typeof rawReason === 'string' && rawReason.length > 0 ? rawReason : 'Download aborted');
}

function toDownloadError(rawErr: unknown): Error {
  if (rawErr instanceof Error) return rawErr;
  if (rawErr === null || rawErr === undefined || rawErr === '') {
    return new Error('Download failed');
  }
  try {
    const message = String(rawErr);
    return new Error(message.length > 0 ? message : 'Download failed');
  } catch {
    return new Error('Download failed');
  }
}

function formatSafeUrlForError(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function sanitizeMaxRedirects(maxRedirects?: number): number {
  if (maxRedirects === undefined) return DEFAULT_MAX_REDIRECTS;
  if (!Number.isFinite(maxRedirects) || !Number.isInteger(maxRedirects) || maxRedirects < 0) {
    return DEFAULT_MAX_REDIRECTS;
  }
  return maxRedirects;
}

function sanitizeTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return timeoutMs;
}

function validateMaxBytes(maxBytes: number | undefined, defaultCeiling: number): number {
  if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
    throw new RangeError('maxBytes must be a positive finite number');
  }
  return maxBytes ?? defaultCeiling;
}

function parseAndValidateInitialUrl(urlString: string): URL {
  let initialUrl: URL;
  try {
    initialUrl = new URL(urlString);
  } catch {
    throw new Error('Invalid download URL');
  }
  if (initialUrl.protocol !== 'http:' && initialUrl.protocol !== 'https:') {
    throw new Error(`Unsupported download protocol: ${initialUrl.protocol}`);
  }
  return initialUrl;
}

function parseContentLength(header: string | string[] | undefined): number {
  const raw = typeof header === 'string' ? header : '';
  return Number.parseInt(raw, 10);
}

export async function downloadBuffer(
  urlString: string,
  options?: HttpDownloadOptions
): Promise<Buffer> {
  const effectiveMaxBytes = validateMaxBytes(options?.maxBytes, DEFAULT_DOWNLOAD_BUFFER_MAX_BYTES);
  if (options?.signal?.aborted) {
    throw normalizeAbortReason(options.signal.reason);
  }

  const initialUrl = parseAndValidateInitialUrl(urlString);
  const effectiveMaxRedirects = sanitizeMaxRedirects(options?.maxRedirects);
  const effectiveTimeoutMs = sanitizeTimeoutMs(options?.timeoutMs);
  const userAgentVersion = options?.userAgentVersion ?? '0.0.0';
  const httpClient = options?.httpClient ?? http;
  const httpsClient = options?.httpsClient ?? https;
  const onProgress = options?.onProgress;

  async function executeHop(requestUrl: URL, redirectCount: number): Promise<Buffer> {
    if (options?.signal?.aborted) {
      throw normalizeAbortReason(options.signal.reason);
    }

    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      let req: http.ClientRequest | undefined;
      const pendingReqDestroy: { value: { err?: Error } | null } = { value: null };
      let activeRes: http.IncomingMessage | null = null;
      let abortListenerAttached = false;

      const clearReqTimeout = (): void => {
        req?.setTimeout(0);
      };
      const destroyReq = (err?: Error): void => {
        if (req) {
          if (!req.destroyed) req.destroy(err);
        } else {
          pendingReqDestroy.value ??= { err };
        }
      };
      const detachAbort = (): void => {
        if (abortListenerAttached && options?.signal) {
          abortListenerAttached = false;
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const failHop = (rawErr: unknown): void => {
        if (settled) return;
        const err = toDownloadError(rawErr);
        settled = true;
        clearReqTimeout();
        detachAbort();
        destroyReq(err);
        if (activeRes && !activeRes.destroyed) activeRes.destroy(err);
        reject(err);
      };

      const onReqError = (err: unknown): void => {
        failHop(err);
      };

      const onTimeout = (): void => {
        failHop(new Error('Request timed out.'));
      };

      const onAbort = (): void => {
        failHop(normalizeAbortReason(options?.signal?.reason));
      };

      const onResponse = (res: http.IncomingMessage): void => {
        if (settled) {
          res.on('error', () => {});
          res.resume();
          return;
        }

        const status = res.statusCode ?? 0;
        const rawLocation = typeof res.headers.location === 'string' ? res.headers.location.trim() : '';

        if (REDIRECT_STATUS_CODES.has(status) && rawLocation.length > 0) {
          settled = true;
          clearReqTimeout();
          res.on('error', () => {});
          res.resume();
          detachAbort();

          if (redirectCount >= effectiveMaxRedirects) {
            reject(new Error('Too many redirects while downloading data.'));
            return;
          }

          let redirectedUrl: URL;
          try {
            redirectedUrl = new URL(rawLocation, requestUrl);
          } catch {
            reject(new Error('Invalid redirect URL'));
            return;
          }

          if (redirectedUrl.protocol !== 'http:' && redirectedUrl.protocol !== 'https:') {
            reject(new Error(`Unsupported download protocol: ${redirectedUrl.protocol}`));
            return;
          }

          if (requestUrl.protocol === 'https:' && redirectedUrl.protocol === 'http:') {
            reject(new Error(`Refused HTTPS to HTTP redirect downgrade to ${formatSafeUrlForError(redirectedUrl)}`));
            return;
          }

          executeHop(redirectedUrl, redirectCount + 1).then(resolve, reject);
          return;
        }

        if (status !== 200) {
          settled = true;
          clearReqTimeout();
          res.on('error', () => {});
          res.resume();
          detachAbort();
          reject(new Error(`HTTP ${status} while downloading ${formatSafeUrlForError(requestUrl)}`));
          return;
        }

        const total = parseContentLength(res.headers['content-length']);
        if (Number.isFinite(total) && total > effectiveMaxBytes) {
          if (settled) return;
          settled = true;
          clearReqTimeout();
          detachAbort();
          res.on('error', () => {});
          res.resume();
          destroyReq();
          reject(new Error(`Download exceeded maximum allowed size of ${effectiveMaxBytes} bytes`));
          return;
        }

        res.on('error', (err: unknown) => failHop(err));
        activeRes = res;

        res.on('close', () => {
          if (!settled && !res.complete) {
            failHop(new Error('Download response closed prematurely'));
          }
        });

        let downloaded = 0;
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (downloaded + buf.length > effectiveMaxBytes) {
            failHop(new Error(`Download exceeded maximum allowed size of ${effectiveMaxBytes} bytes`));
            return;
          }
          downloaded += buf.length;
          chunks.push(buf);
          if (typeof onProgress === 'function' && Number.isFinite(total) && total > 0) {
            try {
              onProgress(downloaded, total);
            } catch (err: unknown) {
              failHop(err);
            }
          }
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearReqTimeout();
          detachAbort();
          resolve(Buffer.concat(chunks, downloaded));
        });
      };

      const client = requestUrl.protocol === 'http:' ? httpClient : httpsClient;
      const headers = { 'User-Agent': `YumeShelf/${userAgentVersion}` };

      req = client.get(requestUrl, { headers }, onResponse);
      req.on('error', onReqError);

      if (pendingReqDestroy.value !== null) {
        if (!req.destroyed) req.destroy(pendingReqDestroy.value.err);
        return;
      }

      if (options?.signal?.aborted) {
        failHop(normalizeAbortReason(options.signal.reason));
        return;
      }

      if (!settled) {
        req.setTimeout(effectiveTimeoutMs, onTimeout);
        if (options?.signal) {
          abortListenerAttached = true;
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
  }

  return executeHop(initialUrl, 0);
}

export async function downloadFile(
  urlString: string,
  targetPath: string,
  options?: DownloadFileOptions
): Promise<void> {
  const effectiveMaxBytes = validateMaxBytes(options?.maxBytes, DEFAULT_DOWNLOAD_FILE_MAX_BYTES);
  if (options?.signal?.aborted) {
    throw normalizeAbortReason(options.signal.reason);
  }

  if (typeof targetPath !== 'string' || targetPath.trim().length === 0 || targetPath.includes('\0')) {
    throw new RangeError('targetPath must be a non-empty path without NUL bytes');
  }

  const initialUrl = parseAndValidateInitialUrl(urlString);
  const effectiveMaxRedirects = sanitizeMaxRedirects(options?.maxRedirects);
  const effectiveTimeoutMs = sanitizeTimeoutMs(options?.timeoutMs);
  const userAgentVersion = options?.userAgentVersion ?? '0.0.0';
  const httpClient = options?.httpClient ?? http;
  const httpsClient = options?.httpsClient ?? https;
  const onProgress = options?.onProgress;

  const fsOverride = options?.fs;
  const mkdirFn = fsOverride?.mkdir
    ? (d: string, o?: { recursive?: boolean }) => fsOverride.mkdir!(d, o)
    : (d: string, o?: { recursive?: boolean }) => fs.promises.mkdir(d, o);
  const openFn = fsOverride?.open
    ? (p: string, flags: string) => fsOverride.open!(p, flags)
    : (p: string, flags: string) => fs.promises.open(p, flags);
  const unlinkFn = fsOverride?.unlink
    ? (p: string) => fsOverride.unlink!(p)
    : (p: string) => fs.promises.unlink(p);
  const createWriteStreamFn = fsOverride?.createWriteStream
    ? (p: string, o?: { flags?: string }) => fsOverride.createWriteStream!(p, o)
    : null;
  const fsyncOpenFn =
    fsOverride?.createWriteStream && typeof fsOverride.open !== 'function'
      ? null
      : openFn;
  const renameImpl = options?.renameFn
    ? (src: string, dest: string) => options.renameFn!(src, dest)
    : (src: string, dest: string) => resilientRename(src, dest);

  await mkdirFn(path.dirname(targetPath), { recursive: true });

  async function executeHop(requestUrl: URL, redirectCount: number): Promise<void> {
    if (options?.signal?.aborted) {
      throw normalizeAbortReason(options.signal.reason);
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let responseOwned = false;
      let req: http.ClientRequest | undefined;
      const pendingReqDestroy: { value: { err?: Error } | null } = { value: null };
      let pipelineController: AbortController | null = null;
      let timeoutErr: Error | null = null;
      let abortReason: Error | null = null;
      let earlyReqErr: Error | null = null;
      let earlyResErr: Error | null = null;
      let abortListenerAttached = false;

      const clearReqTimeout = (): void => {
        req?.setTimeout(0);
      };
      const destroyReq = (err?: Error): void => {
        if (req) {
          if (!req.destroyed) req.destroy(err);
        } else {
          pendingReqDestroy.value ??= { err };
        }
      };
      const detachAbort = (): void => {
        if (abortListenerAttached && options?.signal) {
          abortListenerAttached = false;
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const handlePreOrMidFailure = (reason: Error, kind: 'abort' | 'timeout'): void => {
        if (settled) return;
        if (kind === 'abort') {
          abortReason ??= reason;
        } else {
          timeoutErr ??= reason;
        }
        if (!responseOwned) {
          settled = true;
          clearReqTimeout();
          detachAbort();
          destroyReq(reason);
          reject(reason);
          return;
        }
        pipelineController?.abort(reason);
        destroyReq(reason);
      };

      const onReqError = (err: unknown): void => {
        if (settled) return;
        const normalizedErr = toDownloadError(err);
        if (!responseOwned) {
          settled = true;
          clearReqTimeout();
          detachAbort();
          destroyReq();
          reject(normalizedErr);
          return;
        }
        earlyReqErr ??= normalizedErr;
        pipelineController?.abort(normalizedErr);
      };

      const onTimeout = (): void => {
        handlePreOrMidFailure(new Error('Request timed out.'), 'timeout');
      };

      const onAbort = (): void => {
        handlePreOrMidFailure(normalizeAbortReason(options?.signal?.reason), 'abort');
      };

      const onResponse = (res: http.IncomingMessage): void => {
        if (settled) {
          res.on('error', () => {});
          res.resume();
          return;
        }

        const status = res.statusCode ?? 0;
        const rawLocation = typeof res.headers.location === 'string' ? res.headers.location.trim() : '';

        if (REDIRECT_STATUS_CODES.has(status) && rawLocation.length > 0) {
          settled = true;
          clearReqTimeout();
          res.on('error', () => {});
          res.resume();
          detachAbort();

          if (redirectCount >= effectiveMaxRedirects) {
            reject(new Error('Too many redirects while downloading data.'));
            return;
          }

          let redirectedUrl: URL;
          try {
            redirectedUrl = new URL(rawLocation, requestUrl);
          } catch {
            reject(new Error('Invalid redirect URL'));
            return;
          }

          if (redirectedUrl.protocol !== 'http:' && redirectedUrl.protocol !== 'https:') {
            reject(new Error(`Unsupported download protocol: ${redirectedUrl.protocol}`));
            return;
          }

          if (requestUrl.protocol === 'https:' && redirectedUrl.protocol === 'http:') {
            reject(new Error(`Refused HTTPS to HTTP redirect downgrade to ${formatSafeUrlForError(redirectedUrl)}`));
            return;
          }

          executeHop(redirectedUrl, redirectCount + 1).then(resolve, reject);
          return;
        }

        if (status !== 200) {
          settled = true;
          clearReqTimeout();
          res.on('error', () => {});
          res.resume();
          detachAbort();
          reject(new Error(`HTTP ${status} while downloading ${formatSafeUrlForError(requestUrl)}`));
          return;
        }

        const total = parseContentLength(res.headers['content-length']);
        if (Number.isFinite(total) && total > effectiveMaxBytes) {
          if (settled) return;
          settled = true;
          clearReqTimeout();
          detachAbort();
          res.on('error', () => {});
          res.resume();
          destroyReq();
          reject(new Error(`Download exceeded maximum allowed size of ${effectiveMaxBytes} bytes`));
          return;
        }

        responseOwned = true;
        res.pause();
        const onEarlyResError = (err: unknown): void => {
          earlyResErr ??= toDownloadError(err);
        };
        res.on('error', onEarlyResError);
        pipelineController = new AbortController();

        const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
        let createdTempFile = false;
        let tmpHandle: DownloadFileHandle | null = null;
        let fsyncHandle: DownloadFileHandle | null = null;
        let pipelineEntered = false;

        void (async () => {
          try {
            let fileStream: NodeJS.WritableStream;

            if (!createWriteStreamFn) {
              tmpHandle = await openFn(tmpPath, 'wx');
              createdTempFile = true;

              const preErr = timeoutErr ?? abortReason ?? earlyReqErr ?? earlyResErr ?? res.errored;
              if (preErr) throw preErr;

              if (typeof tmpHandle.createWriteStream !== 'function') {
                throw new TypeError(
                  'DownloadFileHandle.createWriteStream is required when options.fs.createWriteStream is omitted'
                );
              }
              fileStream = tmpHandle.createWriteStream({ autoClose: true });
              tmpHandle = null;
              res.off('error', onEarlyResError);
            } else {
              const preErr = timeoutErr ?? abortReason ?? earlyReqErr ?? earlyResErr ?? res.errored;
              if (preErr) throw preErr;

              fileStream = createWriteStreamFn(tmpPath, { flags: 'wx' });
              fileStream.once('open', () => {
                createdTempFile = true;
              });
              res.off('error', onEarlyResError);
            }

            let downloaded = 0;
            const byteLimiter = new Transform({
              transform(chunk: Buffer | string, _enc, callback) {
                const chunkLength = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
                if (downloaded + chunkLength > effectiveMaxBytes) {
                  callback(new Error(`Download exceeded maximum allowed size of ${effectiveMaxBytes} bytes`));
                  return;
                }
                downloaded += chunkLength;
                if (typeof onProgress === 'function' && Number.isFinite(total) && total > 0) {
                  try {
                    onProgress(downloaded, total);
                  } catch (err: unknown) {
                    callback(toDownloadError(err));
                    return;
                  }
                }
                callback(null, chunk);
              },
            });

            pipelineEntered = true;
            await pipeline(res, byteLimiter, fileStream, { signal: pipelineController.signal });

            clearReqTimeout();
            if (timeoutErr || abortReason || earlyReqErr) {
              throw timeoutErr ?? abortReason ?? earlyReqErr;
            }
            if (options?.signal?.aborted) {
              throw normalizeAbortReason(options.signal.reason);
            }

            if (fsyncOpenFn) {
              fsyncHandle = await fsyncOpenFn(tmpPath, 'r+');
              await fsyncHandle.sync();
              const openFsyncHandle = fsyncHandle;
              fsyncHandle = null;
              await openFsyncHandle.close();
            }

            if (timeoutErr || abortReason || earlyReqErr) {
              throw timeoutErr ?? abortReason ?? earlyReqErr;
            }
            if (options?.signal?.aborted) {
              throw normalizeAbortReason(options.signal.reason);
            }

            await renameImpl(tmpPath, targetPath);
            settled = true;
            detachAbort();
            resolve();
          } catch (error: unknown) {
            settled = true;
            clearReqTimeout();
            detachAbort();
            res.off('error', onEarlyResError);
            if (!pipelineEntered && !res.destroyed) {
              res.on('error', () => {});
              res.destroy();
            }
            destroyReq();

            if (tmpHandle !== null) {
              try {
                await tmpHandle.close();
              } catch {
                // Preserve primary download failure and continue temp-file cleanup
              }
              tmpHandle = null;
            }
            if (fsyncHandle !== null) {
              try {
                await fsyncHandle.close();
              } catch {
                // Preserve primary download failure and continue temp-file cleanup
              }
              fsyncHandle = null;
            }
            if (createdTempFile) {
              try {
                await unlinkFn(tmpPath);
              } catch {
                // Best-effort temp file cleanup
              }
            }
            reject(timeoutErr ?? abortReason ?? earlyReqErr ?? earlyResErr ?? toDownloadError(error));
          }
        })();
      };

      const client = requestUrl.protocol === 'http:' ? httpClient : httpsClient;
      const headers = { 'User-Agent': `YumeShelf/${userAgentVersion}` };

      req = client.get(requestUrl, { headers }, onResponse);
      req.on('error', onReqError);

      if (pendingReqDestroy.value !== null) {
        if (!req.destroyed) req.destroy(pendingReqDestroy.value.err);
        return;
      }

      if (options?.signal?.aborted) {
        handlePreOrMidFailure(normalizeAbortReason(options.signal.reason), 'abort');
        return;
      }

      if (!settled) {
        req.setTimeout(effectiveTimeoutMs, onTimeout);
        if (options?.signal) {
          abortListenerAttached = true;
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
  }

  return executeHop(initialUrl, 0);
}
