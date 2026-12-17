import type * as fs from 'node:fs';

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
  stat?: (targetPath: string) => Promise<{ mode?: number }>;
  chmod?: (targetPath: string, mode: number) => Promise<void>;
}
