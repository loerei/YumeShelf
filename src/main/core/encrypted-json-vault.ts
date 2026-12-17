import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject } from '../../shared/object-guards';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import { resilientRename } from './resilient-rename';
import type {
  SafeStorageLike,
  SecretPersistenceMode,
  SecretStoreFsPromises,
} from './secret-store-types';

export const VAULT_NO_CHANGE = Symbol('VAULT_NO_CHANGE');

export interface EncryptedJsonVaultQuarantineWarningInfo {
  readonly filePath: string;
  readonly corruptPath: string;
  readonly error: unknown;
  readonly quarantineFailed: boolean;
  readonly quarantineError?: unknown;
}

export interface EncryptedJsonVaultOptions<TPayload> {
  readonly safeStorage: SafeStorageLike;
  readonly filePath: string;
  readonly currentSchemaVersion: number;
  readonly emptyPayload: () => TPayload;
  readonly parsePayload: (raw: Record<string, unknown>, isFutureVersion: boolean) => TPayload;
  readonly serializePayload: (payload: TPayload) => Record<string, unknown>;
  readonly onFutureVersionMutation?: () => Error;
  readonly fsPromises?: SecretStoreFsPromises;
  readonly nowProvider?: () => number;
  readonly nextQuarantineSequence?: () => number;
  readonly logPrefix?: string;
  readonly resourceLabel?: string;
  readonly onQuarantineWarning?: (info: EncryptedJsonVaultQuarantineWarningInfo) => void;
}

let vaultQuarantineSequence = 0;

function defaultNextQuarantineSequence(): number {
  return ++vaultQuarantineSequence;
}

function defaultFutureVersionError(): Error {
  return new Error('FUTURE_SCHEMA_VERSION');
}

export class EncryptedJsonVault<TPayload> {
  readonly #safeStorage: SafeStorageLike;
  readonly #filePath: string;
  readonly #currentSchemaVersion: number;
  readonly #emptyPayload: () => TPayload;
  readonly #parsePayload: (raw: Record<string, unknown>, isFutureVersion: boolean) => TPayload;
  readonly #serializePayload: (payload: TPayload) => Record<string, unknown>;
  readonly #onFutureVersionMutation: () => Error;
  readonly #fsImpl: SecretStoreFsPromises;
  readonly #nowProvider: () => number;
  readonly #nextQuarantineSequence: () => number;
  readonly #logPrefix: string;
  readonly #resourceLabel: string;
  readonly #onQuarantineWarning?: (info: EncryptedJsonVaultQuarantineWarningInfo) => void;

  #payload: TPayload;
  #loaded = false;
  #isFutureVersion = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: EncryptedJsonVaultOptions<TPayload>) {
    if (!Number.isInteger(options.currentSchemaVersion) || options.currentSchemaVersion < 1) {
      throw new RangeError('EncryptedJsonVault currentSchemaVersion must be a positive integer');
    }

