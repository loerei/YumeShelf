import { AddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { NOOP_LOGGER, safeLog, type AddonLogger, type InstalledAddonRecord } from './types.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface InstalledAddonsEnvelope {
  readonly schemaVersion: 1;
  readonly addons: readonly InstalledAddonRecord[];
}

export interface InstalledAddonStoreOptions {
  readonly nowFn?: () => number;
  readonly logger?: AddonLogger;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function assertNoForbiddenKeys(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new AddonError('MANIFEST_INVALID', `Forbidden prototype-pollution key "${key}" in installed store`);
    }
    assertNoForbiddenKeys((value as Record<string, unknown>)[key], seen);
  }
}

function sortAddonsAscending(records: readonly InstalledAddonRecord[]): InstalledAddonRecord[] {
  return [...records].sort((a, b) => a.installedAt.localeCompare(b.installedAt));
}

export class InstalledAddonStore {
  private readonly filePath: string;
  private readonly fs: IAddonFileSystem;
  private readonly nowFn: () => number;
  private readonly logger: AddonLogger;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, fs?: IAddonFileSystem, options?: InstalledAddonStoreOptions) {
    this.filePath = filePath;
    this.fs = fs ?? new NodeAddonFileSystem();
    this.nowFn = options?.nowFn ?? Date.now;
    this.logger = options?.logger ?? NOOP_LOGGER;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async quarantineCorrupt(reason: unknown): Promise<void> {
    const corruptPath = `${this.filePath}.corrupt.${this.nowFn()}`;
    try {
      await this.fs.rename(this.filePath, corruptPath);
    } catch (renameErr) {
      if (getErrCode(renameErr) !== 'ENOENT') {
        throw new AddonError(
          'MANIFEST_INVALID',
          `Failed to quarantine corrupt installed store "${this.filePath}"`,
          { operation: 'installedStore.quarantine' },
          { cause: renameErr }
        );
      }
    }
    safeLog(this.logger, 'warn', 'Quarantined corrupt installed.json', () => ({
      operation: 'installedStore.quarantine',
      corruptPath,
      error: reason instanceof Error ? reason.message : String(reason),
    }));
  }

  async load(): Promise<InstalledAddonsEnvelope> {
    let rawText: string;
    try {
      const content = await this.fs.readFile(this.filePath, 'utf8');
      rawText = typeof content === 'string' ? content : content.toString('utf8');
    } catch (err) {
      if (getErrCode(err) === 'ENOENT') {
        return { schemaVersion: 1, addons: [] };
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      await this.quarantineCorrupt(err);
      return { schemaVersion: 1, addons: [] };
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      await this.quarantineCorrupt(new Error('Installed store root is not an object'));
      return { schemaVersion: 1, addons: [] };
    }

    try {
      assertNoForbiddenKeys(parsed);
    } catch (err) {
      await this.quarantineCorrupt(err);
      return { schemaVersion: 1, addons: [] };
    }

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.schemaVersion !== 'number' || !Number.isInteger(obj.schemaVersion)) {
      await this.quarantineCorrupt(new Error('Missing or non-integer schemaVersion'));
      return { schemaVersion: 1, addons: [] };
    }

    if (obj.schemaVersion > 1) {
      throw new AddonError(
        'MANIFEST_VERSION_UNSUPPORTED',
        `Unsupported installed store schemaVersion: ${obj.schemaVersion} (expected 1)`,
        { operation: 'installedStore.load', schemaVersion: obj.schemaVersion }
      );
    }

    if (obj.schemaVersion !== 1 || !Array.isArray(obj.addons)) {
      await this.quarantineCorrupt(new Error('Invalid installed store envelope'));
      return { schemaVersion: 1, addons: [] };
    }

    const map = new Map<string, InstalledAddonRecord>();
    for (const item of obj.addons) {
      if (typeof item !== 'object' || item === null || typeof (item as InstalledAddonRecord).id !== 'string') {
        await this.quarantineCorrupt(new Error('Malformed InstalledAddonRecord entry'));
        return { schemaVersion: 1, addons: [] };
      }
      const rec = item as InstalledAddonRecord;
      map.set(rec.id, rec);
    }

    return {
      schemaVersion: 1,
      addons: sortAddonsAscending([...map.values()]),
    };
  }

  private async saveEnvelope(addons: readonly InstalledAddonRecord[]): Promise<InstalledAddonsEnvelope> {
    const envelope: InstalledAddonsEnvelope = {
      schemaVersion: 1,
      addons: sortAddonsAscending(addons),
    };
    await this.fs.writeFileAtomic(this.filePath, JSON.stringify(envelope, null, 2));
    return envelope;
  }

  async upsert(record: InstalledAddonRecord): Promise<InstalledAddonsEnvelope> {
    return this.enqueue(async () => {
      assertNoForbiddenKeys(record);
      const current = await this.load();
      const map = new Map<string, InstalledAddonRecord>();
      for (const item of current.addons) {
        map.set(item.id, item);
      }
      const normalized: InstalledAddonRecord = {
        ...record,
        installedAt: record.installedAt || new Date(this.nowFn()).toISOString(),
      };
      map.set(normalized.id, normalized);
      return this.saveEnvelope([...map.values()]);
    });
  }

  async remove(id: string): Promise<InstalledAddonsEnvelope> {
    return this.enqueue(async () => {
      const current = await this.load();
      const filtered = current.addons.filter((item) => item.id !== id);
      return this.saveEnvelope(filtered);
    });
  }

  async setPinned(id: string, pinned: boolean): Promise<InstalledAddonsEnvelope> {
    return this.enqueue(async () => {
      const current = await this.load();
      const updated = current.addons.map((item) => (item.id === id ? { ...item, pinned } : item));
      return this.saveEnvelope(updated);
    });
  }

  async setAutoUpdate(id: string, autoUpdate: boolean): Promise<InstalledAddonsEnvelope> {
    return this.enqueue(async () => {
      const current = await this.load();
      const updated = current.addons.map((item) => (item.id === id ? { ...item, autoUpdate } : item));
      return this.saveEnvelope(updated);
    });
  }

  async setExternalExecutablePath(
    id: string,
    exePath: string | null
  ): Promise<InstalledAddonsEnvelope> {
    return this.enqueue(async () => {
      const current = await this.load();
      const updated = current.addons.map((item) => {
        if (item.id !== id) {
          return item;
        }
        if (exePath === null) {
          const { externalExecutablePath: _omit, ...rest } = item;
          return rest;
        }
        return { ...item, externalExecutablePath: exePath };
      });
      return this.saveEnvelope(updated);
    });
  }
}
