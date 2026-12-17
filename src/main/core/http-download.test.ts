import { describe, it, expect, vi, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import { EventEmitter, getEventListeners } from 'node:events';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import {
  DEFAULT_DOWNLOAD_BUFFER_MAX_BYTES,
  DEFAULT_DOWNLOAD_FILE_MAX_BYTES,
  downloadBuffer,
  downloadFile,
  isNetworkLikeError,
  sha256Hex,
  type DownloadFileFs,
  type DownloadFileHandle,
} from './http-download';

interface MockClientRequest extends EventEmitter {
  destroyed: boolean;
  destroy: ReturnType<typeof vi.fn>;
  setTimeout: ReturnType<typeof vi.fn>;
  timeoutCallback: (() => void) | null;
}

type MockIncomingMessage = http.IncomingMessage & PassThrough;

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockRequest(options?: { emitErrorOnDestroy?: boolean }): MockClientRequest {
  const req = new EventEmitter() as MockClientRequest;
  req.destroyed = false;
  req.timeoutCallback = null;
  req.setTimeout = vi.fn((ms: number, cb?: () => void) => {
    if (ms > 0 && typeof cb === 'function') {
      req.timeoutCallback = cb;
    } else if (ms === 0) {
      req.timeoutCallback = null;
    }
    return req;
  });
  req.destroy = vi.fn((err?: Error) => {
    req.destroyed = true;
    if (options?.emitErrorOnDestroy && err) {
      req.emit('error', err);
    }
    return req;
  });
  return req;
}

function createMockResponse(
  statusCode: number,
  headers: http.IncomingHttpHeaders = {}
): MockIncomingMessage {
  const res = new PassThrough() as unknown as MockIncomingMessage;
  res.statusCode = statusCode;
  res.headers = headers;
  res.complete = false;
  vi.spyOn(res, 'resume');
  return res;
}

function makeTempDirsTracker() {
  const dirs: string[] = [];
  return {
    async create(prefix = 'yumeshelf-http-dl-'): Promise<string> {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    async cleanupAll(): Promise<void> {
      while (dirs.length > 0) {
        const dir = dirs.pop()!;
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

async function startLocalServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test server');
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('http-download', () => {
  const tempDirs = makeTempDirsTracker();
  const activeServers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.close();
    }
    await tempDirs.cleanupAll();
  });

  describe('sha256Hex & isNetworkLikeError', () => {
    it('computes SHA-256 hex digests for Buffer and string inputs', () => {
      const expectedEmpty = crypto.createHash('sha256').update('').digest('hex');
      const expectedHello = crypto.createHash('sha256').update('hello world').digest('hex');
      expect(sha256Hex('')).toBe(expectedEmpty);
      expect(sha256Hex('hello world')).toBe(expectedHello);
      expect(sha256Hex(Buffer.from('hello world', 'utf8'))).toBe(expectedHello);
    });

    it('detects network-like errors and handles non-Error / Object.create(null) / throwing-toString safely', () => {
      expect(isNetworkLikeError(Object.assign(new Error('fail'), { code: 'ECONNRESET' }))).toBe(true);
      expect(isNetworkLikeError(Object.assign(new Error('fail'), { code: 'ECONNREFUSED' }))).toBe(true);
      expect(isNetworkLikeError(Object.assign(new Error('fail'), { code: 'ENOTFOUND' }))).toBe(true);
      expect(isNetworkLikeError(new Error('Request timed out.'))).toBe(true);
      expect(isNetworkLikeError(new Error('socket hang up'))).toBe(true);
      expect(isNetworkLikeError(new Error('HTTP 404 Not Found'))).toBe(false);
      expect(isNetworkLikeError(new SyntaxError('Unexpected token'))).toBe(false);
      expect(isNetworkLikeError(Object.create(null))).toBe(false);
      expect(
        isNetworkLikeError({
          toString() {
            throw new Error('cannot stringify');
          },
        })
      ).toBe(false);
      expect(isNetworkLikeError(null)).toBe(false);
      expect(isNetworkLikeError(undefined)).toBe(false);
    });
  });

  describe('ingress validation, protocol/redirect security, redaction & sanitization matrices', () => {
    it('rejects disallowed file: and ftp: protocols without leaking local paths and skips mkdir', async () => {
      const mkdirSpy = vi.fn().mockResolvedValue(undefined);

      await expect(downloadBuffer('file:///C:/Users/alice/secret.txt')).rejects.toThrow(
        'Unsupported download protocol: file:'
      );
      try {
        await downloadBuffer('file:///C:/Users/alice/secret.txt');
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain('alice');
        expect(msg).not.toContain('secret.txt');
      }

      await expect(
        downloadFile('file:///C:/Users/alice/secret.txt', '/virtual/new/out.bin', { fs: { mkdir: mkdirSpy } })
      ).rejects.toThrow('Unsupported download protocol: file:');
      await expect(
        downloadFile('https://example.com/a', '   ', { fs: { mkdir: mkdirSpy } })
      ).rejects.toThrow(RangeError);
      await expect(
        downloadFile('https://example.com/a', '/virtual/bad\0out.bin', { fs: { mkdir: mkdirSpy } })
      ).rejects.toThrow(RangeError);
      expect(mkdirSpy).not.toHaveBeenCalled();

      await expect(downloadBuffer('ftp://example.com/file.bin')).rejects.toThrow(
        'Unsupported download protocol: ftp:'
      );
      await expect(downloadBuffer('not a valid url with secret-canary')).rejects.toThrow('Invalid download URL');
      try {
        await downloadBuffer('not a valid url with secret-canary');
      } catch (err) {
        expect((err as Error).message).not.toContain('secret-canary');
      }
    });

    it.each(['downloadBuffer', 'downloadFile'] as const)(
      '%s: enforces redirect-hop security, whitespace-only Location fail-fast, maxRedirects, and pre-hop-2 abort',
      async (mode) => {
        const invoke = async (
          url: string,
          opts: {
            httpClient?: Pick<typeof http, 'get'>;
            httpsClient?: Pick<typeof https, 'get'>;
            maxRedirects?: number;
            signal?: AbortSignal;
          }
        ) => {
          const mkdirSpy = vi.fn().mockResolvedValue(undefined);
          const openSpy = vi.fn();
          const createWriteStreamSpy = vi.fn();
          const unlinkSpy = vi.fn().mockResolvedValue(undefined);
          const renameSpy = vi.fn().mockResolvedValue(undefined);

          const promise =
            mode === 'downloadBuffer'
              ? downloadBuffer(url, opts)
              : downloadFile(url, '/virtual/out.bin', {
                  ...opts,
                  fs: {
                    mkdir: mkdirSpy,
                    open: openSpy,
                    createWriteStream: createWriteStreamSpy,
                    unlink: unlinkSpy,
                  },
                  renameFn: renameSpy,
                });

          return { promise, openSpy, createWriteStreamSpy, renameSpy };
        };

        // 1. Redirect-hop disallowed protocol (file: & ftp:)
        for (const badProto of ['file:///C:/Users/alice/secret.txt', 'ftp://evil.example/bin']) {
          const controller = new AbortController();
          const res = createMockResponse(302, { location: badProto });
          const req = createMockRequest();
          const httpClient: Pick<typeof http, 'get'> = {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          };

          const { promise, openSpy, createWriteStreamSpy, renameSpy } = await invoke(
            'http://127.0.0.1/start',
            { httpClient, signal: controller.signal }
          );
          const expectedProto = badProto.startsWith('file:') ? 'file:' : 'ftp:';
          await expect(promise).rejects.toThrow(`Unsupported download protocol: ${expectedProto}`);
          expect(res.resume).toHaveBeenCalledTimes(1);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
          expect(() => res.emit('error', new Error('late'))).not.toThrow();
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
            expect(createWriteStreamSpy).not.toHaveBeenCalled();
            expect(renameSpy).not.toHaveBeenCalled();
          }
        }

        // 2. HTTPS -> HTTP downgrade redacting credentials & query token
        {
          const controller = new AbortController();
          const res = createMockResponse(302, {
            location: 'http://user:secret@cdn.example.com/file.bin?token=SENSITIVE_SIG',
          });
          const req = createMockRequest();
          const httpsClient: Pick<typeof https, 'get'> = {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof https.get,
          };

          const { promise, openSpy, createWriteStreamSpy, renameSpy } = await invoke(
            'https://releases.example.com/latest',
            { httpsClient, signal: controller.signal }
          );
          let caught: Error | null = null;
          try {
            await promise;
          } catch (e) {
            caught = e as Error;
          }
          expect(caught).toBeInstanceOf(Error);
          expect(caught!.message).toContain('http://cdn.example.com/file.bin');
          expect(caught!.message).not.toContain('user:secret');
          expect(caught!.message).not.toContain('SENSITIVE_SIG');
          expect(res.resume).toHaveBeenCalledTimes(1);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
          expect(() => res.emit('error', new Error('late'))).not.toThrow();
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
            expect(createWriteStreamSpy).not.toHaveBeenCalled();
            expect(renameSpy).not.toHaveBeenCalled();
          }
        }

        // 3. Invalid redirect Location (never echoes raw Location)
        {
          const controller = new AbortController();
          const rawBadLoc = 'http://[::1:bad-canary-location';
          const res = createMockResponse(302, { location: rawBadLoc });
          const req = createMockRequest();
          const httpClient: Pick<typeof http, 'get'> = {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          };

          const { promise, openSpy, createWriteStreamSpy, renameSpy } = await invoke(
            'http://127.0.0.1/start',
            { httpClient, signal: controller.signal }
          );
          let caught: Error | null = null;
          try {
            await promise;
          } catch (e) {
            caught = e as Error;
          }
          expect(caught?.message).toBe('Invalid redirect URL');
          expect(caught?.message).not.toContain('bad-canary-location');
          expect(res.resume).toHaveBeenCalledTimes(1);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
          expect(() => res.emit('error', new Error('late'))).not.toThrow();
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
            expect(createWriteStreamSpy).not.toHaveBeenCalled();
            expect(renameSpy).not.toHaveBeenCalled();
          }
        }

        // 4. Whitespace-only 302 Location: "   " fails fast on non-200 branch (single request)
        {
          const controller = new AbortController();
          const res = createMockResponse(302, { location: '   ' });
          const req = createMockRequest();
          const getSpy = vi.fn((_u, _o, cb) => {
            queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
            return req as unknown as http.ClientRequest;
          });
          const httpClient: Pick<typeof http, 'get'> = { get: getSpy as unknown as typeof http.get };

          const { promise, openSpy, createWriteStreamSpy, renameSpy } = await invoke(
            'http://127.0.0.1/ws-loc',
            { httpClient, signal: controller.signal }
          );
          await expect(promise).rejects.toThrow('HTTP 302 while downloading http://127.0.0.1/ws-loc');
          expect(getSpy).toHaveBeenCalledTimes(1);
          expect(res.resume).toHaveBeenCalledTimes(1);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
          expect(() => res.emit('error', new Error('late'))).not.toThrow();
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
            expect(createWriteStreamSpy).not.toHaveBeenCalled();
            expect(renameSpy).not.toHaveBeenCalled();
          }
        }

        // 5. maxRedirects exceeded (maxRedirects: 2 against 3-hop loop; maxRedirects: 0 on 1st redirect)
        for (const [limit, expectedCalls] of [
          [2, 3],
          [0, 1],
        ] as const) {
          const controller = new AbortController();
          const responses: MockIncomingMessage[] = [];
          const getSpy = vi.fn((_u, _o, cb) => {
            const res = createMockResponse(302, { location: '/next' });
            responses.push(res);
            const req = createMockRequest();
            queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
            return req as unknown as http.ClientRequest;
          });
          const httpClient: Pick<typeof http, 'get'> = { get: getSpy as unknown as typeof http.get };

          const { promise, openSpy, createWriteStreamSpy, renameSpy } = await invoke(
            'http://127.0.0.1/loop',
            { httpClient, maxRedirects: limit, signal: controller.signal }
          );
          await expect(promise).rejects.toThrow('Too many redirects');
          expect(getSpy).toHaveBeenCalledTimes(expectedCalls);
          for (const r of responses) {
            expect(r.resume).toHaveBeenCalledTimes(1);
            expect(() => r.emit('error', new Error('late'))).not.toThrow();
          }
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
            expect(createWriteStreamSpy).not.toHaveBeenCalled();
            expect(renameSpy).not.toHaveBeenCalled();
          }
        }

        // 6. AbortSignal aborted before redirect hop 2
        {
          const controller = new AbortController();
          const res = createMockResponse(302, { location: '/hop2' });
          const req = createMockRequest();
          const getSpy = vi.fn((_u, _o, cb) => {
            queueMicrotask(() => {
              vi.mocked(res.resume).mockImplementationOnce(() => {
                controller.abort(new Error('aborted before hop 2'));
                return res;
              });
              (cb as (r: http.IncomingMessage) => void)(res);
            });
            return req as unknown as http.ClientRequest;
          });
          const httpClient: Pick<typeof http, 'get'> = { get: getSpy as unknown as typeof http.get };

          const { promise, openSpy, createWriteStreamSpy, renameSpy } = await invoke(
            'http://127.0.0.1/hop1',
            { httpClient, signal: controller.signal }
          );
          await expect(promise).rejects.toThrow('aborted before hop 2');
          expect(getSpy).toHaveBeenCalledTimes(1);
          expect(res.resume).toHaveBeenCalledTimes(1);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
          expect(() => res.emit('error', new Error('late'))).not.toThrow();
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
            expect(createWriteStreamSpy).not.toHaveBeenCalled();
            expect(renameSpy).not.toHaveBeenCalled();
          }
        }
      }
    );

    it('redacts credentials and query tokens on non-200 responses for both downloadBuffer and downloadFile with zero temp files', async () => {
      for (const status of [404, 500]) {
        const makeClient = () => {
          const res = createMockResponse(status);
          const req = createMockRequest();
          return {
            httpsClient: {
              get: vi.fn((_u, _o, cb) => {
                queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
                return req as unknown as http.ClientRequest;
              }) as unknown as typeof https.get,
            },
          };
        };

        const sensitiveUrl = 'https://user:secret@cdn.example.com/path/item.zip?token=SENSITIVE_SIG';

        let bufErr: Error | null = null;
        try {
          await downloadBuffer(sensitiveUrl, makeClient());
        } catch (e) {
          bufErr = e as Error;
        }
        expect(bufErr?.message).toBe(`HTTP ${status} while downloading https://cdn.example.com/path/item.zip`);
        expect(bufErr?.message).not.toContain('user:secret');
        expect(bufErr?.message).not.toContain('SENSITIVE_SIG');

        const openSpy = vi.fn();
        const createWriteStreamSpy = vi.fn();
        let fileErr: Error | null = null;
        try {
          await downloadFile(sensitiveUrl, '/virtual/out.zip', {
            ...makeClient(),
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              open: openSpy,
              createWriteStream: createWriteStreamSpy,
            },
          });
        } catch (e) {
          fileErr = e as Error;
        }
        expect(fileErr?.message).toBe(`HTTP ${status} while downloading https://cdn.example.com/path/item.zip`);
        expect(fileErr?.message).not.toContain('user:secret');
        expect(fileErr?.message).not.toContain('SENSITIVE_SIG');
        expect(openSpy).not.toHaveBeenCalled();
        expect(createWriteStreamSpy).not.toHaveBeenCalled();
      }
    });

    it('completes happy-path 302 -> 200 relative Location redirect on both downloadBuffer and downloadFile', async () => {
      const payload = Buffer.from('redirected-payload-bytes', 'utf8');

      // downloadBuffer
      {
        const controller = new AbortController();
        const hop1Res = createMockResponse(302, { location: '/assets/payload.bin' });
        let call = 0;
        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((url, _o, cb) => {
            call++;
            const req = createMockRequest();
            if (call === 1) {
              queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(hop1Res));
            } else {
              expect((url as URL).pathname).toBe('/assets/payload.bin');
              const hop2Res = createMockResponse(200, { 'content-length': String(payload.length) });
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(hop2Res);
                hop2Res.complete = true;
                hop2Res.end(payload);
              });
            }
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };

        const result = await downloadBuffer('http://127.0.0.1/latest', {
          httpClient,
          signal: controller.signal,
        });
        expect(result.equals(payload)).toBe(true);
        expect(hop1Res.resume).toHaveBeenCalledTimes(1);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      // downloadFile
      {
        const controller = new AbortController();
        const hop1Res = createMockResponse(302, { location: '/assets/payload.bin' });
        const mkdirSpy = vi.fn().mockResolvedValue(undefined);
        const renameSpy = vi.fn().mockResolvedValue(undefined);
        const onProgress = vi.fn();
        const captured: Buffer[] = [];
        let call = 0;

        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((url, _o, cb) => {
            call++;
            const req = createMockRequest();
            if (call === 1) {
              queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(hop1Res));
            } else {
              expect((url as URL).pathname).toBe('/assets/payload.bin');
              const hop2Res = createMockResponse(200, { 'content-length': String(payload.length) });
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(hop2Res);
                hop2Res.complete = true;
                hop2Res.end(payload);
              });
            }
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };

        await downloadFile('http://127.0.0.1/latest', '/virtual/dir/payload.bin', {
          httpClient,
          signal: controller.signal,
          maxBytes: payload.length + 10,
          onProgress,
          fs: {
            mkdir: mkdirSpy,
            unlink: vi.fn().mockResolvedValue(undefined),
            createWriteStream: () => {
              const stream = new Writable({
                write(chunk, _enc, cb) {
                  captured.push(Buffer.from(chunk));
                  cb();
                },
              });
              queueMicrotask(() => stream.emit('open', 1));
              return stream;
            },
          },
          renameFn: renameSpy,
        });

        expect(mkdirSpy).toHaveBeenCalledTimes(1);
        expect(hop1Res.resume).toHaveBeenCalledTimes(1);
        expect(onProgress).toHaveBeenCalledWith(payload.length, payload.length);
        expect(Buffer.concat(captured).equals(payload)).toBe(true);
        expect(renameSpy).toHaveBeenCalledWith(
          expect.stringMatching(/^\/virtual\/dir\/payload\.bin\.tmp\./),
          '/virtual/dir/payload.bin'
        );
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });

    it('sanitizes invalid maxRedirects to 5 and invalid timeoutMs to 8000', async () => {
      for (const badRedirects of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
        const getSpy = vi.fn((_u, _o, cb) => {
          const res = createMockResponse(302, { location: '/loop' });
          const req = createMockRequest();
          queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
          return req as unknown as http.ClientRequest;
        });

        await expect(
          downloadBuffer('http://127.0.0.1/loop', {
            maxRedirects: badRedirects,
            httpClient: { get: getSpy as unknown as typeof http.get },
          })
        ).rejects.toThrow('Too many redirects');
        // Initial request + 5 redirects = 6 total calls before failing on the 6th redirect
        expect(getSpy).toHaveBeenCalledTimes(6);
      }

      for (const badTimeout of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
        const req = createMockRequest();
        const res = createMockResponse(200, { 'content-length': '2' });
        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            queueMicrotask(() => {
              (cb as (r: http.IncomingMessage) => void)(res);
              res.complete = true;
              res.end(Buffer.from('ok'));
            });
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };

        const buf = await downloadBuffer('http://127.0.0.1/ok', {
          timeoutMs: badTimeout,
          httpClient,
        });
        expect(buf.toString('utf8')).toBe('ok');
        expect(req.setTimeout).toHaveBeenCalledWith(8000, expect.any(Function));
      }
    });
  });

  describe('non-positive / omitted Content-Length onProgress guard', () => {
    it.each([
      ['negative', { 'content-length': '-10' }],
      ['zero', { 'content-length': '0' }],
      ['omitted', {}],
    ] as const)('suppresses onProgress when Content-Length is %s on both downloadBuffer and downloadFile', async (_label, headers) => {
      const payload = Buffer.from('hello-bytes');

      // downloadBuffer
      {
        const onProgress = vi.fn();
        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            const req = createMockRequest();
            const res = createMockResponse(200, headers);
            queueMicrotask(() => {
              (cb as (r: http.IncomingMessage) => void)(res);
              res.complete = true;
              res.end(payload);
            });
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };
        const out = await downloadBuffer('http://127.0.0.1/data', { httpClient, onProgress });
        expect(out.equals(payload)).toBe(true);
        expect(onProgress).not.toHaveBeenCalled();
      }

      // downloadFile
      {
        const onProgress = vi.fn();
        const captured: Buffer[] = [];
        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            const req = createMockRequest();
            const res = createMockResponse(200, headers);
            queueMicrotask(() => {
              (cb as (r: http.IncomingMessage) => void)(res);
              res.complete = true;
              res.end(payload);
            });
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };
        await downloadFile('http://127.0.0.1/data', '/virtual/out.bin', {
          httpClient,
          onProgress,
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: vi.fn().mockResolvedValue(undefined),
            createWriteStream: () => {
              const stream = new Writable({
                write(chunk, _enc, cb) {
                  captured.push(Buffer.from(chunk));
                  cb();
                },
              });
              queueMicrotask(() => stream.emit('open', 1));
              return stream;
            },
          },
          renameFn: vi.fn().mockResolvedValue(undefined),
        });
        expect(Buffer.concat(captured).equals(payload)).toBe(true);
        expect(onProgress).not.toHaveBeenCalled();
      }
    });
  });

  describe('maxBytes, AbortSignal, synchronous client.get/onResponse & downloadBuffer', () => {
    it('rejects non-positive / non-finite maxBytes asynchronously with RangeError on both entrypoints', async () => {
      for (const badMax of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(downloadBuffer('http://127.0.0.1/x', { maxBytes: badMax })).rejects.toThrow(RangeError);
        await expect(
          downloadFile('http://127.0.0.1/x', '/virtual/x.bin', { maxBytes: badMax })
        ).rejects.toThrow(RangeError);
      }
    });

    it('normalizes pre-aborted falsy AbortSignal reasons to Error("Download aborted") with zero HTTP/FS calls', async () => {
      for (const reason of ['', 0, false] as const) {
        const getSpy = vi.fn();
        const mkdirSpy = vi.fn();
        const signal = AbortSignal.abort(reason);

        for (const fn of [
          () => downloadBuffer('http://127.0.0.1/x', { signal, httpClient: { get: getSpy as unknown as typeof http.get } }),
          () =>
            downloadFile('http://127.0.0.1/x', '/virtual/x.bin', {
              signal,
              httpClient: { get: getSpy as unknown as typeof http.get },
              fs: { mkdir: mkdirSpy },
            }),
        ]) {
          let err: unknown;
          try {
            await fn();
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe('Download aborted');
        }
        expect(getSpy).not.toHaveBeenCalled();
        expect(mkdirSpy).not.toHaveBeenCalled();
      }
    });

    it('cancels downloadFile cleanly when aborted mid-mkdir across Error and falsy reasons', async () => {
      for (const [reason, expectedMsg] of [
        [new Error('cancelled during mkdir'), 'cancelled during mkdir'],
        ['', 'Download aborted'],
        [0, 'Download aborted'],
        [false, 'Download aborted'],
      ] as const) {
        const controller = new AbortController();
        const mkdirGate = createDeferred<void>();
        const getSpy = vi.fn();
        const openSpy = vi.fn();

        const promise = downloadFile('http://127.0.0.1/x', '/virtual/nested/x.bin', {
          signal: controller.signal,
          httpClient: { get: getSpy as unknown as typeof http.get },
          fs: {
            mkdir: () => mkdirGate.promise,
            open: openSpy,
          },
        });

        controller.abort(reason);
        mkdirGate.resolve();

        let err: unknown;
        try {
          await promise;
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(expectedMsg);
        expect(getSpy).not.toHaveBeenCalled();
        expect(openSpy).not.toHaveBeenCalled();
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });

    it('handles synchronous post-client.get abort (!responseOwned & responseOwned === true) and synchronous 404/pre-await throws without TDZ', async () => {
      // (1) !responseOwned synchronous abort inside client.get across downloadBuffer and downloadFile
      for (const reason of ['', 0, false] as const) {
        for (const mode of ['downloadBuffer', 'downloadFile'] as const) {
          const controller = new AbortController();
          const req = createMockRequest({ emitErrorOnDestroy: true });
          const httpClient: Pick<typeof http, 'get'> = {
            get: vi.fn(() => {
              controller.abort(reason);
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          };

          const p =
            mode === 'downloadBuffer'
              ? downloadBuffer('http://127.0.0.1/sync-abort', { httpClient, signal: controller.signal })
              : downloadFile('http://127.0.0.1/sync-abort', '/virtual/out.bin', {
                  httpClient,
                  signal: controller.signal,
                  fs: { mkdir: vi.fn().mockResolvedValue(undefined) },
                });

          let err: unknown;
          try {
            await p;
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe('Download aborted');
          expect(req.destroy).toHaveBeenCalledTimes(1);
          const positiveTimeoutCalls = req.setTimeout.mock.calls.filter((c) => (c[0] as number) > 0);
          expect(positiveTimeoutCalls).toHaveLength(0);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        }
      }

      // (2) synchronous 200 (responseOwned === true) + synchronous controller.abort('') inside client.get with deferred open
      {
        const controller = new AbortController();
        const req = createMockRequest({ emitErrorOnDestroy: true });
        const openGate = createDeferred<DownloadFileHandle>();
        const closeSpy = vi.fn().mockResolvedValue(undefined);
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            const res = createMockResponse(200, { 'content-length': '4' });
            (cb as (r: http.IncomingMessage) => void)(res);
            controller.abort('');
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };

        let downloadSettled = false;
        const p = downloadFile('http://127.0.0.1/sync-200-abort', '/virtual/out.bin', {
          httpClient,
          signal: controller.signal,
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            open: () => openGate.promise,
            unlink: unlinkSpy,
          },
        }).finally(() => {
          downloadSettled = true;
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(downloadSettled).toBe(false);
        const positiveTimeoutCalls = req.setTimeout.mock.calls.filter((c) => (c[0] as number) > 0);
        expect(positiveTimeoutCalls).toHaveLength(0);

        openGate.resolve({
          sync: vi.fn().mockResolvedValue(undefined),
          close: closeSpy,
          createWriteStream: vi.fn(),
        });

        let err: unknown;
        try {
          await p;
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('Download aborted');
        expect(req.destroy).toHaveBeenCalledTimes(1);
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(unlinkSpy).toHaveBeenCalledTimes(1);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      // (3) synchronous 404 and synchronous 200 pre-await throw (TDZ & pendingReqDestroy)
      {
        const controller = new AbortController();
        const req404 = createMockRequest({ emitErrorOnDestroy: true });
        const httpClient404: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            (cb as (r: http.IncomingMessage) => void)(createMockResponse(404));
            return req404 as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };
        await expect(
          downloadBuffer('http://127.0.0.1/sync-404', { httpClient: httpClient404, signal: controller.signal })
        ).rejects.toThrow('HTTP 404');
        expect(req404.setTimeout.mock.calls.filter((c) => (c[0] as number) > 0)).toHaveLength(0);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

        const reqSyncThrow = createMockRequest({ emitErrorOnDestroy: true });
        const httpClientSyncThrow: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            (cb as (r: http.IncomingMessage) => void)(createMockResponse(200, { 'content-length': '4' }));
            return reqSyncThrow as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };
        await expect(
          downloadFile('http://127.0.0.1/sync-throw', '/virtual/out.bin', {
            httpClient: httpClientSyncThrow,
            signal: controller.signal,
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              open: () => {
                throw new Error('sync open throw');
              },
            },
          })
        ).rejects.toThrow('sync open throw');
        expect(reqSyncThrow.destroy).toHaveBeenCalledTimes(1);
        expect(reqSyncThrow.setTimeout.mock.calls.filter((c) => (c[0] as number) > 0)).toHaveLength(0);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });

    it('enforces downloadBuffer maxBytes (Content-Length, UTF-8 chunked, default ceiling), stream errors, non-Error onProgress throws, and root-error preservation on sync close', async () => {
      // Content-Length > DEFAULT_DOWNLOAD_BUFFER_MAX_BYTES
      {
        const res = createMockResponse(200, {
          'content-length': String(DEFAULT_DOWNLOAD_BUFFER_MAX_BYTES + 1),
        });
        const req = createMockRequest();
        await expect(
          downloadBuffer('http://127.0.0.1/huge', {
            httpClient: {
              get: vi.fn((_u, _o, cb) => {
                queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
                return req as unknown as http.ClientRequest;
              }) as unknown as typeof http.get,
            },
          })
        ).rejects.toThrow(`maximum allowed size of ${DEFAULT_DOWNLOAD_BUFFER_MAX_BYTES}`);
        expect(res.resume).toHaveBeenCalledTimes(1);
      }

      // UTF-8 byte-accurate enforcement (emoji is 4 bytes in UTF-8, 2 UTF-16 code units)
      {
        const res = createMockResponse(200);
        const req = createMockRequest();
        await expect(
          downloadBuffer('http://127.0.0.1/utf8', {
            maxBytes: 3,
            httpClient: {
              get: vi.fn((_u, _o, cb) => {
                queueMicrotask(() => {
                  (cb as (r: http.IncomingMessage) => void)(res);
                  res.emit('data', '😀');
                });
                return req as unknown as http.ClientRequest;
              }) as unknown as typeof http.get,
            },
          })
        ).rejects.toThrow('maximum allowed size of 3');
      }

      // Premature close (!res.complete)
      {
        const res = createMockResponse(200);
        const req = createMockRequest();
        await expect(
          downloadBuffer('http://127.0.0.1/premature', {
            httpClient: {
              get: vi.fn((_u, _o, cb) => {
                queueMicrotask(() => {
                  (cb as (r: http.IncomingMessage) => void)(res);
                  res.emit('close');
                });
                return req as unknown as http.ClientRequest;
              }) as unknown as typeof http.get,
            },
          })
        ).rejects.toThrow('Download response closed prematurely');
      }

      // Parameterized non-Error throws from onProgress in downloadBuffer
      for (const rawThrow of [
        Object.create(null),
        {
          toString() {
            throw new Error('boom');
          },
        },
      ]) {
        const controller = new AbortController();
        const res = createMockResponse(200, { 'content-length': '4' });
        const req = createMockRequest();
        let err: unknown;
        try {
          await downloadBuffer('http://127.0.0.1/bad-progress', {
            signal: controller.signal,
            onProgress: () => {
              throw rawThrow;
            },
            httpClient: {
              get: vi.fn((_u, _o, cb) => {
                queueMicrotask(() => {
                  (cb as (r: http.IncomingMessage) => void)(res);
                  res.emit('data', Buffer.from('abcd'));
                });
                return req as unknown as http.ClientRequest;
              }) as unknown as typeof http.get,
            },
          });
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('Download failed');
        expect(req.destroy).toHaveBeenCalledTimes(1);
        expect(res.destroyed).toBe(true);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      // Root-error preservation when req.destroy emits synchronous 'close' on res
      for (const trigger of ['abort', 'maxBytes', 'onProgress'] as const) {
        const controller = new AbortController();
        const res = createMockResponse(200, { 'content-length': '10' });
        const req = createMockRequest();
        req.destroy.mockImplementation(() => {
          req.destroyed = true;
          res.emit('close');
          return req;
        });

        const promise = downloadBuffer('http://127.0.0.1/sync-close', {
          maxBytes: trigger === 'maxBytes' ? 2 : 100,
          signal: controller.signal,
          onProgress:
            trigger === 'onProgress'
              ? () => {
                  throw new Error('progress boom');
                }
              : undefined,
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(res);
                if (trigger === 'abort') {
                  controller.abort(new Error('user cancelled'));
                } else {
                  res.emit('data', Buffer.from('abcd'));
                }
              });
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
        });

        if (trigger === 'abort') {
          await expect(promise).rejects.toThrow('user cancelled');
        } else if (trigger === 'maxBytes') {
          await expect(promise).rejects.toThrow('maximum allowed size of 2');
        } else {
          await expect(promise).rejects.toThrow('progress boom');
        }
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });
  });

  describe('downloadFile happy path, durability, concurrency & rollback', () => {
    it('writes to nested non-existent directory, emits monotonic onProgress, stages CSPRNG .tmp, and leaves zero .tmp files', async () => {
      const tmpDir = await tempDirs.create();
      const targetPath = path.join(tmpDir, 'nested', 'dir', 'payload.bin');
      const chunk1 = Buffer.from('first-chunk-');
      const chunk2 = Buffer.from('second-chunk');
      const fullPayload = Buffer.concat([chunk1, chunk2]);

      const srv = await startLocalServer((_req, res) => {
        res.writeHead(200, {
          'content-length': String(fullPayload.length),
          connection: 'close',
        });
        res.write(chunk1);
        res.end(chunk2);
      });
      activeServers.push(srv);

      const stagedPaths: string[] = [];
      const progressEvents: Array<[number, number]> = [];
      const origRename = (src: string, dest: string) => fs.rename(src, dest);

      await downloadFile(`${srv.baseUrl}/payload.bin`, targetPath, {
        onProgress: (d, t) => progressEvents.push([d, t]),
        renameFn: async (src, dest) => {
          stagedPaths.push(src);
          await origRename(src, dest);
        },
      });

      expect(stagedPaths).toHaveLength(1);
      expect(stagedPaths[0]).toMatch(/\.tmp\.\d+\.\d+\.[0-9a-f]{12}$/);
      expect((await fs.readFile(targetPath)).equals(fullPayload)).toBe(true);
      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents[progressEvents.length - 1]).toEqual([fullPayload.length, fullPayload.length]);
      for (let i = 1; i < progressEvents.length; i++) {
        expect(progressEvents[i][0]).toBeGreaterThanOrEqual(progressEvents[i - 1][0]);
      }

      const dirEntries = await fs.readdir(path.dirname(targetPath));
      expect(dirEntries.filter((f) => f.includes('.tmp.'))).toHaveLength(0);
    });

    it('enforces downloadFile Content-Length, DEFAULT_DOWNLOAD_FILE_MAX_BYTES ceiling, finite multi-chunk maxBytes without deadlock, and falsy/non-Error onProgress throws', async () => {
      // Content-Length > maxBytes & DEFAULT_DOWNLOAD_FILE_MAX_BYTES ceiling
      {
        const openSpy = vi.fn();
        const makeClient = (len: number) => ({
          get: vi.fn((_u, _o, cb) => {
            const req = createMockRequest();
            const res = createMockResponse(200, { 'content-length': String(len) });
            queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        });

        await expect(
          downloadFile('http://127.0.0.1/big', '/virtual/big.bin', {
            maxBytes: 100,
            httpClient: makeClient(101),
            fs: { mkdir: vi.fn().mockResolvedValue(undefined), open: openSpy },
          })
        ).rejects.toThrow('maximum allowed size of 100');

        await expect(
          downloadFile('http://127.0.0.1/huge', '/virtual/huge.bin', {
            httpClient: makeClient(DEFAULT_DOWNLOAD_FILE_MAX_BYTES + 1),
            fs: { mkdir: vi.fn().mockResolvedValue(undefined), open: openSpy },
          })
        ).rejects.toThrow(`maximum allowed size of ${DEFAULT_DOWNLOAD_FILE_MAX_BYTES}`);
        expect(openSpy).not.toHaveBeenCalled();
      }

      // Finite multi-chunk chunked response exceeding maxBytes (zero deadlock, zero targetPath, zero .tmp)
      {
        const tmpDir = await tempDirs.create();
        const targetPath = path.join(tmpDir, 'chunked-overflow.bin');
        const srv = await startLocalServer((_req, res) => {
          res.writeHead(200, { connection: 'close' });
          res.write(Buffer.alloc(10, 0x61));
          res.end(Buffer.alloc(20, 0x62));
        });
        activeServers.push(srv);

        await expect(
          downloadFile(`${srv.baseUrl}/chunked`, targetPath, { maxBytes: 15 })
        ).rejects.toThrow('maximum allowed size of 15');

        await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
        const entries = await fs.readdir(tmpDir);
        expect(entries.filter((f) => f.includes('.tmp.'))).toHaveLength(0);
      }

      // Parameterized falsy & non-Error onProgress throws on multi-chunk 200
      const throwCases: Array<{ raw: unknown; expectDownloadFailed: boolean }> = [
        { raw: '', expectDownloadFailed: true },
        { raw: 0, expectDownloadFailed: false },
        { raw: false, expectDownloadFailed: false },
        { raw: null, expectDownloadFailed: true },
        { raw: undefined, expectDownloadFailed: true },
        { raw: Object.create(null), expectDownloadFailed: true },
        {
          raw: {
            toString() {
              throw new Error('boom');
            },
          },
          expectDownloadFailed: true,
        },
      ];

      for (const { raw, expectDownloadFailed } of throwCases) {
        const controller = new AbortController();
        const renameSpy = vi.fn().mockResolvedValue(undefined);
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        let stagedPath = '';

        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            const req = createMockRequest();
            const res = createMockResponse(200, { 'content-length': '8' });
            queueMicrotask(() => {
              (cb as (r: http.IncomingMessage) => void)(res);
              res.write(Buffer.from('aaaa'));
              res.end(Buffer.from('bbbb'));
            });
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };

        let err: unknown;
        try {
          await downloadFile('http://127.0.0.1/progress-throw', '/virtual/out.bin', {
            httpClient,
            signal: controller.signal,
            onProgress: () => {
              throw raw;
            },
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              unlink: unlinkSpy,
              createWriteStream: (p) => {
                stagedPath = p;
                const stream = new Writable({
                  write(_c, _e, cb) {
                    cb();
                  },
                });
                queueMicrotask(() => stream.emit('open', 1));
                return stream;
              },
            },
            renameFn: renameSpy,
          });
        } catch (e) {
          err = e;
        }

        expect(err).toBeInstanceOf(Error);
        if (expectDownloadFailed) {
          expect((err as Error).message).toBe('Download failed');
        }
        expect(renameSpy).not.toHaveBeenCalled();
        expect(unlinkSpy).toHaveBeenCalledWith(stagedPath);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });

    it('isolates two concurrent downloadFile calls targeting the same targetPath with distinct .tmp files', async () => {
      const tmpDir = await tempDirs.create();
      const targetPath = path.join(tmpDir, 'shared.bin');
      const releaseBody = createDeferred<void>();

      const srv = await startLocalServer((_req, res) => {
        res.writeHead(200, { 'content-length': '7', connection: 'close' });
        res.flushHeaders();
        void releaseBody.promise.then(() => {
          res.end(Buffer.from('payload'));
        });
      });
      activeServers.push(srv);

      let opensResolved = 0;
      const bothOpened = createDeferred<void>();
      const releaseOpens = createDeferred<void>();

      const customFs: DownloadFileFs = {
        mkdir: (d, o) => fs.mkdir(d, o),
        unlink: (p) => fs.unlink(p),
        open: async (p, flags) => {
          const handle = await fs.open(p, flags);
          if (flags === 'wx') {
            opensResolved++;
            if (opensResolved === 2) {
              bothOpened.resolve();
            }
            await releaseOpens.promise;
          }
          return handle as unknown as DownloadFileHandle;
        },
      };

      const p1 = downloadFile(`${srv.baseUrl}/a`, targetPath, { fs: customFs });
      const p2 = downloadFile(`${srv.baseUrl}/b`, targetPath, { fs: customFs });

      await bothOpened.promise;
      const midEntries = (await fs.readdir(tmpDir)).filter((f) => f.includes('.tmp.'));
      expect(midEntries).toHaveLength(2);
      expect(midEntries[0]).not.toBe(midEntries[1]);

      releaseOpens.resolve();
      releaseBody.resolve();
      await Promise.all([p1, p2]);

      expect((await fs.readFile(targetPath, 'utf8'))).toBe('payload');
      const finalEntries = (await fs.readdir(tmpDir)).filter((f) => f.includes('.tmp.'));
      expect(finalEntries).toHaveLength(0);
    });

    it('verifies [sync, close, rename] ordering, sync/rename rollback, primary fsyncHandle.close() single-close, dual-fault rollback, and mid-sync AbortSignal', async () => {
      const make200Client = () => ({
        get: vi.fn((_u, _o, cb) => {
          const req = createMockRequest();
          const res = createMockResponse(200, { 'content-length': '4' });
          queueMicrotask(() => {
            (cb as (r: http.IncomingMessage) => void)(res);
            res.complete = true;
            res.end(Buffer.from('data'));
          });
          return req as unknown as http.ClientRequest;
        }) as unknown as typeof http.get,
      });

      const makeVirtualWriteHandle = (): DownloadFileHandle => ({
        sync: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        createWriteStream: () =>
          new Writable({
            write(_c, _e, cb) {
              cb();
            },
          }),
      });

      // 1. ['sync', 'close', 'rename'] ordering
      {
        const order: string[] = [];
        await downloadFile('http://127.0.0.1/order', '/virtual/order.bin', {
          httpClient: make200Client(),
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: vi.fn().mockResolvedValue(undefined),
            open: async (_p, flags) => {
              if (flags === 'wx') return makeVirtualWriteHandle();
              return {
                sync: async () => {
                  order.push('sync');
                },
                close: async () => {
                  order.push('close');
                },
              };
            },
          },
          renameFn: async () => {
            order.push('rename');
          },
        });
        expect(order).toEqual(['sync', 'close', 'rename']);
      }

      // 2. sync() and renameFn() rollback
      {
        const closeSpy = vi.fn().mockResolvedValue(undefined);
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        const renameSpy = vi.fn().mockResolvedValue(undefined);
        await expect(
          downloadFile('http://127.0.0.1/sync-fail', '/virtual/sync-fail.bin', {
            httpClient: make200Client(),
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              unlink: unlinkSpy,
              open: async (_p, flags) => {
                if (flags === 'wx') return makeVirtualWriteHandle();
                return {
                  sync: vi.fn().mockRejectedValue(new Error('sync boom')),
                  close: closeSpy,
                };
              },
            },
            renameFn: renameSpy,
          })
        ).rejects.toThrow('sync boom');
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(unlinkSpy).toHaveBeenCalledTimes(1);
        expect(renameSpy).not.toHaveBeenCalled();

        const unlinkOnRename = vi.fn().mockResolvedValue(undefined);
        await expect(
          downloadFile('http://127.0.0.1/rename-fail', '/virtual/rename-fail.bin', {
            httpClient: make200Client(),
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              unlink: unlinkOnRename,
              open: async (_p, flags) => {
                if (flags === 'wx') return makeVirtualWriteHandle();
                return { sync: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
              },
            },
            renameFn: vi.fn().mockRejectedValue(new Error('rename boom')),
          })
        ).rejects.toThrow('rename boom');
        expect(unlinkOnRename).toHaveBeenCalledTimes(1);
      }

      // 3. Primary 'r+' fsyncHandle.close() rejection single-close ownership transfer
      {
        let createdTmp = '';
        const fsyncClose = vi.fn().mockRejectedValue(Object.assign(new Error('EBADF on fsync close'), { code: 'EBADF' }));
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        const renameSpy = vi.fn().mockResolvedValue(undefined);

        await expect(
          downloadFile('http://127.0.0.1/fsync-close-fail', '/virtual/out.bin', {
            httpClient: make200Client(),
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              unlink: unlinkSpy,
              open: async (p, flags) => {
                if (flags === 'wx') {
                  createdTmp = p;
                  return makeVirtualWriteHandle();
                }
                return {
                  sync: vi.fn().mockResolvedValue(undefined),
                  close: fsyncClose,
                };
              },
            },
            renameFn: renameSpy,
          })
        ).rejects.toThrow('EBADF on fsync close');

        expect(fsyncClose).toHaveBeenCalledTimes(1);
        expect(unlinkSpy).toHaveBeenCalledWith(createdTmp);
        expect(renameSpy).not.toHaveBeenCalled();
      }

      // 4. Dual-fault rollback: sync() rejects EIO AND close() rejects EBADF (zero unhandledRejection)
      {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
          const syncErr = Object.assign(new Error('EIO during sync'), { code: 'EIO' });
          const closeErr = Object.assign(new Error('EBADF during close'), { code: 'EBADF' });
          const unlinkSpy = vi.fn().mockResolvedValue(undefined);
          const renameSpy = vi.fn().mockResolvedValue(undefined);

          let caught: unknown;
          try {
            await downloadFile('http://127.0.0.1/dual-fault', '/virtual/dual.bin', {
              httpClient: make200Client(),
              fs: {
                mkdir: vi.fn().mockResolvedValue(undefined),
                unlink: unlinkSpy,
                open: async (_p, flags) => {
                  if (flags === 'wx') return makeVirtualWriteHandle();
                  return {
                    sync: vi.fn().mockRejectedValue(syncErr),
                    close: vi.fn().mockRejectedValue(closeErr),
                  };
                },
              },
              renameFn: renameSpy,
            });
          } catch (e) {
            caught = e;
          }

          await new Promise((r) => setImmediate(r));
          expect(caught).toBe(syncErr);
          expect(unhandled).toHaveLength(0);
          expect(unlinkSpy).toHaveBeenCalledTimes(1);
          expect(renameSpy).not.toHaveBeenCalled();
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
      }

      // 5. Mid-sync AbortSignal (Error and falsy '', 0, false)
      for (const [reason, expectedMsg] of [
        [new Error('aborted during sync'), 'aborted during sync'],
        ['', 'Download aborted'],
        [0, 'Download aborted'],
        [false, 'Download aborted'],
      ] as const) {
        const controller = new AbortController();
        const syncGate = createDeferred<void>();
        const syncStarted = createDeferred<void>();
        let closeResolved = false;
        let tmpUnlinked = false;
        const renameSpy = vi.fn().mockResolvedValue(undefined);

        const p = downloadFile('http://127.0.0.1/mid-sync-abort', '/virtual/existing.bin', {
          httpClient: make200Client(),
          signal: controller.signal,
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: async () => {
              tmpUnlinked = true;
            },
            open: async (_p, flags) => {
              if (flags === 'wx') return makeVirtualWriteHandle();
              return {
                sync: async () => {
                  syncStarted.resolve();
                  await syncGate.promise;
                },
                close: async () => {
                  closeResolved = true;
                },
              };
            },
          },
          renameFn: renameSpy,
        });

        await syncStarted.promise;
        controller.abort(reason);
        syncGate.resolve();

        let err: unknown;
        try {
          await p;
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(expectedMsg);
        expect(closeResolved).toBe(true);
        expect(tmpUnlinked).toBe(true);
        expect(renameSpy).not.toHaveBeenCalled();
      }
    });

    it('enforces createdTempFile pre-open guards, virtual createWriteStream isolation, and omitted handle.createWriteStream TypeError', async () => {
      const make200Client = () => ({
        get: vi.fn((_u, _o, cb) => {
          const req = createMockRequest();
          const res = createMockResponse(200, { 'content-length': '5' });
          queueMicrotask(() => {
            (cb as (r: http.IncomingMessage) => void)(res);
            res.complete = true;
            res.end(Buffer.from('hello'));
          });
          return req as unknown as http.ClientRequest;
        }) as unknown as typeof http.get,
      });

      // (i) open('wx') rejects EEXIST -> unlink NOT called
      {
        const unlinkSpy = vi.fn();
        await expect(
          downloadFile('http://127.0.0.1/eexist', '/virtual/eexist.bin', {
            httpClient: make200Client(),
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              open: vi.fn().mockRejectedValue(Object.assign(new Error('EEXIST'), { code: 'EEXIST' })),
              unlink: unlinkSpy,
            },
          })
        ).rejects.toMatchObject({ code: 'EEXIST' });
        expect(unlinkSpy).not.toHaveBeenCalled();
      }

      // (ii) createWriteStream emits 'error' before 'open' -> unlink NOT called
      {
        const unlinkSpy = vi.fn();
        await expect(
          downloadFile('http://127.0.0.1/pre-open-err', '/virtual/pre.bin', {
            httpClient: make200Client(),
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              unlink: unlinkSpy,
              createWriteStream: () => {
                const stream = new Writable({
                  write(_c, _e, cb) {
                    cb();
                  },
                });
                queueMicrotask(() => stream.destroy(new Error('pre-open failure')));
                return stream;
              },
            },
          })
        ).rejects.toThrow('pre-open failure');
        expect(unlinkSpy).not.toHaveBeenCalled();
      }

      // (iii) virtual createWriteStream without open -> zero host fs.promises.open leakage
      {
        const captured: Buffer[] = [];
        const renameSpy = vi.fn().mockResolvedValue(undefined);
        await downloadFile('http://127.0.0.1/virtual', '/virtual/isolated/out.bin', {
          httpClient: make200Client(),
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: vi.fn().mockResolvedValue(undefined),
            createWriteStream: () => {
              const stream = new Writable({
                write(chunk, _e, cb) {
                  captured.push(Buffer.from(chunk));
                  cb();
                },
              });
              queueMicrotask(() => stream.emit('open', 1));
              return stream;
            },
          },
          renameFn: renameSpy,
        });
        expect(Buffer.concat(captured).toString('utf8')).toBe('hello');
        expect(renameSpy).toHaveBeenCalledWith(
          expect.stringMatching(/^\/virtual\/isolated\/out\.bin\.tmp\./),
          '/virtual/isolated/out.bin'
        );
      }

      // (iv) omitted DownloadFileHandle.createWriteStream runtime TypeError guard & full teardown
      {
        const controller = new AbortController();
        const closeSpy = vi.fn().mockResolvedValue(undefined);
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        const renameSpy = vi.fn().mockResolvedValue(undefined);
        const openSpy = vi.fn().mockResolvedValue({
          sync: vi.fn().mockResolvedValue(undefined),
          close: closeSpy,
        });

        await expect(
          downloadFile('http://127.0.0.1/no-cws', '/virtual/no-cws.bin', {
            httpClient: make200Client(),
            signal: controller.signal,
            fs: {
              mkdir: vi.fn().mockResolvedValue(undefined),
              open: openSpy,
              unlink: unlinkSpy,
            },
            renameFn: renameSpy,
          })
        ).rejects.toThrow(
          new TypeError(
            'DownloadFileHandle.createWriteStream is required when options.fs.createWriteStream is omitted'
          )
        );
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(unlinkSpy).toHaveBeenCalledTimes(1);
        expect(unlinkSpy).toHaveBeenCalledWith(openSpy.mock.calls[0][0]);
        expect(renameSpy).not.toHaveBeenCalled();
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });

    it('verifies pre-response and mid-response socket timeout, abort, post-pipeline setTimeout(0), and req.on("error") lifecycles', async () => {
      // (i) Pre-response (responseOwned === false) onTimeout() and controller.abort() + late 200 isolation
      for (const trigger of ['timeout', 'abort'] as const) {
        for (const mode of ['downloadBuffer', 'downloadFile'] as const) {
          const controller = new AbortController();
          const req = createMockRequest();
          let capturedCb: ((res: http.IncomingMessage) => void) | null = null;
          const requestStarted = createDeferred<void>();
          const openSpy = vi.fn();
          const onProgress = vi.fn();

          const httpClient: Pick<typeof http, 'get'> = {
            get: vi.fn((_u, _o, cb) => {
              capturedCb = cb as (r: http.IncomingMessage) => void;
              queueMicrotask(() => requestStarted.resolve());
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          };

          const p =
            mode === 'downloadBuffer'
              ? downloadBuffer('http://127.0.0.1/pre-res', {
                  httpClient,
                  signal: controller.signal,
                  onProgress,
                })
              : downloadFile('http://127.0.0.1/pre-res', '/virtual/pre.bin', {
                  httpClient,
                  signal: controller.signal,
                  onProgress,
                  fs: {
                    mkdir: vi.fn().mockResolvedValue(undefined),
                    open: openSpy,
                  },
                });

          await requestStarted.promise;
          if (trigger === 'timeout') {
            req.timeoutCallback!();
            await expect(p).rejects.toThrow('Request timed out.');
          } else {
            controller.abort(new Error('aborted pre-response'));
            await expect(p).rejects.toThrow('aborted pre-response');
          }

          expect(req.destroy).toHaveBeenCalledTimes(1);
          expect(req.setTimeout).toHaveBeenCalledWith(0);
          expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

          const lateRes = createMockResponse(200, { 'content-length': '4' });
          capturedCb!(lateRes);
          expect(() => lateRes.emit('error', new Error('late stream error'))).not.toThrow();
          expect(lateRes.resume).toHaveBeenCalledTimes(1);
          if (mode === 'downloadFile') {
            expect(openSpy).not.toHaveBeenCalled();
          } else {
            expect(onProgress).not.toHaveBeenCalled();
          }
        }
      }

      // (ii) Mid-response socket timeout on both downloadBuffer and downloadFile
      {
        const controller = new AbortController();
        const req = createMockRequest();
        const res = createMockResponse(200, { 'content-length': '10' });
        const p = downloadBuffer('http://127.0.0.1/mid-timeout', {
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(res);
                res.emit('data', Buffer.from('1234'));
                req.timeoutCallback!();
              });
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
          signal: controller.signal,
        });
        await expect(p).rejects.toThrow('Request timed out.');
        expect(req.destroy).toHaveBeenCalled();
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      {
        const controller = new AbortController();
        const req = createMockRequest();
        const res = createMockResponse(200, { 'content-length': '10' });
        const chunk1Written = createDeferred<void>();
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);

        const p = downloadFile('http://127.0.0.1/mid-timeout-file', '/virtual/mid.bin', {
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(res);
                res.write(Buffer.from('1234'));
              });
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
          signal: controller.signal,
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: unlinkSpy,
            open: async () => ({
              sync: vi.fn().mockResolvedValue(undefined),
              close: vi.fn().mockResolvedValue(undefined),
              createWriteStream: () =>
                new Writable({
                  write(_c, _e, cb) {
                    chunk1Written.resolve();
                    cb();
                  },
                }),
            }),
          },
        });

        await chunk1Written.promise;
        req.timeoutCallback!();
        await expect(p).rejects.toThrow('Request timed out.');
        expect(req.destroy).toHaveBeenCalled();
        expect(unlinkSpy).toHaveBeenCalledTimes(1);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      // (iii) Post-pipeline req.setTimeout(0) called strictly before sync()
      {
        const req = createMockRequest();
        const events: string[] = [];
        req.setTimeout.mockImplementation((ms: number) => {
          events.push(`setTimeout:${ms}`);
          return req;
        });
        await downloadFile('http://127.0.0.1/clear-before-sync', '/virtual/clear.bin', {
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              const res = createMockResponse(200, { 'content-length': '2' });
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(res);
                res.complete = true;
                res.end(Buffer.from('ok'));
              });
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: vi.fn().mockResolvedValue(undefined),
            open: async (_p, flags) => {
              if (flags === 'wx') {
                return {
                  sync: vi.fn().mockResolvedValue(undefined),
                  close: vi.fn().mockResolvedValue(undefined),
                  createWriteStream: () =>
                    new Writable({
                      write(_c, _e, cb) {
                        cb();
                      },
                    }),
                };
              }
              return {
                sync: async () => {
                  events.push('sync');
                },
                close: vi.fn().mockResolvedValue(undefined),
              };
            },
          },
          renameFn: vi.fn().mockResolvedValue(undefined),
        });
        const zeroIdx = events.indexOf('setTimeout:0');
        const syncIdx = events.indexOf('sync');
        expect(zeroIdx).toBeGreaterThan(-1);
        expect(syncIdx).toBeGreaterThan(zeroIdx);
      }
    });

    it('enforces responseOwned === true req.on("error") teardown across suspended open("wx") and chunk1Written-gated mid-pipeline states', async () => {
      // (i) During suspended open('wx') (both ECONNRESET and falsy '')
      for (const [emittedErr, expectedMsg] of [
        [Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }), 'ECONNRESET'],
        ['', 'Download failed'],
      ] as const) {
        const controller = new AbortController();
        const req = createMockRequest();
        const openGate = createDeferred<DownloadFileHandle>();
        const openCalled = createDeferred<void>();
        const closeSpy = vi.fn().mockResolvedValue(undefined);
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        const renameSpy = vi.fn().mockResolvedValue(undefined);
        let downloadSettled = false;

        const p = downloadFile('http://127.0.0.1/suspended-open', '/virtual/suspended.bin', {
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              const res = createMockResponse(200, { 'content-length': '4' });
              queueMicrotask(() => (cb as (r: http.IncomingMessage) => void)(res));
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
          signal: controller.signal,
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            open: () => {
              openCalled.resolve();
              return openGate.promise;
            },
            unlink: unlinkSpy,
          },
          renameFn: renameSpy,
        }).finally(() => {
          downloadSettled = true;
        });

        await openCalled.promise;
        req.emit('error', emittedErr);
        await Promise.resolve();
        await Promise.resolve();
        expect(downloadSettled).toBe(false);

        openGate.resolve({
          sync: vi.fn().mockResolvedValue(undefined),
          close: closeSpy,
          createWriteStream: vi.fn(),
        });

        await expect(p).rejects.toThrow(expectedMsg);
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(unlinkSpy).toHaveBeenCalledTimes(1);
        expect(renameSpy).not.toHaveBeenCalled();
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      // (ii) Mid-pipeline req.on('error') after chunk1Written barrier (req.destroy does not destroy res)
      {
        const controller = new AbortController();
        const req = createMockRequest();
        const res = createMockResponse(200, { 'content-length': '10' });
        const chunk1Written = createDeferred<void>();
        const unlinkSpy = vi.fn().mockResolvedValue(undefined);
        const renameSpy = vi.fn().mockResolvedValue(undefined);

        const p = downloadFile('http://127.0.0.1/mid-pipeline-err', '/virtual/mid-pipe.bin', {
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(res);
                res.push(Buffer.from('1234'));
              });
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
          signal: controller.signal,
          fs: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: unlinkSpy,
            open: async () => ({
              sync: vi.fn().mockResolvedValue(undefined),
              close: vi.fn().mockResolvedValue(undefined),
              createWriteStream: () =>
                new Writable({
                  write(_c, _e, cb) {
                    chunk1Written.resolve();
                    cb();
                  },
                }),
            }),
          },
          renameFn: renameSpy,
        });

        await chunk1Written.promise;
        req.emit('error', Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }));

        await expect(p).rejects.toThrow('ECONNRESET');
        expect(unlinkSpy).toHaveBeenCalledTimes(1);
        expect(renameSpy).not.toHaveBeenCalled();
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }
    });

    it('cleans up pre-response req.on("error") on both downloadBuffer and downloadFile and mid-response req.on("error") on downloadBuffer', async () => {
      // (i) Pre-response req.on('error') on BOTH downloadBuffer and downloadFile
      for (const mode of ['downloadBuffer', 'downloadFile'] as const) {
        const controller = new AbortController();
        const req = createMockRequest();
        let capturedCb: ((res: http.IncomingMessage) => void) | null = null;
        const requestStarted = createDeferred<void>();
        const openSpy = vi.fn();
        const onProgress = vi.fn();

        const httpClient: Pick<typeof http, 'get'> = {
          get: vi.fn((_u, _o, cb) => {
            capturedCb = cb as (r: http.IncomingMessage) => void;
            queueMicrotask(() => requestStarted.resolve());
            return req as unknown as http.ClientRequest;
          }) as unknown as typeof http.get,
        };

        const p =
          mode === 'downloadBuffer'
            ? downloadBuffer('http://127.0.0.1/refused', {
                httpClient,
                signal: controller.signal,
                onProgress,
              })
            : downloadFile('http://127.0.0.1/refused', '/virtual/refused.bin', {
                httpClient,
                signal: controller.signal,
                onProgress,
                fs: {
                  mkdir: vi.fn().mockResolvedValue(undefined),
                  open: openSpy,
                },
              });

        await requestStarted.promise;
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

        req.emit('error', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { code: 'ECONNREFUSED' }));
        await expect(p).rejects.toThrow('ECONNREFUSED');
        expect(req.destroy).toHaveBeenCalledTimes(1);
        expect(req.setTimeout).toHaveBeenCalledWith(0);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

        const lateRes = createMockResponse(200, { 'content-length': '4' });
        capturedCb!(lateRes);
        expect(() => lateRes.emit('data', Buffer.from('late'))).not.toThrow();
        expect(() => lateRes.emit('error', new Error('late stream error'))).not.toThrow();
        expect(lateRes.resume).toHaveBeenCalledTimes(1);
        if (mode === 'downloadFile') {
          expect(openSpy).not.toHaveBeenCalled();
        } else {
          expect(onProgress).not.toHaveBeenCalled();
        }
      }

      // (ii) Mid-response req.on('error') on downloadBuffer
      {
        const controller = new AbortController();
        const req = createMockRequest();
        const res = createMockResponse(200, { 'content-length': '10' });
        const destroySpy = vi.spyOn(res, 'destroy');
        const chunkReceived = createDeferred<void>();

        const p = downloadBuffer('http://127.0.0.1/mid-reset', {
          httpClient: {
            get: vi.fn((_u, _o, cb) => {
              queueMicrotask(() => {
                (cb as (r: http.IncomingMessage) => void)(res);
                res.emit('data', Buffer.from('1234'));
                chunkReceived.resolve();
              });
              return req as unknown as http.ClientRequest;
            }) as unknown as typeof http.get,
          },
          signal: controller.signal,
        });

        await chunkReceived.promise;
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
        req.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));

        await expect(p).rejects.toThrow('ECONNRESET');
        expect(req.destroy).toHaveBeenCalledTimes(1);
        expect(req.setTimeout).toHaveBeenCalledWith(0);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        expect(res.destroyed).toBe(true);
        expect(destroySpy).toHaveBeenCalledTimes(1);
      }
    });
  });
});
