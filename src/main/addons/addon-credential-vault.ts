import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AddonError,
  isBlockedCredentialEnvVar,
  resolveCredentialEnvVarName,
  type AddonCredentialField,
} from '@yumeshelf/addons';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import { resilientRename } from '../core/resilient-rename';
import type {
  SafeStorageLike,
  SecretPersistenceMode,
  SecretStoreFsPromises,
} from '../core/secret-store-types';
import { isSafeRecordKey } from '../library-state/scanner';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
  readonly #safeStorage: SafeStorageLike;
  readonly #credentialsFilePath: string;
  readonly #fsImpl: SecretStoreFsPromises;
  readonly #nowProvider: () => number;

  #addons: Record<string, Record<string, string>> = createEmptyAddonsMap();
  #loaded = false;
  #isFutureVersion = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: AddonCredentialVaultOptions) {
    this.#safeStorage = options.safeStorage;
    this.#credentialsFilePath = options.credentialsFilePath;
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

    if (!this.#safeStorage.isEncryptionAvailable()) {
      this.#loaded = true;
      return;
    }

    let encryptedBuffer: Buffer;
    try {
      encryptedBuffer = (await this.#fsImpl.readFile(this.#credentialsFilePath)) as Buffer;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.#loaded = true;
        return;
      }
      // Keep #loaded === false so subsequent calls retry disk hydration
      throw err;
    }

    try {
      const decryptedJson = this.#safeStorage.decryptString(encryptedBuffer);
      const parsed: unknown = JSON.parse(decryptedJson);
      if (!isPlainObject(parsed)) {
        throw new Error('Credentials payload must be a JSON object');
      }

      const schemaVersion = parsed.schemaVersion;
      if (
        typeof schemaVersion !== 'number' ||
        !Number.isInteger(schemaVersion) ||
        schemaVersion < 1
      ) {
        throw new Error('Invalid credentials schemaVersion');
      }

      if (schemaVersion > CURRENT_SCHEMA_VERSION) {
        this.#isFutureVersion = true;
        this.#addons = parseAddonsPayload(parsed.addons);
        this.#loaded = true;
        return;
      }

      if (!isPlainObject(parsed.addons)) {
        throw new Error('Credentials payload missing addons object');
      }

      this.#addons = parseAddonsPayload(parsed.addons);
      this.#loaded = true;
    } catch (err) {
      const quarantinePath = `${this.#credentialsFilePath}.corrupt.${this.#nowProvider()}`;
      await resilientRename(
        this.#credentialsFilePath,
        quarantinePath,
        5,
        50,
        { promises: this.#fsImpl } as unknown as typeof fs
      ).catch(() => {});
      console.warn('[addons][credential-vault] Quarantined corrupt or undecryptable credentials file:', {
        path: sanitizeUserPaths(quarantinePath),
        causeChain: extractSanitizedCauseChain(err),
      });
      this.#addons = createEmptyAddonsMap();
      this.#loaded = true;
    }
  }

  async #persist(nextAddons: Record<string, Record<string, string>>): Promise<void> {
    const plainAddons: Record<string, Record<string, string>> = {};
    for (const addonId of Object.keys(nextAddons)) {
      plainAddons[addonId] = { ...nextAddons[addonId] };
    }

    const payload = JSON.stringify({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      addons: plainAddons,
    });
    const encryptedBuffer = this.#safeStorage.encryptString(payload);
    await this.#fsImpl.mkdir(path.dirname(this.#credentialsFilePath), { recursive: true });

    const tmpPath = `${this.#credentialsFilePath}.tmp.${this.#nowProvider()}.${crypto.randomBytes(4).toString('hex')}`;
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await this.#fsImpl.open(tmpPath, 'w', 0o600);
      await handle.writeFile(encryptedBuffer);
      await handle.sync();
      await handle.close();
      handle = null;
      await resilientRename(
        tmpPath,
        this.#credentialsFilePath,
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

  getStatus(
    addonId: string,
    schema: readonly AddonCredentialField[]
  ): Promise<AddonCredentialStatus> {
    assertSafeKey(addonId, 'addonId');
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      const bucket = Object.hasOwn(this.#addons, addonId) ? this.#addons[addonId] : undefined;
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

    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      if (this.#isFutureVersion) {
        throw new Error('FUTURE_SCHEMA_VERSION');
      }

      const trimmed = value.trim();
      const nextAddons = cloneAddonsMap(this.#addons);
      if (trimmed.length > 0) {
        const bucket =
          Object.hasOwn(nextAddons, addonId)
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

      if (this.#safeStorage.isEncryptionAvailable()) {
        await this.#persist(nextAddons);
      }
      this.#addons = nextAddons;
    });
  }

  deleteCredential(addonId: string, key: string): Promise<void> {
    assertSafeKey(addonId, 'addonId');
    assertSafeKey(key, 'credential key');

    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      if (this.#isFutureVersion) {
        throw new Error('FUTURE_SCHEMA_VERSION');
      }

      const nextAddons = cloneAddonsMap(this.#addons);
      if (Object.hasOwn(nextAddons, addonId)) {
        delete nextAddons[addonId][key];
        if (Object.keys(nextAddons[addonId]).length === 0) {
          delete nextAddons[addonId];
        }
      }

      if (this.#safeStorage.isEncryptionAvailable()) {
        await this.#persist(nextAddons);
      }
      this.#addons = nextAddons;
    });
  }

  clearAddonCredentials(addonId: string): Promise<void> {
    assertSafeKey(addonId, 'addonId');

    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      const hasEntries =
        Object.hasOwn(this.#addons, addonId) && Object.keys(this.#addons[addonId]).length > 0;
      if (!hasEntries) {
        return;
      }
      if (this.#isFutureVersion) {
        throw new Error('FUTURE_SCHEMA_VERSION');
      }

      const nextAddons = cloneAddonsMap(this.#addons);
      delete nextAddons[addonId];

      if (this.#safeStorage.isEncryptionAvailable()) {
        await this.#persist(nextAddons);
      }
      this.#addons = nextAddons;
    });
  }

  resolveEnvForAddon(
    addonId: string,
    schema: readonly AddonCredentialField[]
  ): Promise<ResolvedAddonCredentialEnv> {
    assertSafeKey(addonId, 'addonId');

    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      const bucket = Object.hasOwn(this.#addons, addonId) ? this.#addons[addonId] : undefined;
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
