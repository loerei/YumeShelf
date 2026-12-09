import * as path from 'node:path';
import { AddonError, ShimFileCollisionError, isAddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { NOOP_LOGGER, safeLog, type AddonLogger, type AddonManifest } from './types.js';

export const SESSION_FILE_NAME = '.yumeshelf-session.json';
export const BACKUP_FILE_SUFFIX = '.yumeshelf-bak';
const MAX_FALLBACK_SCAN_CONCURRENCY = 16;

export interface AddonLifecycleEngineOptions {
  readonly logger?: AddonLogger;
  readonly targetPlatform?: NodeJS.Platform;
}

export interface EnabledAddonInput {
  readonly manifest: AddonManifest;
  readonly installDir: string;
  readonly variantIndex?: number;
}

export interface CompanionLaunchSpec {
  readonly addonId: string;
  readonly addonDir: string;
  readonly entryPoint: string;
  readonly args: readonly string[];
}

export interface PreparedLaunchPlan {
  readonly launchArgs: readonly string[];
  readonly launchEnv: Readonly<Record<string, string>>;
  readonly deployedFiles: readonly string[];
  readonly backedUpFiles: readonly string[];
  readonly createdDirs: readonly string[];
  readonly companions: readonly CompanionLaunchSpec[];
}

interface SessionJournal {
  readonly schemaVersion: 1;
  readonly status: 'deploying' | 'active';
  readonly deployedFiles: readonly string[];
  readonly backedUpFiles: readonly string[];
  readonly createdDirs: readonly string[];
}

function toPosix(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

export function isStrictlyContained(rootReal: string, targetReal: string): boolean {
  const normRoot = toPosix(rootReal);
  const normTarget = toPosix(targetReal);
  const rel = path.posix.relative(normRoot, normTarget);
  return rel !== '' && !rel.startsWith('..') && !path.posix.isAbsolute(rel);
}

async function assertTargetContainment(
  fs: IAddonFileSystem,
  gameDirReal: string,
  targetPath: string,
  operation: string
): Promise<void> {
  const normGameDir = toPosix(gameDirReal);
  const normTarget = toPosix(path.posix.resolve(normGameDir, targetPath.replace(/\\/g, '/')));
  const gameDirBasename = path.posix.basename(normGameDir);

  if (!isStrictlyContained(normGameDir, normTarget)) {
    throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Target "${targetPath}" escapes gameDir`, {
      operation,
      gameDirBasename,
    });
  }

  let curr = normTarget;
  while (true) {
    try {
      const stat = await fs.lstat(curr);
      if (stat.isSymbolicLink()) {
        throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Symlink target/ancestor forbidden: "${curr}"`, {
          operation,
          gameDirBasename,
        });
      }
      const currReal = toPosix(await fs.realpath(curr));
      if (currReal !== normGameDir && !isStrictlyContained(normGameDir, currReal)) {
        throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Resolved ancestor escapes gameDir: "${curr}"`, {
          operation,
          gameDirBasename,
        });
      }
      break;
    } catch (err) {
      if (isAddonError(err)) throw err;
      if (getErrCode(err) !== 'ENOENT') {
        throw new AddonError(
          'PATH_CONTAINMENT_VIOLATION',
          `Containment check failed for "${targetPath}"`,
          { operation, gameDirBasename },
          { cause: err }
        );
      }
      const parent = path.posix.dirname(curr);
      if (parent === curr) break;
      curr = parent;
    }
  }
}

export class AddonLifecycleEngine {
  private readonly fs: IAddonFileSystem;
  private readonly logger: AddonLogger;
  private readonly targetPlatform: NodeJS.Platform;

  constructor(fs?: IAddonFileSystem, options?: AddonLifecycleEngineOptions) {
    this.fs = fs ?? new NodeAddonFileSystem();
    this.logger = options?.logger ?? NOOP_LOGGER;
    this.targetPlatform = options?.targetPlatform ?? process.platform;
  }

  private isCaseInsensitivePlatform(): boolean {
    return this.targetPlatform === 'win32' || this.targetPlatform === 'darwin';
  }

  private normalizeCollisionKey(relPath: string): { readonly nfc: string; readonly key: string } {
    const nfc = relPath.replace(/\\/g, '/').normalize('NFC');
    const key = this.isCaseInsensitivePlatform() ? nfc.toLowerCase() : nfc;
    return { nfc, key };
  }

  async prepareLaunch(
    gameDir: string,
    enabledAddons: readonly EnabledAddonInput[]
  ): Promise<PreparedLaunchPlan> {
    const normGameDir = toPosix(gameDir);
    const sessionPath = `${normGameDir}/${SESSION_FILE_NAME}`;

    // Phase 1: Stale Recovery
    if (await this.fs.exists(sessionPath)) {
      safeLog(this.logger, 'warn', 'Detected stale session file before launch; running recovery', () => ({
        operation: 'lifecycle.staleRecovery',
        gameDirBasename: path.posix.basename(normGameDir),
      }));
      await this.cleanupSession(normGameDir);
    }

    // Phase 2: Zero-Mutation Pre-Flight Validation
    const gameDirReal = toPosix(await this.fs.realpath(normGameDir));
    const launchArgs: string[] = [];
    const launchEnv: Record<string, string> = {};
    const companions: CompanionLaunchSpec[] = [];

    const seenTargets = new Map<string, string>();
    const copyPlan: Array<{
      readonly addonId: string;
      readonly srcPath: string;
      readonly targetPath: string;
      readonly relPath: string;
    }> = [];

    for (const entry of enabledAddons) {
      const { manifest, installDir } = entry;
      if (manifest.strategy === 'launch-args' || manifest.strategy === 'composite') {
        if (manifest.launchArgs) {
          launchArgs.push(...manifest.launchArgs);
        }
        if (manifest.launchEnv) {
          Object.assign(launchEnv, manifest.launchEnv);
        }
      }

      const variant = manifest.variants?.[entry.variantIndex ?? 0];

      if ((manifest.strategy === 'companion' || manifest.strategy === 'composite') && variant?.entryPoint) {
        companions.push({
          addonId: manifest.id,
          addonDir: toPosix(installDir),
          entryPoint: variant.entryPoint,
          args: variant.companionArgs ?? [],
        });
      }

      if ((manifest.strategy === 'shim' || manifest.strategy === 'composite') && variant?.shimFiles) {
        const addonDirReal = toPosix(await this.fs.realpath(installDir));

        for (const relShim of variant.shimFiles) {
          const { nfc, key } = this.normalizeCollisionKey(relShim);
          const existingOwner = seenTargets.get(key);
          if (existingOwner && existingOwner !== manifest.id) {
            throw new ShimFileCollisionError([existingOwner, manifest.id], nfc);
          }
          seenTargets.set(key, manifest.id);

          const srcPath = `${toPosix(installDir)}/${nfc}`;
          try {
            const srcLstat = await this.fs.lstat(srcPath);
            if (srcLstat.isSymbolicLink()) {
              throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Shim source "${relShim}" is a symlink`, {
                operation: 'lifecycle.validateSource',
                gameDirBasename: path.posix.basename(gameDirReal),
              });
            }
            const srcReal = toPosix(await this.fs.realpath(srcPath));
            if (!isStrictlyContained(addonDirReal, srcReal)) {
              throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Shim source "${relShim}" escapes addonDir`, {
                operation: 'lifecycle.validateSource',
                gameDirBasename: path.posix.basename(gameDirReal),
              });
            }
          } catch (err) {
            if (isAddonError(err)) throw err;
            throw new AddonError(
              'PATH_CONTAINMENT_VIOLATION',
              `Failed validating shim source "${relShim}"`,
              { operation: 'lifecycle.validateSource', gameDirBasename: path.posix.basename(gameDirReal) },
              { cause: err }
            );
          }

          const targetPath = `${gameDirReal}/${nfc}`;
          await assertTargetContainment(this.fs, gameDirReal, targetPath, 'lifecycle.validateTarget');
          copyPlan.push({ addonId: manifest.id, srcPath, targetPath, relPath: nfc });
        }
      }
    }

    // Compute planned deployedFiles, backedUpFiles, and createdDirs (still zero mutations)
    const deployedFiles: string[] = [];
    const backedUpFiles: string[] = [];
    const createdDirsSet = new Set<string>();

    for (const item of copyPlan) {
      deployedFiles.push(item.targetPath);
      if (await this.fs.exists(item.targetPath)) {
        backedUpFiles.push(item.targetPath);
      }

      // Walk up parent directories that do not yet exist
      let dir = path.posix.dirname(item.targetPath);
      const missingAncestors: string[] = [];
      while (dir !== gameDirReal && isStrictlyContained(gameDirReal, dir)) {
        if (await this.fs.exists(dir)) break;
        missingAncestors.push(dir);
        dir = path.posix.dirname(dir);
      }
      for (let i = missingAncestors.length - 1; i >= 0; i--) {
        createdDirsSet.add(missingAncestors[i]);
      }
    }

    const createdDirs = [...createdDirsSet];

    if (copyPlan.length === 0) {
      return {
        launchArgs,
        launchEnv,
        deployedFiles,
        backedUpFiles,
        createdDirs,
        companions,
      };
    }

    // Phase 3: Commit 'deploying' Journal
    const deployingJournal: SessionJournal = {
      schemaVersion: 1,
      status: 'deploying',
      deployedFiles,
      backedUpFiles,
      createdDirs,
    };
    await this.fs.writeFileAtomic(sessionPath, JSON.stringify(deployingJournal, null, 2));

    // Phase 4: Transactional Mirror & Commit 'active'
    const backedUpSet = new Set(backedUpFiles);
    try {
      for (const dir of createdDirs) {
        await this.fs.mkdir(dir, { recursive: true });
      }
      for (const item of copyPlan) {
        if (backedUpSet.has(item.targetPath)) {
          await this.fs.rename(item.targetPath, `${item.targetPath}${BACKUP_FILE_SUFFIX}`);
        }
        await this.fs.copyFile(item.srcPath, item.targetPath);
      }
      const activeJournal: SessionJournal = {
        ...deployingJournal,
        status: 'active',
      };
      await this.fs.writeFileAtomic(sessionPath, JSON.stringify(activeJournal, null, 2));
    } catch (err) {
      try {
        await this.cleanupSession(normGameDir);
      } catch (rollbackErr) {
        safeLog(this.logger, 'warn', 'Rollback failed after Phase 4 deployment error', () => ({
          operation: 'lifecycle.rollback',
          gameDirBasename: path.posix.basename(gameDirReal),
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        }));
      }
      throw err;
    }

    return {
      launchArgs,
      launchEnv,
      deployedFiles,
      backedUpFiles,
      createdDirs,
      companions,
    };
  }

  async cleanupSession(gameDir: string): Promise<void> {
    const normGameDir = toPosix(gameDir);
    const gameDirReal = toPosix(await this.fs.realpath(normGameDir));
    const sessionPath = `${gameDirReal}/${SESSION_FILE_NAME}`;

    let rawText: string;
    try {
      const content = await this.fs.readFile(sessionPath, 'utf8');
      rawText = typeof content === 'string' ? content : content.toString('utf8');
    } catch (err) {
      if (getErrCode(err) === 'ENOENT') {
        return;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      safeLog(this.logger, 'warn', 'Corrupted .yumeshelf-session.json; running fallback .yumeshelf-bak scan', () => ({
        operation: 'lifecycle.fallbackScan',
        gameDirBasename: path.posix.basename(gameDirReal),
        error: err instanceof Error ? err.message : String(err),
      }));
      await this.runFallbackBackupScan(gameDirReal);
      await this.safeUnlinkSessionFile(gameDirReal, sessionPath);
      return;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      safeLog(this.logger, 'warn', 'Malformed .yumeshelf-session.json; running fallback scan', () => ({
        operation: 'lifecycle.fallbackScan',
        gameDirBasename: path.posix.basename(gameDirReal),
      }));
      await this.runFallbackBackupScan(gameDirReal);
      await this.safeUnlinkSessionFile(gameDirReal, sessionPath);
      return;
    }

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.schemaVersion !== 'number' || !Number.isInteger(obj.schemaVersion)) {
      safeLog(this.logger, 'warn', 'Missing schemaVersion in .yumeshelf-session.json; running fallback scan', () => ({
        operation: 'lifecycle.fallbackScan',
        gameDirBasename: path.posix.basename(gameDirReal),
      }));
      await this.runFallbackBackupScan(gameDirReal);
      await this.safeUnlinkSessionFile(gameDirReal, sessionPath);
      return;
    }

    if (obj.schemaVersion > 1) {
      throw new AddonError(
        'MANIFEST_VERSION_UNSUPPORTED',
        `Unsupported session journal schemaVersion: ${obj.schemaVersion} (expected 1)`,
        { operation: 'lifecycle.cleanupSession', schemaVersion: obj.schemaVersion }
      );
    }

    if (
      obj.schemaVersion !== 1 ||
      !Array.isArray(obj.deployedFiles) ||
      !Array.isArray(obj.backedUpFiles) ||
      !Array.isArray(obj.createdDirs)
    ) {
      safeLog(this.logger, 'warn', 'Invalid .yumeshelf-session.json envelope; running fallback scan', () => ({
        operation: 'lifecycle.fallbackScan',
        gameDirBasename: path.posix.basename(gameDirReal),
      }));
      await this.runFallbackBackupScan(gameDirReal);
      await this.safeUnlinkSessionFile(gameDirReal, sessionPath);
      return;
    }

    const deployedFiles = obj.deployedFiles.filter((x): x is string => typeof x === 'string');
    const backedUpFiles = obj.backedUpFiles.filter((x): x is string => typeof x === 'string');
    const createdDirs = obj.createdDirs.filter((x): x is string => typeof x === 'string');

    // Validate containment of all deserialized paths BEFORE any mutation
    for (const p of [...deployedFiles, ...backedUpFiles, ...createdDirs]) {
      await assertTargetContainment(this.fs, gameDirReal, p, 'lifecycle.cleanupContainment');
    }

    const backedUpSet = new Set(backedUpFiles.map((p) => toPosix(path.posix.resolve(gameDirReal, p))));

    // Crash-safe colliding-path rollback invariant:
    // For backedUpFiles: restore from .yumeshelf-bak if present; if ENOENT, leave target untouched!
    for (const p of backedUpFiles) {
      const target = toPosix(path.posix.resolve(gameDirReal, p));
      const bakPath = `${target}${BACKUP_FILE_SUFFIX}`;
      await assertTargetContainment(this.fs, gameDirReal, bakPath, 'lifecycle.restoreBackup');
      try {
        await this.fs.lstat(bakPath);
        await this.fs.rename(bakPath, target);
      } catch (err) {
        if (getErrCode(err) !== 'ENOENT') throw err;
      }
    }

    // Only unlink deployedFiles that are NOT in backedUpFiles
    for (const p of deployedFiles) {
      const target = toPosix(path.posix.resolve(gameDirReal, p));
      if (backedUpSet.has(target)) continue;
      try {
        await this.fs.unlink(target);
      } catch (err) {
        if (getErrCode(err) !== 'ENOENT') throw err;
      }
    }

    // Remove empty createdDirs in reverse depth-first order
    const sortedDirs = [...createdDirs]
      .map((d) => toPosix(path.posix.resolve(gameDirReal, d)))
      .sort((a, b) => b.split('/').length - a.split('/').length);
    for (const dir of sortedDirs) {
      try {
        await this.fs.rmdir(dir);
      } catch (err) {
        const code = getErrCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw err;
      }
    }

    await this.safeUnlinkSessionFile(gameDirReal, sessionPath);
  }

  private async safeUnlinkSessionFile(gameDirReal: string, sessionPath: string): Promise<void> {
    await assertTargetContainment(this.fs, gameDirReal, sessionPath, 'lifecycle.unlinkSession');
    try {
      await this.fs.unlink(sessionPath);
    } catch (err) {
      if (getErrCode(err) !== 'ENOENT') throw err;
    }
  }

  private async runFallbackBackupScan(gameDirReal: string): Promise<void> {
    const queue: string[] = [gameDirReal];
    const visited = new Set<string>([gameDirReal]);

    while (queue.length > 0) {
      const batch = queue.splice(0, MAX_FALLBACK_SCAN_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (dir) => {
          let names: string[];
          try {
            names = await this.fs.readdir(dir);
          } catch {
            return { subdirs: [] as string[], backups: [] as string[] };
          }
          const subdirs: string[] = [];
          const backups: string[] = [];

          for (const name of names) {
            const full = `${dir}/${name}`;
            try {
              const st = await this.fs.lstat(full);
              if (st.isSymbolicLink()) {
                continue;
              }
              if (st.isDirectory()) {
                if (!visited.has(full) && isStrictlyContained(gameDirReal, full)) {
                  visited.add(full);
                  subdirs.push(full);
                }
              } else if (st.isFile() && name.endsWith(BACKUP_FILE_SUFFIX)) {
                backups.push(full);
              }
            } catch {
              // Ignore disappearing entries during scan
            }
          }
          return { subdirs, backups };
        })
      );

      for (const r of results) {
        queue.push(...r.subdirs);
        for (const bakPath of r.backups) {
          const origPath = bakPath.slice(0, -BACKUP_FILE_SUFFIX.length);
          if (!isStrictlyContained(gameDirReal, origPath)) continue;
          try {
            await this.fs.rename(bakPath, origPath);
          } catch (err) {
            if (getErrCode(err) !== 'ENOENT') {
              safeLog(this.logger, 'warn', 'Failed restoring backup during fallback scan', () => ({
                operation: 'lifecycle.fallbackRestore',
                error: err instanceof Error ? err.message : String(err),
              }));
            }
          }
        }
      }
    }
  }

  async recoverCrashedSessions(targetDirs: readonly string[]): Promise<void> {
    for (const dir of targetDirs) {
      const normDir = toPosix(dir);
      const sessionPath = `${normDir}/${SESSION_FILE_NAME}`;
      if (await this.fs.exists(sessionPath)) {
        await this.cleanupSession(normDir);
      }
    }
  }
}
