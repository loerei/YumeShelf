/// <reference types="node" />
import type * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SaveEditorTranslationConfig, TranslationLogger } from '@yumeshelf/translator/types';

vi.mock('electron', () => ({
  app: undefined,
}));

import { createSaveEditorService } from './index';
import { FileTranslationCache } from './translation-cache';
import {
  TranslationSecretStore,
  type SafeStorageLike,
  type SecretStoreFsPromises,
} from './translation-secret-store';
import { createSaveEditorTranslationOrchestrator } from './translation-orchestrator';

function makeErrno(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? `${code}: error`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function createMemoryFs() {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>();

  const promises = {
    mkdir: vi.fn(async (p: string) => {
      dirs.add(path.resolve(p));
    }),
    access: vi.fn(async (p: string) => {
      const norm = path.resolve(p);
      if (!files.has(norm) && !dirs.has(norm)) throw makeErrno('ENOENT');
    }),
    readFile: vi.fn(async (p: string, encoding?: BufferEncoding) => {
      const norm = path.resolve(p);
      const buf = files.get(norm);
      if (!buf) throw makeErrno('ENOENT');
      return encoding ? buf.toString(encoding) : Buffer.from(buf);
    }),
    open: vi.fn(async (p: string) => {
      const norm = path.resolve(p);
      let written = Buffer.alloc(0);
      return {
        writeFile: vi.fn(async (data: Buffer | string) => {
          written = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8');
        }),
        sync: vi.fn(async () => {}),
        close: vi.fn(async () => {
          files.set(norm, written);
        }),
      };
    }),
    rename: vi.fn(async (src: string, dest: string) => {
      const ns = path.resolve(src);
      const nd = path.resolve(dest);
      const buf = files.get(ns);
      if (!buf) throw makeErrno('ENOENT');
      files.delete(ns);
      files.set(nd, buf);
    }),
    unlink: vi.fn(async (p: string) => {
      const norm = path.resolve(p);
      if (!files.has(norm)) throw makeErrno('ENOENT');
      files.delete(norm);
    }),
    stat: vi.fn(async (p: string) => {
      const norm = path.resolve(p);
      const buf = files.get(norm);
      if (!buf) throw makeErrno('ENOENT');
      return { isFile: () => true, size: buf.byteLength, mtimeMs: 0, mode: 0o644 };
    }),
    readdir: vi.fn(async (p: string) => {
      const norm = path.resolve(p);
      if (!dirs.has(norm)) throw makeErrno('ENOENT');
      return [...files.keys()]
        .filter((k) => path.dirname(k) === norm)
        .map((k) => path.basename(k));
    }),
  };

  return { files, dirs, promises };
}

function createFakeSafeStorage(): SafeStorageLike {
  const prefix = Buffer.from('ENCv1:');
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => Buffer.concat([prefix, Buffer.from(plainText, 'utf8')]),
    decryptString: (encrypted: Buffer) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Invalid ciphertext');
      }
      return encrypted.subarray(prefix.length).toString('utf8');
    },
  };
}

function createTestHarness(initialConfig: SaveEditorTranslationConfig = { provider: 'google-gtx' }) {
  const mem = createMemoryFs();
  const translationsDir = path.resolve('/mock-user-data');
  let activeConfig: SaveEditorTranslationConfig = initialConfig;

  const libraryState = {
    getGameRecord: vi.fn(),
    resolveLibraryConfig: vi.fn(async () => ({ saveEditorTranslation: activeConfig })),
    updateLibraryConfig: vi.fn(async (updates: { saveEditorTranslation?: SaveEditorTranslationConfig }) => {
      if (updates.saveEditorTranslation) {
        activeConfig = updates.saveEditorTranslation;
      }
      return { saveEditorTranslation: activeConfig };
    }),
  };

  const translationCache = new FileTranslationCache({
    translationsDir,
    fsPromises: mem.promises as unknown as typeof fs.promises,
    nowProvider: () => 1700000000000,
  });

  const secretStore = new TranslationSecretStore({
    safeStorage: createFakeSafeStorage(),
    secretsFilePath: path.join(translationsDir, 'save_editor_translation_secrets.enc'),
    fsPromises: mem.promises as unknown as SecretStoreFsPromises,
    nowProvider: () => 1700000000000,
  });

  const saveEditorService = createSaveEditorService({
    libraryState,
    saveFolderResolver: { resolveSaveFolder: vi.fn() },
    translationsDir,
    translationCache,
    fsPromises: mem.promises as unknown as typeof fs.promises,
    nowProvider: () => 1700000000000,
  });

  return { mem, translationsDir, libraryState, translationCache, secretStore, saveEditorService };
}

