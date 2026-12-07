import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BERGAMOT_MODEL_MANIFEST,
  PAIR_ID_REGEX,
  SHA256_HEX_REGEX,
  isSafeArtifactFilename,
  planBergamotRoute,
  type BergamotModelManifestEntry,
} from './model-manifest';
import {
  BergamotModelManager,
  MAX_REDIRECTS,
  assertAllowlistedHttpsUrl,
  fetchWithAllowlistedRedirects,
  type BergamotModelManagerFs,
} from './model-manager';

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

class InMemoryWritableStream extends Writable {
  readonly #chunks: Buffer[] = [];
  readonly #onCommit: (buf: Buffer) => void;
  readonly #onWriteHook?: (chunk: Buffer) => boolean;

  constructor(onCommit: (buf: Buffer) => void, onWriteHook?: (chunk: Buffer) => boolean) {
    super({ autoDestroy: true });
    this.#onCommit = onCommit;
    this.#onWriteHook = onWriteHook;
  }

  override write(
    chunk: unknown,
    encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
    cb?: (error: Error | null | undefined) => void
  ): boolean {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    if (this.#onWriteHook) {
      this.#chunks.push(buf);
      const result = this.#onWriteHook(buf);
      if (typeof encodingOrCb === 'function') encodingOrCb(null);
      else if (typeof cb === 'function') cb(null);
      return result;
    }
    return super.write(buf, encodingOrCb as BufferEncoding, cb);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#chunks.push(Buffer.from(chunk));
    callback();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.destroyed) {
      this.#onCommit(Buffer.concat(this.#chunks));
    }
    callback();
  }

  resumeDrain(): void {
    this.emit('drain');
  }
}

class MemoryFs implements BergamotModelManagerFs {
  readonly #path: typeof path.posix | typeof path.win32;
  readonly dirs = new Set<string>();
  readonly files = new Map<string, Buffer>();
  readonly calls: string[] = [];
  rmBehavior?: (targetPath: string, attempt: number) => Promise<void> | void;
  renameBehavior?: (oldPath: string, newPath: string) => Promise<void> | void;
  writeStreamFactory?: (filePath: string, commit: (buf: Buffer) => void) => InMemoryWritableStream;
  #rmAttempt = 0;

  constructor(platform: NodeJS.Platform = 'linux') {
    this.#path = platform === 'win32' ? path.win32 : path.posix;
  }

