import {
  AddonError,
  isBlockedCredentialEnvVar,
  resolveCredentialEnvVarName,
  type AddonCredentialField,
} from '@yumeshelf/addons';
import { isPlainObject, isSafeRecordKey } from '../../shared/object-guards';
import { EncryptedJsonVault, VAULT_NO_CHANGE } from '../core/encrypted-json-vault';
import type {
  SafeStorageLike,
  SecretPersistenceMode,
  SecretStoreFsPromises,
} from '../core/secret-store-types';

export const MAX_CREDENTIAL_VALUE_CHARS = 8192;
const CURRENT_SCHEMA_VERSION = 1;

export interface AddonCredentialVaultOptions {
  readonly safeStorage: SafeStorageLike;
  readonly credentialsFilePath: string;
  readonly fsPromises?: SecretStoreFsPromises;
  readonly nowProvider?: () => number;
}

export interface AddonCredentialStatus {
  readonly persistenceMode: SecretPersistenceMode;
  readonly configured: Record<string, boolean>;
}

export interface ResolvedAddonCredentialEnv {
  readonly env: Record<string, string>;
  readonly secretValues: string[];
  readonly missingRequired: string[];
}

function assertSafeKey(value: unknown, kind: 'addonId' | 'credential key'): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    !isSafeRecordKey(value) ||
    !isSafeRecordKey(value.trim())
  ) {
    throw new AddonError('CREDENTIAL_INVALID_KEY', `Invalid ${kind}`);
  }
}

function createEmptyAddonsMap(): Record<string, Record<string, string>> {
  return Object.create(null) as Record<string, Record<string, string>>;
}

function cloneAddonsMap(
  source: Record<string, Record<string, string>>
): Record<string, Record<string, string>> {
  const next = createEmptyAddonsMap();
  for (const addonId of Object.keys(source)) {
    if (!isSafeRecordKey(addonId)) continue;
    const bucket = source[addonId];
    if (!bucket) continue;
    const nextBucket = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(bucket)) {
      if (!isSafeRecordKey(key)) continue;
      nextBucket[key] = bucket[key];
    }
    if (Object.keys(nextBucket).length > 0) {
      next[addonId] = nextBucket;
    }
  }
  return next;
}

function parseAddonsPayload(rawAddons: unknown): Record<string, Record<string, string>> {
  const loaded = createEmptyAddonsMap();
  if (!isPlainObject(rawAddons)) {
    return loaded;
  }
  for (const addonId of Object.keys(rawAddons)) {
    if (!isSafeRecordKey(addonId)) continue;
    const rawBucket = rawAddons[addonId];
    if (!isPlainObject(rawBucket)) continue;
    const bucket = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(rawBucket)) {
      if (!isSafeRecordKey(key)) continue;
      const val = rawBucket[key];
      if (typeof val === 'string' && val.length > 0 && !val.includes('\0')) {
        bucket[key] = val;
      }
    }
    if (Object.keys(bucket).length > 0) {
      loaded[addonId] = bucket;
    }
  }
  return loaded;
}

export class AddonCredentialVault {
  readonly #vault: EncryptedJsonVault<Record<string, Record<string, string>>>;

