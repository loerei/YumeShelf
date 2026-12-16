import * as path from 'node:path';
import { AddonError, ShimFileCollisionError, isAddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import {
  dirnameCrossPlatform,
  isStrictlyContained,
  resolveCrossPlatformPath,
  toPosixPath,
} from './path-utils.js';
import {
  NOOP_LOGGER,
  safeLog,
  type AddonLogger,
  type AddonManifest,
  type ExternalExecutableSpec,
} from './types.js';

export { isStrictlyContained };

export const SESSION_FILE_NAME = '.yumeshelf-session.json';
export const BACKUP_FILE_SUFFIX = '.yumeshelf-bak';
export const MAX_SHIM_TEMPLATE_BYTES = 1_048_576;
const MAX_FALLBACK_SCAN_CONCURRENCY = 16;
const FORBIDDEN_TEMPLATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface AddonLifecycleEngineOptions {
  readonly logger?: AddonLogger;
  readonly targetPlatform?: NodeJS.Platform;
}

export interface EnabledAddonInput {
  readonly manifest: AddonManifest;
  readonly installDir: string;
  readonly variantIndex?: number;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
}

export interface CompanionLaunchSpec {
  readonly addonId: string;
  readonly addonDir: string;
  readonly entryPoint?: string;
  readonly args: readonly string[];
  readonly externalExecutableSpec?: ExternalExecutableSpec;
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

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

async function assertTargetContainment(
  fs: IAddonFileSystem,
  gameDirReal: string,
  targetPath: string,
  operation: string
): Promise<void> {
  const normGameDir = toPosixPath(gameDirReal);
  const normTarget = resolveCrossPlatformPath(normGameDir, targetPath);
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
      const currReal = toPosixPath(await fs.realpath(curr));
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
      const parent = dirnameCrossPlatform(curr);
      if (parent === curr) break;
      curr = parent;
    }
  }
}

function renderShimTemplate(
  templateText: string,
  entry: EnabledAddonInput
): string {
  const { manifest, settings } = entry;
  return templateText.replace(/\{\{settings\.([^}]+)\}\}/g, (_match, rawKey: string) => {
    if (
      FORBIDDEN_TEMPLATE_KEYS.has(rawKey) ||
      rawKey.startsWith('credential.') ||
      rawKey.startsWith('secret.') ||
      Object.prototype.hasOwnProperty.call(Object.prototype, rawKey)
    ) {
      throw new AddonError('ADDON_CONFIG_INVALID', `Forbidden template setting key "${rawKey}"`);
    }

    let resolved: unknown;
    if (settings !== undefined && Object.hasOwn(settings, rawKey) && settings[rawKey] !== undefined) {
      resolved = settings[rawKey];
    } else {
      const schemaField = manifest.configSchema?.find((f) => f.key === rawKey);
      if (schemaField && schemaField.default !== undefined) {
        resolved = schemaField.default;
      }
    }

    if (resolved === undefined) {
      throw new AddonError('ADDON_CONFIG_INVALID', `Missing or unresolved template setting "${rawKey}"`);
    }
    if (typeof resolved !== 'string' && typeof resolved !== 'number' && typeof resolved !== 'boolean') {
      throw new AddonError('ADDON_CONFIG_INVALID', `Invalid type for template setting "${rawKey}"`);
    }

    const strVal = String(resolved);
    if (strVal.includes('\r') || strVal.includes('\n') || strVal.includes('\0')) {
      throw new AddonError(
        'ADDON_CONFIG_INVALID',
        `Template setting "${rawKey}" contains forbidden control characters`
      );
    }
    return strVal;
  });
}