  #norm(p: string): string {
    return this.#path.resolve(p);
  }

  async mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void> {
    this.calls.push(`mkdir:${dirPath}`);
    const resolved = this.#norm(dirPath);
    if (options?.recursive) {
      let cur = resolved;
      while (true) {
        this.dirs.add(cur);
        const parent = this.#path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return;
    }
    this.dirs.add(resolved);
  }

  async readdir(dirPath: string): Promise<string[]> {
    this.calls.push(`readdir:${dirPath}`);
    const resolved = this.#norm(dirPath);
    if (!this.dirs.has(resolved)) {
      throw makeErrno('ENOENT', `ENOENT: no such directory '${resolved}'`);
    }
    const prefix = resolved.endsWith(this.#path.sep) ? resolved : `${resolved}${this.#path.sep}`;
    const children = new Set<string>();
    for (const d of this.dirs) {
      if (d.startsWith(prefix)) {
        const rest = d.slice(prefix.length);
        const first = rest.split(this.#path.sep)[0];
        if (first) children.add(first);
      }
    }
    for (const f of this.files.keys()) {
      if (f.startsWith(prefix)) {
        const rest = f.slice(prefix.length);
        const first = rest.split(this.#path.sep)[0];
        if (first) children.add(first);
      }
    }
    return [...children].sort();
  }

  async stat(targetPath: string): Promise<{ size: number; isDirectory(): boolean; isFile(): boolean }> {
    this.calls.push(`stat:${targetPath}`);
    const resolved = this.#norm(targetPath);
    const file = this.files.get(resolved);
    if (file !== undefined) {
      return {
        isDirectory: () => false,
        isFile: () => true,
        size: file.byteLength,
      };
    }
    if (this.dirs.has(resolved)) {
      return {
        isDirectory: () => true,
        isFile: () => false,
        size: 0,
      };
    }
    throw makeErrno('ENOENT', `ENOENT: no such file or directory '${resolved}'`);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.calls.push(`rename:${oldPath}->${newPath}`);
    if (this.renameBehavior) {
      await this.renameBehavior(oldPath, newPath);
    }
    const src = this.#norm(oldPath);
    const dst = this.#norm(newPath);
    if (!this.dirs.has(src) && !this.files.has(src)) {
      throw makeErrno('ENOENT', `ENOENT: cannot rename '${src}'`);
    }
    if (this.dirs.has(dst) || this.files.has(dst)) {
      throw makeErrno('EEXIST', `EEXIST: destination already exists '${dst}'`);
    }

    const srcPrefix = `${src}${this.#path.sep}`;
    if (this.dirs.has(src)) {
      const movedDirs: string[] = [];
      for (const d of this.dirs) {
        if (d === src || d.startsWith(srcPrefix)) {
          movedDirs.push(d);
        }
      }
      for (const d of movedDirs) {
        this.dirs.delete(d);
        this.dirs.add(d === src ? dst : `${dst}${d.slice(src.length)}`);
      }
      const movedFiles: Array<[string, Buffer]> = [];
      for (const [f, buf] of this.files.entries()) {
        if (f.startsWith(srcPrefix)) {
          movedFiles.push([f, buf]);
        }
      }
      for (const [f, buf] of movedFiles) {
        this.files.delete(f);
        this.files.set(`${dst}${f.slice(src.length)}`, buf);
      }
      return;
    }

    const buf = this.files.get(src)!;
    this.files.delete(src);
    this.files.set(dst, buf);
  }

  async rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    this.calls.push(`rm:${targetPath}`);
    this.#rmAttempt += 1;
    if (this.rmBehavior) {
      await this.rmBehavior(targetPath, this.#rmAttempt);
    }
    const resolved = this.#norm(targetPath);
    const exists = this.dirs.has(resolved) || this.files.has(resolved);
    if (!exists) {
      if (options?.force) return;
      throw makeErrno('ENOENT', `ENOENT: cannot remove '${resolved}'`);
    }
    const prefix = `${resolved}${this.#path.sep}`;
    for (const d of [...this.dirs]) {
      if (d === resolved || d.startsWith(prefix)) {
        this.dirs.delete(d);
      }
    }
    for (const f of [...this.files.keys()]) {
      if (f === resolved || f.startsWith(prefix)) {
        this.files.delete(f);
      }
    }
  }

  createWriteStream(filePath: string): Writable {
    this.calls.push(`createWriteStream:${filePath}`);
    const resolved = this.#norm(filePath);
    const commit = (buf: Buffer) => {
      this.files.set(resolved, buf);
    };
    if (this.writeStreamFactory) {
      return this.writeStreamFactory(resolved, commit);
    }
    return new InMemoryWritableStream(commit);
  }
}

function makeStreamResponse(
  chunks: Uint8Array[],
  status = 200,
  headers?: Record<string, string>
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

function buildTestManifest(payloadA = Buffer.from('model-bytes-hello'), payloadB = Buffer.from('vocab-bytes')): {
  manifest: readonly BergamotModelManifestEntry[];
  payloads: Record<string, Buffer>;
} {
  const urlA = 'https://storage.googleapis.com/moz-fx-translations-data/ja-en/model.jaen.bin.gz';
  const urlB = 'https://storage.googleapis.com/moz-fx-translations-data/ja-en/vocab.jaen.spm.gz';
  const manifest: BergamotModelManifestEntry[] = [
    {
      pairId: 'ja-en',
      from: 'ja',
      to: 'en',
      version: 'test-v1',
      license: 'MPL-2.0',
      totalBytes: payloadA.byteLength + payloadB.byteLength,
      artifacts: [
        {
          role: 'model',
          filename: 'model.jaen.bin.gz',
          url: urlA,
          bytes: payloadA.byteLength,
          sha256: sha256Hex(payloadA),
        },
        {
          role: 'vocab',
          filename: 'vocab.jaen.spm.gz',
          url: urlB,
          bytes: payloadB.byteLength,
          sha256: sha256Hex(payloadB),
        },
      ],
    },
  ];
  return {
    manifest,
    payloads: {
      [urlA]: payloadA,
      [urlB]: payloadB,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BERGAMOT_MODEL_MANIFEST schema invariants', () => {
  it('validates all pinned entries have https allowlisted URLs, 64-hex SHA-256, safe filenames, and consistent totals', () => {
    expect(BERGAMOT_MODEL_MANIFEST.length).toBeGreaterThanOrEqual(6);

    const pairIds = new Set<string>();
    for (const entry of BERGAMOT_MODEL_MANIFEST) {
      expect(PAIR_ID_REGEX.test(entry.pairId)).toBe(true);
      expect(entry.pairId).toBe(`${entry.from}-${entry.to}`);
      expect(pairIds.has(entry.pairId)).toBe(false);
      pairIds.add(entry.pairId);

      expect(entry.version.trim().length).toBeGreaterThan(0);
      expect(entry.license.trim().length).toBeGreaterThan(0);
      expect(entry.artifacts.length).toBeGreaterThanOrEqual(2);

      let sumBytes = 0;
      const filenames = new Set<string>();
      for (const artifact of entry.artifacts) {
        const parsed = assertAllowlistedHttpsUrl(artifact.url);
        expect(parsed.protocol).toBe('https:');
        expect(SHA256_HEX_REGEX.test(artifact.sha256)).toBe(true);
        expect(isSafeArtifactFilename(artifact.filename)).toBe(true);
        expect(filenames.has(artifact.filename)).toBe(false);
        filenames.add(artifact.filename);
        expect(artifact.bytes).toBeGreaterThan(0);
        sumBytes += artifact.bytes;
      }
      expect(entry.totalBytes).toBe(sumBytes);
    }

    expect(pairIds.has('ja-en')).toBe(true);
    expect(pairIds.has('zh-en')).toBe(true);
    expect(pairIds.has('en-vi')).toBe(true);
  });
});

describe('planBergamotRoute', () => {
  it('normalizes BCP-47 region/case/whitespace and resolves direct, pivot, missing, noop, and unsupported routes', () => {
    expect(planBergamotRoute('ja-JP', 'en-US', ['ja-en'])).toEqual({
      kind: 'direct',
      pairs: ['ja-en'],
    });

    expect(planBergamotRoute('  JA-jp ', ' en-US\n', ['ja-en'])).toEqual({
      kind: 'direct',
      pairs: ['ja-en'],
    });

    expect(planBergamotRoute('ja', 'zh-CN', ['ja-en', 'en-zh'])).toEqual({
      kind: 'pivot',
      pairs: ['ja-en', 'en-zh'],
    });

    expect(planBergamotRoute('ja', 'vi-VN', ['ja-en'])).toEqual({
      kind: 'missing',
      requiredPairs: ['ja-en', 'en-vi'],
      missingPairs: ['en-vi'],
      isPivot: true,
    });

    expect(planBergamotRoute('ja', 'zh-CN', [])).toEqual({
      kind: 'missing',
      requiredPairs: ['ja-en', 'en-zh'],
      missingPairs: ['ja-en', 'en-zh'],
      isPivot: true,
    });

    expect(planBergamotRoute('ja-JP', 'en-US', [])).toEqual({
      kind: 'missing',
      requiredPairs: ['ja-en'],
      missingPairs: ['ja-en'],
      isPivot: false,
    });
  });

  it('guards empty/whitespace subtags before identity check and never emits en-en pivots', () => {
    expect(planBergamotRoute('', '', ['ja-en'])).toEqual({
      kind: 'unsupported',
      sourceLang: '',
      targetLang: '',
    });
    expect(planBergamotRoute('   ', '  \n ', [])).toEqual({
      kind: 'unsupported',
      sourceLang: '   ',
      targetLang: '  \n ',
    });
    expect(planBergamotRoute('ja', '   ', ['ja-en'])).toEqual({
      kind: 'unsupported',
      sourceLang: 'ja',
      targetLang: '   ',
    });

    expect(planBergamotRoute('en', 'en', [])).toEqual({ kind: 'noop' });
    expect(planBergamotRoute('  EN-us ', 'en-GB', [])).toEqual({ kind: 'noop' });
    expect(planBergamotRoute('ja-JP', 'ja', [])).toEqual({ kind: 'noop' });

    expect(planBergamotRoute('en', 'xx', ['en-vi'])).toEqual({
      kind: 'unsupported',
      sourceLang: 'en',
      targetLang: 'xx',
    });
    expect(planBergamotRoute('xx', 'en', ['ja-en'])).toEqual({
      kind: 'unsupported',
      sourceLang: 'xx',
      targetLang: 'en',
    });
  });
});

describe('assertAllowlistedHttpsUrl & fetchWithAllowlistedRedirects', () => {
  it('rejects http:, credentials, non-default ports, and non-allowlisted hosts', () => {
    expect(() => assertAllowlistedHttpsUrl('http://storage.googleapis.com/a')).toThrow(/protocol/i);
    expect(() => assertAllowlistedHttpsUrl('https://user:pass@storage.googleapis.com/a')).toThrow(/credentials/i);
    expect(() => assertAllowlistedHttpsUrl('https://storage.googleapis.com:8443/a')).toThrow(/port/i);
    expect(() => assertAllowlistedHttpsUrl('https://evil.example.com/a')).toThrow(/host/i);
    expect(assertAllowlistedHttpsUrl('https://storage.googleapis.com/a').hostname).toBe('storage.googleapis.com');
  });

  it('follows allowlisted https 302 redirects and cancels 3xx bodies', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const redirectBody = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(redirectBody, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/model.bin.gz' },
        })
      )
      .mockResolvedValueOnce(makeStreamResponse([Buffer.from('ok')]));

    const res = await fetchWithAllowlistedRedirects(
      fetchMock,
      'https://github.com/mozilla/firefox-translations-models/raw/main/model.bin.gz'
    );

    expect(res.ok).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://github.com/mozilla/firefox-translations-models/raw/main/model.bin.gz',
      expect.objectContaining({ redirect: 'manual' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://objects.githubusercontent.com/model.bin.gz',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('rejects 302 redirect to http:// or non-allowlisted host BEFORE calling fetchImpl on the target', async () => {
    const fetchHttpDowngrade = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'http://storage.googleapis.com/downgrade.bin' },
      })
    );

    await expect(
      fetchWithAllowlistedRedirects(fetchHttpDowngrade, 'https://github.com/model.bin')
    ).rejects.toThrow(/protocol/i);
    expect(fetchHttpDowngrade).toHaveBeenCalledTimes(1);

    const fetchSsrf = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' },
      })
    );

    await expect(
      fetchWithAllowlistedRedirects(fetchSsrf, 'https://github.com/model.bin')
    ).rejects.toThrow(/host/i);
    expect(fetchSsrf).toHaveBeenCalledTimes(1);
  });

  it('rejects redirect chains exceeding MAX_REDIRECTS and cleans up .tmp', async () => {
    const { manifest } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    const fetchLoop = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      return new Response(null, {
        status: 302,
        headers: { location: `${url}?hop=next` },
      });
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchLoop,
      manifest,
    });

    await expect(manager.downloadModel('ja-en')).rejects.toThrow(
      new RegExp(`maximum redirect hops \\(${MAX_REDIRECTS}\\)`, 'i')
    );
    expect(fetchLoop).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
  });

  it('cancels response body deterministically on non-2xx HTTP status', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const errBody = new ReadableStream<Uint8Array>({ cancel: cancelSpy });
    const fetchErr = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(errBody, { status: 503 }));

    await expect(
      fetchWithAllowlistedRedirects(fetchErr, 'https://storage.googleapis.com/model.bin')
    ).rejects.toThrow(/HTTP 503/);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});