describe('SaveEditorTranslationOrchestrator (Real Pipeline + Cache + SecretStore)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shares FileTranslationCache with SaveEditorService so translateBatch and clearCache stay immediately consistent', async () => {
    const { libraryState, translationCache, secretStore, saveEditorService } = createTestHarness();

    const fetchFn: typeof fetch = vi.fn(async () => {
      return new Response(JSON.stringify([[['Health\n', 'HP'], ['Mana', 'MP']]]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const orchestrator = createSaveEditorTranslationOrchestrator({
      libraryState,
      secretStore,
      translationCache,
      fetchFn,
      sleep: async () => {},
    });

    const result = await orchestrator.translateBatch(['HP', 'MP'], 'en');
    expect(result).toEqual({ HP: 'Health', MP: 'Mana' });

    // Immediately visible to SaveEditorService.loadTranslations()
    expect(await saveEditorService.loadTranslations('en')).toEqual({ HP: 'Health', MP: 'Mana' });

    const stats = await orchestrator.getCacheStats('en');
    expect(stats.totalEntries).toBe(2);

    // clearCache clears what SaveEditorService.loadTranslations() returns
    await orchestrator.clearCache('en');
    expect(await saveEditorService.loadTranslations('en')).toEqual({});
  });

  it('flushes partial translations to disk in finally when aborted mid-batch', async () => {
    const { mem, translationsDir, libraryState, translationCache, secretStore } = createTestHarness();

    const controller = new AbortController();
    let callCount = 0;

    // Google GTX has maxItemsPerBatch=15 and maxConcurrency=1, so 20 items split into 2 sequential chunks.
    const items = Array.from({ length: 20 }, (_, i) => `Label_${i}`);
    const fetchFn: typeof fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        const lines = Array.from({ length: 15 }, (_, i) => `Translated_${i}`);
        return new Response(
          JSON.stringify([lines.map((t, i) => [i < 14 ? `${t}\n` : t, `Label_${i}`])]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });

    const orchestrator = createSaveEditorTranslationOrchestrator({
      libraryState,
      secretStore,
      translationCache,
      fetchFn,
      sleep: async () => {},
    });

    await expect(
      orchestrator.translateBatch(items, 'en', { signal: controller.signal })
    ).rejects.toThrow();

    // Verify chunk 0 translations were flushed to disk despite chunk 1 abort
    const enCachePath = path.resolve(path.join(translationsDir, 'save_editor_translations_en.json'));
    const rawDisk = mem.files.get(enCachePath)?.toString('utf8');
    expect(rawDisk).toBeDefined();
    const parsedDisk = JSON.parse(rawDisk!);
    expect(parsedDisk.entries.Label_0.v).toBe('Translated_0');
    expect(parsedDisk.entries.Label_14.v).toBe('Translated_14');
  });

  it('forwards injected logger to TranslationPipeline on recoverable and terminal failures', async () => {
    const { libraryState, translationCache, secretStore } = createTestHarness();
    const logger: TranslationLogger = {
      warn: vi.fn(),
      error: vi.fn(),
    };

    let calls = 0;
    const fetchFn: typeof fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        // Return 1 line for 2 inputs -> triggers structural drift bisect (logger.warn)
        return new Response(JSON.stringify([[['OnlyOneLine', 'HP']]]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Too Many Requests', {
        status: 429,
        headers: { 'retry-after': '1' },
      });
    });

    let tick = 1000;
    const orchestrator = createSaveEditorTranslationOrchestrator({
      libraryState,
      secretStore,
      translationCache,
      logger,
      fetchFn,
      now: () => tick,
      sleep: async (ms) => {
        tick += ms;
      },
      random: () => 0.5,
    });

    await expect(orchestrator.translateBatch(['HP', 'MP'], 'en')).rejects.toThrow();
    expect(logger.warn).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
  });

  it('redacts draft and stored secrets in testProvider errors and never exposes plaintext in getConfigStatus', async () => {
    const { libraryState, translationCache, secretStore } = createTestHarness();

    const fetchFn: typeof fetch = vi.fn(async () => {
      return new Response('Unauthorized', { status: 401 });
    });

    const orchestrator = createSaveEditorTranslationOrchestrator({
      libraryState,
      secretStore,
      translationCache,
      fetchFn,
      sleep: async () => {},
    });

    const authResult = await orchestrator.testProvider({
      provider: 'azure',
      azure: { region: 'eastus' },
      apiKey: 'SUPER_SECRET_AZURE_KEY',
    });
    expect(authResult.ok).toBe(false);
    expect(JSON.stringify(authResult)).not.toContain('SUPER_SECRET_AZURE_KEY');

    const endpointResult = await orchestrator.testProvider({
      provider: 'openai',
      openai: {
        baseUrl: 'http://remote.example.com/C:\\Users\\alice\\SUPER_SECRET_OPENAI_KEY',
        model: 'gpt-4o-mini',
      },
      apiKey: 'SUPER_SECRET_OPENAI_KEY',
    });
    expect(endpointResult.ok).toBe(false);
    if (!endpointResult.ok) {
      expect(endpointResult.code).toBe('INVALID_ENDPOINT');
      expect(endpointResult.error).not.toContain('SUPER_SECRET_OPENAI_KEY');
      expect(endpointResult.error).not.toContain('alice');
    }

    const status = await orchestrator.updateConfig({
      provider: 'azure',
      azure: { region: 'eastus' },
      apiKey: 'SUPER_SECRET_AZURE_KEY',
    });

    expect(status.config).toEqual({ provider: 'azure', azure: { region: 'eastus' } });
    expect(status.secretStatus).toEqual({
      persistenceMode: 'os-keychain',
      configured: { azure: true, deepl: false, openai: false },
    });
    expect(JSON.stringify(status)).not.toContain('SUPER_SECRET_AZURE_KEY');
  });

  it('persists bergamot.idleTimeoutMs via updateConfig and propagates normalized timeout to BergamotWorkerHost.setIdleTimeoutMs', async () => {
    const { libraryState, translationCache, secretStore } = createTestHarness();
    const setIdleTimeoutMs = vi.fn();

    const orchestrator = createSaveEditorTranslationOrchestrator({
      libraryState,
      secretStore,
      translationCache,
      bergamotWorkerHost: { setIdleTimeoutMs },
    });

    const status = await orchestrator.updateConfig({
      provider: 'bergamot',
      bergamot: { idleTimeoutMs: 120_000 },
    });

    expect(status.config).toEqual({
      provider: 'bergamot',
      bergamot: { idleTimeoutMs: 120_000 },
    });
    expect(setIdleTimeoutMs).toHaveBeenCalledWith(120_000);
  });
});