async function validateShimSourceFile(
  fs: IAddonFileSystem,
  addonDirReal: string,
  srcPath: string,
  relLabel: string,
  gameDirBasename: string
): Promise<{ readonly size: number; readonly isFile: boolean }> {
  try {
    const srcLstat = await fs.lstat(srcPath);
    if (srcLstat.isSymbolicLink()) {
      throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Shim source "${relLabel}" is a symlink`, {
        operation: 'lifecycle.validateSource',
        gameDirBasename,
      });
    }
    const srcReal = toPosixPath(await fs.realpath(srcPath));
    if (!isStrictlyContained(addonDirReal, srcReal)) {
      throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Shim source "${relLabel}" escapes addonDir`, {
        operation: 'lifecycle.validateSource',
        gameDirBasename,
      });
    }
    return { size: srcLstat.size, isFile: srcLstat.isFile() };
  } catch (err) {
    if (isAddonError(err)) throw err;
    throw new AddonError(
      'PATH_CONTAINMENT_VIOLATION',
      `Failed validating shim source "${relLabel}"`,
      { operation: 'lifecycle.validateSource', gameDirBasename },
      { cause: err }
    );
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
    const normGameDir = toPosixPath(gameDir);
    const sessionPath = resolveCrossPlatformPath(normGameDir, SESSION_FILE_NAME);

    // Phase 1: Stale Recovery
    if (await this.fs.exists(sessionPath)) {
      safeLog(this.logger, 'warn', 'Detected stale session file before launch; running recovery', () => ({
        operation: 'lifecycle.staleRecovery',
        gameDirBasename: path.posix.basename(normGameDir),
      }));
      await this.cleanupSession(normGameDir);
    }

    // Phase 2: Zero-Mutation Pre-Flight Validation
    const gameDirReal = toPosixPath(await this.fs.realpath(normGameDir));
    const launchArgs: string[] = [];
    const launchEnv: Record<string, string> = {};
    const companions: CompanionLaunchSpec[] = [];

    const seenTargets = new Map<string, string>();
    const deployPlan: Array<
      | {
          readonly kind: 'copy';
          readonly addonId: string;
          readonly srcPath: string;
          readonly targetPath: string;
          readonly relPath: string;
        }
      | {
          readonly kind: 'write';
          readonly addonId: string;
          readonly content: string;
          readonly targetPath: string;
          readonly relPath: string;
        }
    > = [];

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

      if (
        (manifest.strategy === 'companion' || manifest.strategy === 'composite') &&
        (Boolean(variant?.entryPoint) || manifest.externalExecutable !== undefined)
      ) {
        companions.push({
          addonId: manifest.id,
          addonDir: toPosixPath(installDir),
          ...(variant?.entryPoint ? { entryPoint: variant.entryPoint } : {}),
          args: variant?.companionArgs ?? [],
          ...(manifest.externalExecutable !== undefined
            ? { externalExecutableSpec: manifest.externalExecutable }
            : {}),
        });
      }

      if (
        (manifest.strategy === 'shim' || manifest.strategy === 'composite') &&
        (variant?.shimFiles?.length || variant?.shimTemplates?.length)
      ) {
        const addonDirReal = toPosixPath(await this.fs.realpath(installDir));
        const gameDirBasename = path.posix.basename(gameDirReal);

        let sourceBaseDir = installDir;
        if (variant.shimRoot) {
          sourceBaseDir = resolveCrossPlatformPath(installDir, variant.shimRoot);
          try {
            const rootLstat = await this.fs.lstat(sourceBaseDir);
            if (rootLstat.isSymbolicLink()) {
              throw new AddonError('PATH_CONTAINMENT_VIOLATION', `shimRoot "${variant.shimRoot}" is a symlink`, {
                operation: 'lifecycle.validateShimRoot',
                gameDirBasename,
              });
            }
            const rootReal = toPosixPath(await this.fs.realpath(sourceBaseDir));
            if (!isStrictlyContained(addonDirReal, rootReal)) {
              throw new AddonError('PATH_CONTAINMENT_VIOLATION', `shimRoot "${variant.shimRoot}" escapes addonDir`, {
                operation: 'lifecycle.validateShimRoot',
                gameDirBasename,
              });
            }
          } catch (err) {
            if (isAddonError(err)) throw err;
            throw new AddonError(
              'PATH_CONTAINMENT_VIOLATION',
              `Failed validating shimRoot "${variant.shimRoot}"`,
              { operation: 'lifecycle.validateShimRoot', gameDirBasename },
              { cause: err }
            );
          }
        }

        if (variant.shimFiles) {
          for (const relShim of variant.shimFiles) {
            const { nfc, key } = this.normalizeCollisionKey(relShim);
            const existingOwner = seenTargets.get(key);
            if (existingOwner && existingOwner !== manifest.id) {
              throw new ShimFileCollisionError([existingOwner, manifest.id], nfc);
            }
            seenTargets.set(key, manifest.id);

            const srcPath = resolveCrossPlatformPath(sourceBaseDir, nfc);
            await validateShimSourceFile(this.fs, addonDirReal, srcPath, relShim, gameDirBasename);

            const targetPath = resolveCrossPlatformPath(gameDirReal, nfc);
            await assertTargetContainment(this.fs, gameDirReal, targetPath, 'lifecycle.validateTarget');
            deployPlan.push({ kind: 'copy', addonId: manifest.id, srcPath, targetPath, relPath: nfc });
          }
        }

        if (variant.shimTemplates) {
          for (const tpl of variant.shimTemplates) {
            const { nfc: targetNfc, key: targetKey } = this.normalizeCollisionKey(tpl.target);
            const existingOwner = seenTargets.get(targetKey);
            if (existingOwner && existingOwner !== manifest.id) {
              throw new ShimFileCollisionError([existingOwner, manifest.id], targetNfc);
            }
            seenTargets.set(targetKey, manifest.id);

            const sourceNfc = tpl.source.replace(/\\/g, '/').normalize('NFC');
            const srcPath = resolveCrossPlatformPath(sourceBaseDir, sourceNfc);
            const srcInfo = await validateShimSourceFile(
              this.fs,
              addonDirReal,
              srcPath,
              tpl.source,
              gameDirBasename
            );
            if (!srcInfo.isFile) {
              throw new AddonError('PATH_CONTAINMENT_VIOLATION', `Shim template "${tpl.source}" is not a file`, {
                operation: 'lifecycle.validateTemplate',
                gameDirBasename,
              });
            }
            if (srcInfo.size > MAX_SHIM_TEMPLATE_BYTES) {
              throw new AddonError(
                'ARCHIVE_LIMIT_EXCEEDED',
                `Shim template "${tpl.source}" exceeds MAX_SHIM_TEMPLATE_BYTES (${MAX_SHIM_TEMPLATE_BYTES})`,
                { operation: 'lifecycle.validateTemplate', size: srcInfo.size, limit: MAX_SHIM_TEMPLATE_BYTES }
              );
            }

            const rawTemplate = await this.fs.readFile(srcPath, 'utf8');
            const templateText = typeof rawTemplate === 'string' ? rawTemplate : rawTemplate.toString('utf8');
            const rendered = renderShimTemplate(templateText, entry);

            const targetPath = resolveCrossPlatformPath(gameDirReal, targetNfc);
            await assertTargetContainment(this.fs, gameDirReal, targetPath, 'lifecycle.validateTarget');
            deployPlan.push({
              kind: 'write',
              addonId: manifest.id,
              content: rendered,
              targetPath,
              relPath: targetNfc,
            });
          }
        }
      }
    }

    // Compute planned deployedFiles, backedUpFiles, and createdDirs (still zero mutations)
    const deployedFiles: string[] = [];
    const backedUpFiles: string[] = [];
    const createdDirsSet = new Set<string>();

    for (const item of deployPlan) {
      deployedFiles.push(item.targetPath);
      if (await this.fs.exists(item.targetPath)) {
        backedUpFiles.push(item.targetPath);
      }

      // Walk up parent directories that do not yet exist
      let dir = dirnameCrossPlatform(item.targetPath);
      const missingAncestors: string[] = [];
      while (dir !== gameDirReal && isStrictlyContained(gameDirReal, dir)) {
        if (await this.fs.exists(dir)) break;
        missingAncestors.push(dir);
        dir = dirnameCrossPlatform(dir);
      }
      for (let i = missingAncestors.length - 1; i >= 0; i--) {
        createdDirsSet.add(missingAncestors[i]);
      }
    }

    const createdDirs = [...createdDirsSet];

    if (deployPlan.length === 0) {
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
      for (const item of deployPlan) {
        if (backedUpSet.has(item.targetPath)) {
          await this.fs.rename(item.targetPath, `${item.targetPath}${BACKUP_FILE_SUFFIX}`);
        }
        if (item.kind === 'copy') {
          await this.fs.copyFile(item.srcPath, item.targetPath);
        } else {
          await this.fs.writeFileAtomic(item.targetPath, item.content);
        }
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
    const normGameDir = toPosixPath(gameDir);
    const gameDirReal = toPosixPath(await this.fs.realpath(normGameDir));
    const sessionPath = resolveCrossPlatformPath(gameDirReal, SESSION_FILE_NAME);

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

    const backedUpSet = new Set(backedUpFiles.map((p) => resolveCrossPlatformPath(gameDirReal, p)));

    // Crash-safe colliding-path rollback invariant:
    // For backedUpFiles: restore from .yumeshelf-bak if present; if ENOENT, leave target untouched!
    for (const p of backedUpFiles) {
      const target = resolveCrossPlatformPath(gameDirReal, p);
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
      const target = resolveCrossPlatformPath(gameDirReal, p);
      if (backedUpSet.has(target)) continue;
      try {
        await this.fs.unlink(target);
      } catch (err) {
        if (getErrCode(err) !== 'ENOENT') throw err;
      }
    }

    // Remove empty createdDirs in reverse depth-first order
    const sortedDirs = [...createdDirs]
      .map((d) => resolveCrossPlatformPath(gameDirReal, d))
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
      const normDir = toPosixPath(dir);
      const sessionPath = resolveCrossPlatformPath(normDir, SESSION_FILE_NAME);
      if (await this.fs.exists(sessionPath)) {
        await this.cleanupSession(normDir);
      }
    }
  }
}