describe('BergamotModelManager', () => {
  it('performs zero filesystem I/O in constructor and treats sweepStaleTempFiles ENOENT as a clean no-op', async () => {
    const memFs = new MemoryFs('linux');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
    });

    expect(memFs.calls).toHaveLength(0);
    await expect(manager.sweepStaleTempFiles()).resolves.toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('sweeps stale *.tmp and orphaned *.bak.* entries while preserving installed models', async () => {
    const memFs = new MemoryFs('linux');
    await memFs.mkdir('/app-data/translation-models/bergamot/ja-en', { recursive: true });
    await memFs.mkdir('/app-data/translation-models/bergamot/ja-en.tmp', { recursive: true });
    await memFs.mkdir('/app-data/translation-models/bergamot/zh-en.bak.12345', { recursive: true });
    memFs.files.set('/app-data/translation-models/bergamot/ja-en/model.bin', Buffer.from('ok'));
    memFs.files.set('/app-data/translation-models/bergamot/ja-en.tmp/partial.bin', Buffer.from('bad'));
    memFs.files.set('/app-data/translation-models/bergamot/zh-en.bak.12345/old.bin', Buffer.from('old'));

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
    });

    await manager.sweepStaleTempFiles();

    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en')).toBe(true);
    expect(memFs.files.has('/app-data/translation-models/bergamot/ja-en/model.bin')).toBe(true);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/zh-en.bak.12345')).toBe(false);
  });

  it('downloads, verifies SHA-256, reports all 3 listModels() BergamotModelState variants, and deletes cleanly (MultiOS win32 & linux)', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const { manifest, payloads } = buildTestManifest();
      const memFs = new MemoryFs(platform);
      const userDataDir =
        platform === 'win32' ? 'C:\\Users\\Test\\AppData\\Roaming\\YumeShelf' : '/home/test/.config/YumeShelf';

      let releaseSecondChunk!: () => void;
      const firstChunkDelivered = new Promise<void>((resolve) => {
        releaseSecondChunk = resolve;
      });
      let resumeStream!: () => void;
      const pauseGate = new Promise<void>((resolve) => {
        resumeStream = resolve;
      });

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        const buf = payloads[url];
        if (!buf) return new Response(null, { status: 404 });

        if (url.includes('model.jaen')) {
          const part1 = buf.subarray(0, 5);
          const part2 = buf.subarray(5);
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(part1);
              await pauseGate;
              controller.enqueue(part2);
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        return makeStreamResponse([buf]);
      });

      const manager = new BergamotModelManager({
        userDataDir,
        targetPlatform: platform,
        fs: memFs,
        fetch: fetchMock,
        manifest,
      });

      // 1. Before download: not-installed
      const before = await manager.listModels();
      expect(before).toHaveLength(1);
      expect(before[0].state).toEqual({ kind: 'not-installed' });

      const progressEvents: number[] = [];
      const downloadPromise = manager.downloadModel('ja-en', {
        onProgress: (p) => {
          progressEvents.push(p.downloadedBytes);
          if (p.downloadedBytes >= 5) {
            releaseSecondChunk();
          }
        },
      });

      // 2. Mid-flight: downloading
      await firstChunkDelivered;
      const mid = await manager.listModels();
      expect(mid[0].state).toEqual({
        kind: 'downloading',
        downloadedBytes: 5,
        totalBytes: manifest[0].totalBytes,
        percent: Math.round((5 / manifest[0].totalBytes) * 100),
      });

      resumeStream();
      const installed = await downloadPromise;
      expect(installed.pairId).toBe('ja-en');
      expect(installed.sizeBytes).toBe(manifest[0].totalBytes);
      expect(progressEvents[progressEvents.length - 1]).toBe(manifest[0].totalBytes);

      // 3. After atomic rename: installed
      const after = await manager.listModels();
      expect(after[0].state).toEqual({
        kind: 'installed',
        sizeBytes: manifest[0].totalBytes,
      });

      // 4. After deleteModel: reverts to not-installed
      await manager.deleteModel('ja-en');
      const afterDelete = await manager.listModels();
      expect(afterDelete[0].state).toEqual({ kind: 'not-installed' });
      expect(await manager.getInstalledModelFiles('ja-en')).toBeNull();
    }
  });

  it('rejects byte-ceiling overruns and cleans up .tmp', async () => {
    const { manifest, payloads } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    const urlA = manifest[0].artifacts[0].url;
    const oversized = Buffer.concat([payloads[urlA], Buffer.from('EXTRA')]);

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === urlA) return makeStreamResponse([oversized]);
      return makeStreamResponse([payloads[url]]);
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
    });

    await expect(manager.downloadModel('ja-en')).rejects.toThrow(/exceeded byte ceiling/i);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en')).toBe(false);
  });

  it('rejects SHA-256 mismatch and removes all .tmp artifacts', async () => {
    const { manifest, payloads } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    const urlA = manifest[0].artifacts[0].url;
    const corrupted = Buffer.from(payloads[urlA]);
    corrupted[0] ^= 0xff;

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === urlA) return makeStreamResponse([corrupted]);
      return makeStreamResponse([payloads[url]]);
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
    });

    await expect(manager.downloadModel('ja-en')).rejects.toThrow(/SHA-256 mismatch/i);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
    expect(await manager.getInstalledModelFiles('ja-en')).toBeNull();
  });

  it('aborts hung fetchImpl on requestTimeoutMs using fake timers', async () => {
    vi.useFakeTimers();
    const { manifest } = buildTestManifest();
    const memFs = new MemoryFs('linux');

    const fetchHung = vi.fn<typeof fetch>((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchHung,
      manifest,
      requestTimeoutMs: 5_000,
    });

    const promise = manager.downloadModel('ja-en');
    const assertion = expect(promise).rejects.toThrow(/Request timed out after 5000ms/i);
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
  });

  it('aborts stalled stream on idleReadTimeoutMs with zero unhandled rejections using fake timers', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const { manifest } = buildTestManifest();
      const memFs = new MemoryFs('linux');
      const cancelSpy = vi.fn().mockResolvedValue(undefined);

      const fetchStalled = vi.fn<typeof fetch>(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('mod'));
          },
          cancel: cancelSpy,
        });
        return new Response(body, { status: 200 });
      });

      const manager = new BergamotModelManager({
        userDataDir: '/app-data',
        targetPlatform: 'linux',
        fs: memFs,
        fetch: fetchStalled,
        manifest,
        idleReadTimeoutMs: 2_000,
      });

      const promise = manager.downloadModel('ja-en');
      const assertion = expect(promise).rejects.toThrow(/stalled after 2000ms/i);
      await vi.advanceTimersByTimeAsync(2_000);
      await assertion;

      expect(cancelSpy).toHaveBeenCalled();
      expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces stream backpressure (waits for drain when write returns false) and aborts promptly while paused on drain', async () => {
    const payloadA = Buffer.from('chunk-1-chunk-2');
    const payloadB = Buffer.from('vocab');
    const { manifest, payloads } = buildTestManifest(payloadA, payloadB);

    // Part A: waits for 'drain' before proceeding to next chunk
    {
      const memFs = new MemoryFs('linux');
      const createdStreams: InMemoryWritableStream[] = [];
      let writeCount = 0;
      memFs.writeStreamFactory = (_filePath, commit) => {
        const ws = new InMemoryWritableStream(commit, () => {
          writeCount += 1;
          return writeCount !== 1; // Return false on first write to trigger backpressure
        });
        createdStreams.push(ws);
        return ws;
      };

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('model.jaen')) {
          return makeStreamResponse([payloadA.subarray(0, 7), payloadA.subarray(7)]);
        }
        return makeStreamResponse([payloads[url]]);
      });

      const manager = new BergamotModelManager({
        userDataDir: '/app-data',
        targetPlatform: 'linux',
        fs: memFs,
        fetch: fetchMock,
        manifest,
      });

      const downloadPromise = manager.downloadModel('ja-en');
      await new Promise((r) => setTimeout(r, 20));
      expect(writeCount).toBe(1);

      createdStreams[0].resumeDrain();
      await expect(downloadPromise).resolves.toMatchObject({ pairId: 'ja-en' });
      expect(writeCount).toBe(3); // 2 chunks for model + 1 chunk for vocab
    }

    // Part B: aborts promptly when AbortSignal fires while paused on 'drain'
    {
      const memFs = new MemoryFs('linux');
      let pausedOnFirstWrite!: () => void;
      const firstWriteHit = new Promise<void>((resolve) => {
        pausedOnFirstWrite = resolve;
      });
      memFs.writeStreamFactory = (_filePath, commit) => {
        return new InMemoryWritableStream(commit, () => {
          pausedOnFirstWrite();
          return false; // Never drains
        });
      };

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        return makeStreamResponse([payloads[url]]);
      });

      const manager = new BergamotModelManager({
        userDataDir: '/app-data',
        targetPlatform: 'linux',
        fs: memFs,
        fetch: fetchMock,
        manifest,
      });

      const controller = new AbortController();
      const promise = manager.downloadModel('ja-en', { signal: controller.signal });
      await firstWriteHit;
      controller.abort(new Error('user-cancelled-on-drain'));

      await expect(promise).rejects.toThrow(/abort|user-cancelled-on-drain/i);
      expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
    }
  });

  it('cleans up .tmp and releases lock when onProgress callback throws', async () => {
    const { manifest, payloads } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      return makeStreamResponse([payloads[url]]);
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
    });

    await expect(
      manager.downloadModel('ja-en', {
        onProgress: () => {
          throw new Error('progress-ui-boom');
        },
      })
    ).rejects.toThrow(/progress-ui-boom/);

    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);

    // Lock must be released so retry succeeds
    await expect(manager.downloadModel('ja-en')).resolves.toMatchObject({ pairId: 'ja-en' });
  });

  it('rejects path-traversal pairId inputs across downloadModel, deleteModel, and getInstalledModelFiles', async () => {
    const memFs = new MemoryFs('linux');
    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
    });

    const badIds = ['../evil', 'ja-en/../../etc', 'JA-EN', 'a-b', 'ja-en\\..\\x', ''];
    for (const badId of badIds) {
      await expect(manager.downloadModel(badId)).rejects.toThrow(/Invalid Bergamot model pairId/i);
      await expect(manager.deleteModel(badId)).rejects.toThrow(/Invalid Bergamot model pairId/i);
      await expect(manager.getInstalledModelFiles(badId)).rejects.toThrow(/Invalid Bergamot model pairId/i);
    }
  });

  it('enforces unified activePairOps lock across download-vs-download, delete-during-download, and download-during-delete', async () => {
    const { manifest, payloads } = buildTestManifest();
    const memFs = new MemoryFs('linux');

    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let downloadStarted!: () => void;
    const downloadStartedPromise = new Promise<void>((resolve) => {
      downloadStarted = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('model.jaen')) {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            downloadStarted();
            await downloadGate;
            controller.enqueue(payloads[url]);
            controller.close();
          },
        });
        return new Response(body, { status: 200 });
      }
      return makeStreamResponse([payloads[url]]);
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
    });

    const firstDownload = manager.downloadModel('ja-en');
    await downloadStartedPromise;

    await expect(manager.downloadModel('ja-en')).rejects.toThrow(/downloading/i);
    await expect(manager.deleteModel('ja-en')).rejects.toThrow(/downloading/i);

    releaseDownload();
    await firstDownload;

    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let deleteStarted!: () => void;
    const deleteStartedPromise = new Promise<void>((resolve) => {
      deleteStarted = resolve;
    });
    memFs.rmBehavior = async () => {
      deleteStarted();
      await deleteGate;
    };

    const deletePromise = manager.deleteModel('ja-en');
    await deleteStartedPromise;

    await expect(manager.downloadModel('ja-en')).rejects.toThrow(/deleting/i);
    await expect(manager.deleteModel('ja-en')).rejects.toThrow(/deleting/i);

    releaseDelete();
    await deletePromise;

    memFs.rmBehavior = undefined;
    expect(await manager.getInstalledModelFiles('ja-en')).toBeNull();
  });

  it('cancels mid-stream via AbortSignal, releases lock, and cleans up .tmp', async () => {
    const { manifest } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    let chunkSent!: () => void;
    const chunkSentPromise = new Promise<void>((resolve) => {
      chunkSent = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from('part'));
          chunkSent();
        },
      });
      return new Response(body, { status: 200 });
    });

    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
    });

    const controller = new AbortController();
    const promise = manager.downloadModel('ja-en', { signal: controller.signal });
    await chunkSentPromise;
    controller.abort(new Error('cancelled-by-user'));

    await expect(promise).rejects.toThrow(/cancelled-by-user/);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
    expect((await manager.listModels())[0].state).toEqual({ kind: 'not-installed' });
  });

  it('retries transient EBUSY/EPERM errors on deleteModel with bounded backoff via injected sleep seam', async () => {
    const { manifest, payloads } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      return makeStreamResponse([payloads[url]]);
    });
    const sleepCalls: number[] = [];
    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    await manager.downloadModel('ja-en');

    let deleteCalls = 0;
    memFs.rmBehavior = async () => {
      deleteCalls += 1;
      if (deleteCalls === 1) throw makeErrno('EBUSY', 'resource busy');
      if (deleteCalls === 2) throw makeErrno('EPERM', 'operation not permitted');
    };

    await expect(manager.deleteModel('ja-en')).resolves.toBeUndefined();
    expect(deleteCalls).toBe(3);
    expect(sleepCalls).toEqual([50, 100]);
    expect(await manager.getInstalledModelFiles('ja-en')).toBeNull();
  });

  it('atomically swaps existing installation via backup sibling and rolls back on swap failure', async () => {
    const { manifest, payloads } = buildTestManifest();
    const memFs = new MemoryFs('linux');
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      return makeStreamResponse([payloads[url]]);
    });
    const manager = new BergamotModelManager({
      userDataDir: '/app-data',
      targetPlatform: 'linux',
      fs: memFs,
      fetch: fetchMock,
      manifest,
      now: () => 1700000000000,
    });

    await manager.downloadModel('ja-en');
    expect(await manager.getInstalledModelFiles('ja-en')).not.toBeNull();

    await manager.downloadModel('ja-en');
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.bak.1700000000000')).toBe(false);
    expect(await manager.getInstalledModelFiles('ja-en')).not.toBeNull();

    memFs.renameBehavior = async (oldPath, newPath) => {
      if (oldPath.endsWith('ja-en.tmp') && newPath.endsWith('/ja-en')) {
        throw makeErrno('EACCES', 'simulated swap failure');
      }
    };

    await expect(manager.downloadModel('ja-en')).rejects.toThrow(/simulated swap failure/);
    memFs.renameBehavior = undefined;
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.tmp')).toBe(false);
    expect(memFs.dirs.has('/app-data/translation-models/bergamot/ja-en.bak.1700000000000')).toBe(false);
    expect(await manager.getInstalledModelFiles('ja-en')).not.toBeNull();
  });
});
