import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import { resilientRename } from './fs-utils';

export type SecretProviderId = 'azure' | 'deepl' | 'openai';
export type SecretPersistenceMode = 'os-keychain' | 'session-memory';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SecretStoreFsPromises {
  readFile: typeof fs.promises.readFile;
  open: typeof fs.promises.open;
  rename: typeof fs.promises.rename;
  unlink: typeof fs.promises.unlink;
  mkdir: typeof fs.promises.mkdir;
  copyFile?: typeof fs.promises.copyFile;
}

export interface TranslationSecretStoreOptions {
  readonly safeStorage: SafeStorageLike;
  readonly secretsFilePath: string;
  readonly fsPromises?: SecretStoreFsPromises;
  readonly nowProvider?: () => number;
}

export interface TranslationSecretStatus {
  readonly persistenceMode: SecretPersistenceMode;
  readonly configured: Record<SecretProviderId, boolean>;
}

const SECRET_PROVIDERS: readonly SecretProviderId[] = ['azure', 'deepl', 'openai'];
const CURRENT_SCHEMA_VERSION = 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class TranslationSecretStore {
  readonly #safeStorage: SafeStorageLike;
  readonly #secretsFilePath: string;
  readonly #fsImpl: SecretStoreFsPromises;
  readonly #nowProvider: () => number;

  #keys: Partial<Record<SecretProviderId, string>> = {};
  #loaded = false;
  #isFutureVersion = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: TranslationSecretStoreOptions) {
    this.#safeStorage = options.safeStorage;
    this.#secretsFilePath = options.secretsFilePath;
    this.#fsImpl = options.fsPromises ?? fs.promises;
    this.#nowProvider = options.nowProvider ?? Date.now;
  }

  get persistenceMode(): SecretPersistenceMode {
    return this.#safeStorage.isEncryptionAvailable() ? 'os-keychain' : 'session-memory';
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.catch(() => {}).then(operation);
    this.#queue = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) {
      return;
    }
    this.#loaded = true;

    if (!this.#safeStorage.isEncryptionAvailable()) {
      return;
    }

    let encryptedBuffer: Buffer;
    try {
      encryptedBuffer = (await this.#fsImpl.readFile(this.#secretsFilePath)) as Buffer;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        return;
      }
      throw err;
    }

    try {
      const decryptedJson = this.#safeStorage.decryptString(encryptedBuffer);
      const parsed: unknown = JSON.parse(decryptedJson);
      if (!isPlainObject(parsed)) {
        throw new Error('Secrets payload must be a JSON object');
      }

      const schemaVersion = parsed.schemaVersion;
      if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
        throw new Error('Invalid secrets schemaVersion');
      }

      if (schemaVersion > CURRENT_SCHEMA_VERSION) {
        this.#isFutureVersion = true;
        if (isPlainObject(parsed.keys)) {
          const loadedKeys: Partial<Record<SecretProviderId, string>> = {};
          for (const provider of SECRET_PROVIDERS) {
            const val = parsed.keys[provider];
            if (typeof val === 'string' && val.length > 0) {
              loadedKeys[provider] = val;
            }
          }
          this.#keys = loadedKeys;
        }
        return;
      }

      if (!isPlainObject(parsed.keys)) {
        throw new Error('Secrets payload missing keys object');
      }

      const loadedKeys: Partial<Record<SecretProviderId, string>> = {};
      for (const provider of SECRET_PROVIDERS) {
        const val = parsed.keys[provider];
        if (typeof val === 'string' && val.length > 0) {
          loadedKeys[provider] = val;
        }
      }
      this.#keys = loadedKeys;
    } catch (err) {
      const quarantinePath = `${this.#secretsFilePath}.corrupt.${this.#nowProvider()}`;
      await resilientRename(
        this.#secretsFilePath,
        quarantinePath,
        5,
        50,
        { promises: this.#fsImpl } as unknown as typeof fs
      ).catch(() => {});
      console.warn('[save-editor][secret-store] Quarantined corrupt or undecryptable secrets file:', {
        path: sanitizeUserPaths(quarantinePath),
        causeChain: extractSanitizedCauseChain(err),
      });
      this.#keys = {};
    }
  }

  async #persist(nextKeys: Partial<Record<SecretProviderId, string>>): Promise<void> {
    const payload = JSON.stringify({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      keys: nextKeys,
    });
    const encryptedBuffer = this.#safeStorage.encryptString(payload);
    await this.#fsImpl.mkdir(path.dirname(this.#secretsFilePath), { recursive: true });

    const tmpPath = `${this.#secretsFilePath}.tmp.${this.#nowProvider()}.${crypto.randomBytes(4).toString('hex')}`;
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await this.#fsImpl.open(tmpPath, 'w', 0o600);
      await handle.writeFile(encryptedBuffer);
      await handle.sync();
      await handle.close();
      handle = null;
      await resilientRename(
        tmpPath,
        this.#secretsFilePath,
        5,
        50,
        { promises: this.#fsImpl } as unknown as typeof fs
      );
    } catch (err) {
      if (handle !== null) {
        await handle.close().catch(() => {});
      }
      await this.#fsImpl.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  getKey(provider: SecretProviderId): Promise<string | undefined> {
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      return this.#keys[provider];
    });
  }

  setKey(provider: SecretProviderId, key: string): Promise<void> {
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      if (this.#isFutureVersion) {
        throw new Error('FUTURE_SCHEMA_VERSION');
      }

      const trimmed = typeof key === 'string' ? key.trim() : '';
      const nextKeys: Partial<Record<SecretProviderId, string>> = { ...this.#keys };
      if (trimmed.length > 0) {
        nextKeys[provider] = trimmed;
      } else {
        delete nextKeys[provider];
      }

      if (this.#safeStorage.isEncryptionAvailable()) {
        await this.#persist(nextKeys);
      }
      this.#keys = nextKeys;
    });
  }

  clearKey(provider: SecretProviderId): Promise<void> {
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      if (this.#isFutureVersion) {
        throw new Error('FUTURE_SCHEMA_VERSION');
      }

      const nextKeys: Partial<Record<SecretProviderId, string>> = { ...this.#keys };
      delete nextKeys[provider];

      if (this.#safeStorage.isEncryptionAvailable()) {
        await this.#persist(nextKeys);
      }
      this.#keys = nextKeys;
    });
  }

  getSecretStatus(): Promise<TranslationSecretStatus> {
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      return {
        persistenceMode: this.persistenceMode,
        configured: {
          azure: Boolean(this.#keys.azure),
          deepl: Boolean(this.#keys.deepl),
          openai: Boolean(this.#keys.openai),
        },
      };
    });
  }
}