  constructor(options: AddonCredentialVaultOptions) {
    this.#vault = new EncryptedJsonVault<Record<string, Record<string, string>>>({
      safeStorage: options.safeStorage,
      filePath: options.credentialsFilePath,
      currentSchemaVersion: CURRENT_SCHEMA_VERSION,
      emptyPayload: createEmptyAddonsMap,
      parsePayload: (raw, isFutureVersion) => {
        if (!isFutureVersion && !isPlainObject(raw.addons)) {
          throw new Error('Credentials payload missing addons object');
        }
        return parseAddonsPayload(raw.addons);
      },
      serializePayload: (payload) => {
        const plainAddons: Record<string, Record<string, string>> = {};
        for (const addonId of Object.keys(payload)) {
          plainAddons[addonId] = { ...payload[addonId] };
        }
        return { addons: plainAddons };
      },
      fsPromises: options.fsPromises,
      nowProvider: options.nowProvider,
      logPrefix: '[addons][credential-vault]',
      resourceLabel: 'credentials file',
    });
  }

  get persistenceMode(): SecretPersistenceMode {
    return this.#vault.persistenceMode;
  }

  getStatus(
    addonId: string,
    schema: readonly AddonCredentialField[]
  ): Promise<AddonCredentialStatus> {
    assertSafeKey(addonId, 'addonId');
    return this.#vault.read((addons) => {
      const bucket = Object.hasOwn(addons, addonId) ? addons[addonId] : undefined;
      const configured: Record<string, boolean> = {};
      for (const field of schema) {
        if (!isSafeRecordKey(field.key)) continue;
        configured[field.key] = Boolean(
          bucket && Object.hasOwn(bucket, field.key) && bucket[field.key].length > 0
        );
      }
      return {
        persistenceMode: this.persistenceMode,
        configured,
      };
    });
  }

  setCredential(addonId: string, key: string, value: string): Promise<void> {
    assertSafeKey(addonId, 'addonId');
    assertSafeKey(key, 'credential key');
    if (typeof value !== 'string') {
      throw new AddonError('CREDENTIAL_INVALID_KEY', 'Credential value must be a string');
    }
    if (value.length > MAX_CREDENTIAL_VALUE_CHARS) {
      throw new AddonError(
        'CREDENTIAL_INVALID_KEY',
        `Credential value exceeds maximum length of ${MAX_CREDENTIAL_VALUE_CHARS} characters`
      );
    }
    if (value.includes('\0')) {
      throw new AddonError('CREDENTIAL_INVALID_KEY', 'Credential value must not contain NUL bytes');
    }

    return this.#vault
      .mutate((current) => {
        const trimmed = value.trim();
        const nextAddons = cloneAddonsMap(current);
        if (trimmed.length > 0) {
          const bucket = Object.hasOwn(nextAddons, addonId)
            ? nextAddons[addonId]
            : (Object.create(null) as Record<string, string>);
          bucket[key] = trimmed;
          nextAddons[addonId] = bucket;
        } else if (Object.hasOwn(nextAddons, addonId)) {
          delete nextAddons[addonId][key];
          if (Object.keys(nextAddons[addonId]).length === 0) {
            delete nextAddons[addonId];
          }
        }
        return nextAddons;
      })
      .then(() => {});
  }

  deleteCredential(addonId: string, key: string): Promise<void> {
    assertSafeKey(addonId, 'addonId');
    assertSafeKey(key, 'credential key');

    return this.#vault
      .mutate((current) => {
        const nextAddons = cloneAddonsMap(current);
        if (Object.hasOwn(nextAddons, addonId)) {
          delete nextAddons[addonId][key];
          if (Object.keys(nextAddons[addonId]).length === 0) {
            delete nextAddons[addonId];
          }
        }
        return nextAddons;
      })
      .then(() => {});
  }

  clearAddonCredentials(addonId: string): Promise<void> {
    assertSafeKey(addonId, 'addonId');

    return this.#vault
      .mutate((current) => {
        const hasEntries =
          Object.hasOwn(current, addonId) && Object.keys(current[addonId]).length > 0;
        if (!hasEntries) {
          return VAULT_NO_CHANGE;
        }
        const nextAddons = cloneAddonsMap(current);
        delete nextAddons[addonId];
        return nextAddons;
      })
      .then(() => {});
  }

  resolveEnvForAddon(
    addonId: string,
    schema: readonly AddonCredentialField[]
  ): Promise<ResolvedAddonCredentialEnv> {
    assertSafeKey(addonId, 'addonId');

    return this.#vault.read((addons) => {
      const bucket = Object.hasOwn(addons, addonId) ? addons[addonId] : undefined;
      const env: Record<string, string> = {};
      const secretValues: string[] = [];
      const missingRequired: string[] = [];

      for (const field of schema) {
        assertSafeKey(field.key, 'credential key');
        const envVar = resolveCredentialEnvVarName(field);
        if (isBlockedCredentialEnvVar(envVar)) {
          throw new AddonError(
            'CREDENTIAL_INVALID_KEY',
            `Blocked credential environment variable "${envVar}"`
          );
        }

        const value = bucket && Object.hasOwn(bucket, field.key) ? bucket[field.key] : undefined;
        if (typeof value === 'string' && value.length > 0) {
          env[envVar] = value;
          secretValues.push(value);
        } else if (field.required) {
          missingRequired.push(field.key);
        }
      }

      return { env, secretValues, missingRequired };
    });
  }
}