    this.#safeStorage = options.safeStorage;
    this.#filePath = options.filePath;
    this.#currentSchemaVersion = options.currentSchemaVersion;
    this.#emptyPayload = options.emptyPayload;
    this.#parsePayload = options.parsePayload;
    this.#serializePayload = options.serializePayload;
    this.#onFutureVersionMutation = options.onFutureVersionMutation ?? defaultFutureVersionError;
    this.#fsImpl = options.fsPromises ?? fs.promises;
    this.#nowProvider = options.nowProvider ?? Date.now;
    this.#nextQuarantineSequence = options.nextQuarantineSequence ?? defaultNextQuarantineSequence;
    this.#logPrefix = options.logPrefix ?? '[core][encrypted-json-vault]';
    this.#resourceLabel = options.resourceLabel ?? 'encrypted vault file';
    this.#onQuarantineWarning = options.onQuarantineWarning;
    this.#payload = options.emptyPayload();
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
      encryptedBuffer = (await this.#fsImpl.readFile(this.#filePath)) as Buffer;
    } catch (err: unknown) {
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(decryptedJson);
      } catch {
        throw new Error('Vault JSON payload is malformed');
      }
      if (!isPlainObject(parsed)) {
        throw new Error('Encrypted vault payload must be a JSON object');
      }
      const schemaVersion = parsed.schemaVersion;
      if (
        typeof schemaVersion !== 'number' ||
        !Number.isInteger(schemaVersion) ||
        schemaVersion < 1
      ) {
        throw new Error('Invalid encrypted vault schemaVersion');
      }
      const isFutureVersion = schemaVersion > this.#currentSchemaVersion;
      const nextPayload = this.#parsePayload(parsed, isFutureVersion);
      this.#isFutureVersion = isFutureVersion;
      this.#payload = nextPayload;
      this.#loaded = true;
    } catch (err: unknown) {
      const seq = this.#nextQuarantineSequence();
      const quarantinePath = `${this.#filePath}.corrupt.${this.#nowProvider()}.${seq}`;
      let quarantineFailed = false;
      let quarantineError: unknown;
      try {
        await resilientRename(this.#filePath, quarantinePath, 5, 50, { promises: this.#fsImpl });
      } catch (renameErr: unknown) {
        quarantineFailed = true;
        quarantineError = renameErr;
      }

      this.#isFutureVersion = false;
      this.#payload = this.#emptyPayload();
      this.#loaded = true;

      const info: EncryptedJsonVaultQuarantineWarningInfo = {
        filePath: sanitizeUserPaths(this.#filePath),
        corruptPath: sanitizeUserPaths(quarantinePath),
        error: err,
        quarantineFailed,
        ...(quarantineFailed ? { quarantineError } : {}),
      };

      try {
        if (this.#onQuarantineWarning) {
          this.#onQuarantineWarning(info);
        } else {
          const message = info.quarantineFailed
            ? `${this.#logPrefix} Corrupt or undecryptable ${this.#resourceLabel} detected (quarantine rename failed):`
            : `${this.#logPrefix} Quarantined corrupt or undecryptable ${this.#resourceLabel}:`;
          console.warn(message, {
            filePath: info.filePath,
            path: info.corruptPath,
            quarantineFailed: info.quarantineFailed,
            causeChain: extractSanitizedCauseChain(info.error),
            ...(info.quarantineFailed
              ? { quarantineErrorChain: extractSanitizedCauseChain(info.quarantineError) }
              : {}),
          });
        }
      } catch {
        // Isolate warning sink errors so corrupt-file recovery never aborts
      }
    }
  }

  async #persist(nextPayload: TPayload): Promise<void> {
    const payload = JSON.stringify({
      ...this.#serializePayload(nextPayload),
      schemaVersion: this.#currentSchemaVersion,
    });
    const encryptedBuffer = this.#safeStorage.encryptString(payload);
    await this.#fsImpl.mkdir(path.dirname(this.#filePath), { recursive: true });

    const tmpPath = `${this.#filePath}.tmp.${this.#nowProvider()}.${crypto.randomBytes(6).toString('hex')}`;
    let handle: fs.promises.FileHandle | null = null;
    let tmpCreated = false;
    try {
      handle = await this.#fsImpl.open(tmpPath, 'wx', 0o600);
      tmpCreated = true;
      await handle.writeFile(encryptedBuffer);
      await handle.sync();
      const openHandle = handle;
      handle = null;
      await openHandle.close();
      await resilientRename(tmpPath, this.#filePath, 5, 50, { promises: this.#fsImpl });
    } catch (err: unknown) {
      if (handle !== null) {
        const openHandle = handle;
        handle = null;
        try {
          await openHandle.close();
        } catch {
          // Preserve primary persist failure and continue temp-file cleanup
        }
      }
      if (tmpCreated) {
        try {
          await this.#fsImpl.unlink(tmpPath);
        } catch {
          // Best-effort temp-file cleanup
        }
      }
      throw err;
    }
  }

  read<TResult>(reader: (payload: TPayload) => TResult): Promise<TResult> {
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      return reader(this.#payload);
    });
  }

  mutate(updater: (current: TPayload) => TPayload | typeof VAULT_NO_CHANGE): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#ensureLoaded();
      const nextPayload = updater(this.#payload);
      if (nextPayload === VAULT_NO_CHANGE) {
        return false;
      }
      if (this.#isFutureVersion) {
        throw this.#onFutureVersionMutation();
      }
      if (this.#safeStorage.isEncryptionAvailable()) {
        await this.#persist(nextPayload);
      }
      this.#payload = nextPayload;
      return true;
    });
  }
}
