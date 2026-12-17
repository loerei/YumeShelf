import { isPlainObject } from '../../shared/object-guards';
import { EncryptedJsonVault } from '../core/encrypted-json-vault';
import type {
  SafeStorageLike,
  SecretPersistenceMode,
  SecretStoreFsPromises,
} from '../core/secret-store-types';

export type { SafeStorageLike, SecretPersistenceMode, SecretStoreFsPromises };
export type SecretProviderId = 'azure' | 'deepl' | 'openai';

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

export class TranslationSecretStore {
  readonly #vault: EncryptedJsonVault<Partial<Record<SecretProviderId, string>>>;

  constructor(options: TranslationSecretStoreOptions) {
    this.#vault = new EncryptedJsonVault<Partial<Record<SecretProviderId, string>>>({
      safeStorage: options.safeStorage,
      filePath: options.secretsFilePath,
      currentSchemaVersion: CURRENT_SCHEMA_VERSION,
      emptyPayload: () => ({}),
      parsePayload: (raw, isFutureVersion) => {
        if (!isFutureVersion && !isPlainObject(raw.keys)) {
          throw new Error('Secrets payload missing keys object');
        }
        const loadedKeys: Partial<Record<SecretProviderId, string>> = {};
        if (isPlainObject(raw.keys)) {
          for (const provider of SECRET_PROVIDERS) {
            const val = raw.keys[provider];
            if (typeof val === 'string' && val.length > 0) {
              loadedKeys[provider] = val;
            }
          }
        }
        return loadedKeys;
      },
      serializePayload: (payload) => ({ keys: { ...payload } }),
      fsPromises: options.fsPromises,
      nowProvider: options.nowProvider,
      logPrefix: '[save-editor][secret-store]',
      resourceLabel: 'secrets file',
    });
  }

  get persistenceMode(): SecretPersistenceMode {
    return this.#vault.persistenceMode;
  }

  getKey(provider: SecretProviderId): Promise<string | undefined> {
    return this.#vault.read((keys) => keys[provider]);
  }

  setKey(provider: SecretProviderId, key: string): Promise<void> {
    return this.#vault
      .mutate((current) => {
        const trimmed = typeof key === 'string' ? key.trim() : '';
        const nextKeys: Partial<Record<SecretProviderId, string>> = { ...current };
        if (trimmed.length > 0) {
          nextKeys[provider] = trimmed;
        } else {
          delete nextKeys[provider];
        }
        return nextKeys;
      })
      .then(() => {});
  }

  clearKey(provider: SecretProviderId): Promise<void> {
    return this.#vault
      .mutate((current) => {
        const nextKeys: Partial<Record<SecretProviderId, string>> = { ...current };
        delete nextKeys[provider];
        return nextKeys;
      })
      .then(() => {});
  }

  getSecretStatus(): Promise<TranslationSecretStatus> {
    return this.#vault.read((keys) => ({
      persistenceMode: this.persistenceMode,
      configured: {
        azure: Boolean(keys.azure),
        deepl: Boolean(keys.deepl),
        openai: Boolean(keys.openai),
      },
    }));
  }
}
