import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import { resilientRename, type ResilientRenameFsPromises } from './resilient-rename';

export const MAX_MIGRATION_DEPTH = 16;

export interface LegacyProfileMigrationStat {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink?(): boolean;
  dev?: number;
  ino?: number;
  mode?: number;
}

export interface LegacyProfileMigrationDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

export interface LegacyProfileMigrationFs extends ResilientRenameFsPromises {
  stat(targetPath: string): Promise<LegacyProfileMigrationStat>;
  lstat?(targetPath: string): Promise<LegacyProfileMigrationStat>;
  mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined | void>;
  readdir(dirPath: string, options: { withFileTypes: true }): Promise<LegacyProfileMigrationDirent[]>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

export interface MigrateLegacyProfileOptions {
  readonly appDataDir: string;
  readonly userDataDir: string;
  readonly isDev: boolean;
  readonly targetPlatform?: NodeJS.Platform;
  readonly fsPromises?: LegacyProfileMigrationFs;
  readonly renameFn?: (src: string, dest: string) => Promise<void>;
}

export interface LegacyProfileMigrationSummary {
  readonly migrated: string[];
  readonly skipped: string[];
}

async function statIfExists(
  fsImpl: Pick<LegacyProfileMigrationFs, 'stat' | 'lstat'>,
  targetPath: string,
  useLstat = true
): Promise<LegacyProfileMigrationStat | null> {
  try {
    return useLstat && typeof fsImpl.lstat === 'function'
      ? await fsImpl.lstat(targetPath)
      : await fsImpl.stat(targetPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

function isNonSymlinkFile(stat: LegacyProfileMigrationStat | null): boolean {
  return stat !== null && !stat.isSymbolicLink?.() && stat.isFile();
}

function isNonSymlinkDirectory(stat: LegacyProfileMigrationStat | null): boolean {
  return stat !== null && !stat.isSymbolicLink?.() && stat.isDirectory();
}

async function inspectCriticalDestination(
  fsImpl: Pick<LegacyProfileMigrationFs, 'stat' | 'lstat'>,
  destPath: string
): Promise<'absent' | 'exists'> {
  const destLstat = await statIfExists(fsImpl, destPath, true);
  if (destLstat === null) {
    return 'absent';
  }
  if (destLstat.isSymbolicLink?.()) {
    try {
      await fsImpl.stat(destPath);
    } catch (statErr: unknown) {
      const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
      const reason =
        statCode === 'ENOENT' || statCode === 'ENOTDIR'
          ? 'dangling symlink'
          : statCode === 'ELOOP'
            ? 'circular symlink'
            : `unresolvable symlink (${statCode ?? 'unknown error'})`;
      throw Object.assign(
        new Error(
          `Destination ${sanitizeUserPaths(destPath)} is a ${reason}; refusing to overwrite or orphan legacy profile data`,
          { cause: statErr }
        ),
        {
          code:
            statCode === 'ENOENT' || statCode === 'ENOTDIR'
              ? 'EEXIST'
              : (statCode ?? 'EEXIST'),
        }
      );
    }
  }
  return 'exists';
}

export async function migrateLegacyProfileStorage(
  options: MigrateLegacyProfileOptions
): Promise<LegacyProfileMigrationSummary> {
  const summary: LegacyProfileMigrationSummary = { migrated: [], skipped: [] };
  if (options.isDev) return summary; // Dev runs must NEVER touch production <appData>/YumeShelf

  const targetPlatform = options.targetPlatform ?? process.platform;
  const pathApi = targetPlatform === 'win32' ? path.win32 : path.posix;
  const rawAppData = typeof options.appDataDir === 'string' ? options.appDataDir.trim() : '';
  const rawUserData = typeof options.userDataDir === 'string' ? options.userDataDir.trim() : '';
  if (
    !rawAppData ||
    !rawUserData ||
    !pathApi.isAbsolute(rawAppData) ||
    !pathApi.isAbsolute(rawUserData)
  ) {
    return summary;
  }

  const fsImpl: LegacyProfileMigrationFs = options.fsPromises ?? fs.promises;
  const renameImpl =
    options.renameFn ??
    ((src: string, dest: string) => resilientRename(src, dest, 5, 50, { promises: fsImpl }));

  const normLegacy = pathApi.resolve(rawAppData, 'YumeShelf');
  const normUserData = pathApi.resolve(rawUserData);
  const expectedV2UserData = pathApi.resolve(rawAppData, 'yumeshelf');

  // Migrate strictly from V1 (<appData>/YumeShelf) to V2 (<appData>/yumeshelf) on POSIX volumes;
  // never hijack production <appData>/YumeShelf when launched with a custom --user-data-dir
  // (including same-parent custom or different-case sibling dirs) or on win32 case-insensitive volumes.
  if (
    targetPlatform === 'win32' ||
    normLegacy === normUserData ||
    normUserData !== expectedV2UserData
  ) {
    return summary;
  }

  const legacyStat = await statIfExists(fsImpl, normLegacy, true);
  if (!isNonSymlinkDirectory(legacyStat)) {
    return summary;
  }

  await fsImpl.mkdir(normUserData, { recursive: true });
  const userDataStat = await fsImpl.stat(normUserData);
  // No-op on case-insensitive POSIX volumes (e.g., default macOS APFS) or symlinks to same directory
  if (
    typeof legacyStat!.dev === 'number' &&
    typeof legacyStat!.ino === 'number' &&
    legacyStat!.ino !== 0 &&
    legacyStat!.dev === userDataStat.dev &&
    legacyStat!.ino === userDataStat.ino
  ) {
    return summary;
  }

  // 1. Primary-first atomic paired DB migration (critical: throws on primary failure; never moves .bak before primary)
  const pairedFiles: ReadonlyArray<readonly [string, string]> = [
    ['library_db.json', 'library_db.json.bak'],
    ['category_state.json', 'category_state.json.bak'],
  ];
  for (const [primaryName, backupName] of pairedFiles) {
    const srcPrimary = pathApi.join(normLegacy, primaryName);
    const srcBackup = pathApi.join(normLegacy, backupName);
    const destPrimary = pathApi.join(normUserData, primaryName);
    const destBackup = pathApi.join(normUserData, backupName);

    const hasSrcPrimary = isNonSymlinkFile(await statIfExists(fsImpl, srcPrimary, true));
    const hasSrcBackup = isNonSymlinkFile(await statIfExists(fsImpl, srcBackup, true));
    if (!hasSrcPrimary && !hasSrcBackup) {
      continue; // Avoid phantom skipped entries on post-migration boots
    }

    if ((await inspectCriticalDestination(fsImpl, destPrimary)) === 'exists') {
      if (hasSrcPrimary) summary.skipped.push(primaryName);
      if (hasSrcBackup) summary.skipped.push(backupName);
      continue; // Never overwrite existing V2 primary or mix stale V1 .bak with newer V2 primary
    }

    if (hasSrcPrimary) {
      await renameImpl(srcPrimary, destPrimary); // Fatal on failure; leaves srcBackup untouched
      summary.migrated.push(primaryName);
      if (hasSrcBackup) {
        try {
          if ((await statIfExists(fsImpl, destBackup, true)) !== null) {
            summary.skipped.push(backupName);
          } else {
            await renameImpl(srcBackup, destBackup);
            summary.migrated.push(backupName);
          }
        } catch (backupErr: unknown) {
          console.warn(
            '[PROFILE_MIGRATION] Failed to migrate rolling backup after primary succeeded:',
            {
              file: backupName,
              errorChain: extractSanitizedCauseChain(backupErr),
            }
          );
        }
      }
    } else if (hasSrcBackup) {
      if ((await inspectCriticalDestination(fsImpl, destBackup)) === 'exists') {
        summary.skipped.push(backupName);
      } else {
        await renameImpl(srcBackup, destBackup); // Fatal when only backup exists
        summary.migrated.push(backupName);
      }
    }
  }

  // 2. Best-effort recursive migration for rebuildable cache directories (locales/, language-pack-cache/)
  const migrateDirRecursive = async (relDir: string, depth: number): Promise<void> => {
    if (depth >= MAX_MIGRATION_DEPTH) {
      summary.skipped.push(relDir);
      return;
    }
    const srcDir = pathApi.join(normLegacy, relDir);
    let entries: LegacyProfileMigrationDirent[];
    try {
      const srcDirStat = await statIfExists(fsImpl, srcDir, true);
      if (!isNonSymlinkDirectory(srcDirStat)) {
        return;
      }
      const destDir = pathApi.join(normUserData, relDir);
      const destDirStat = await statIfExists(fsImpl, destDir, true);
      if (destDirStat !== null && !isNonSymlinkDirectory(destDirStat)) {
        summary.skipped.push(relDir);
        return;
      }
      await fsImpl.mkdir(destDir, { recursive: true });
      entries = await fsImpl.readdir(srcDir, { withFileTypes: true });
    } catch (dirErr: unknown) {
      summary.skipped.push(relDir);
      console.warn('[PROFILE_MIGRATION] Failed to access rebuildable cache directory:', {
        dir: sanitizeUserPaths(relDir),
        errorChain: extractSanitizedCauseChain(dirErr),
      });
      return;
    }
    for (const entry of entries) {
      if (
        !entry.name ||
        entry.name === '.' ||
        entry.name === '..' ||
        pathApi.basename(entry.name) !== entry.name ||
        entry.isSymbolicLink?.()
      ) {
        summary.skipped.push(pathApi.join(relDir, entry.name || '<invalid>'));
        continue;
      }
      const childRel = pathApi.join(relDir, entry.name);
      const srcChild = pathApi.join(normLegacy, childRel);
      try {
        const srcChildStat = await statIfExists(fsImpl, srcChild, true);
        if (isNonSymlinkDirectory(srcChildStat)) {
          await migrateDirRecursive(childRel, depth + 1);
        } else if (isNonSymlinkFile(srcChildStat)) {
          const destFile = pathApi.join(normUserData, childRel);
          if ((await statIfExists(fsImpl, destFile, true)) !== null) {
            summary.skipped.push(childRel);
            continue;
          }
          await renameImpl(srcChild, destFile);
          summary.migrated.push(childRel);
        }
      } catch (cacheErr: unknown) {
        summary.skipped.push(childRel);
        console.warn('[PROFILE_MIGRATION] Failed to migrate rebuildable cache entry:', {
          entry: sanitizeUserPaths(childRel),
          errorChain: extractSanitizedCauseChain(cacheErr),
        });
      }
    }
  };
  for (const dirName of ['locales', 'language-pack-cache']) {
    await migrateDirRecursive(dirName, 0);
  }
  return summary;
}

export interface StartupProfileMigrationGateDeps {
  readonly app: { getPath(name: 'appData'): string; quit(): void };
  readonly dialog: { showErrorBox(title: string, content: string): void };
  readonly paths: { readonly userDataDir: string; readonly isDev: boolean };
  readonly migrate?: (
    options: MigrateLegacyProfileOptions
  ) => Promise<LegacyProfileMigrationSummary>;
}

export async function runStartupProfileMigrationGate(
  deps: StartupProfileMigrationGateDeps
): Promise<boolean> {
  const migrateFn = deps.migrate ?? migrateLegacyProfileStorage;
  try {
    const migration = await migrateFn({
      appDataDir: deps.app.getPath('appData'),
      userDataDir: deps.paths.userDataDir,
      isDev: deps.paths.isDev,
    });
    if (migration.migrated.length > 0) {
      console.info('[MAIN][PROFILE_MIGRATION] Migrated legacy profile storage:', {
        migratedCount: migration.migrated.length,
        migrated: migration.migrated,
        skippedCount: migration.skipped.length,
      });
    }
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    console.error('[MAIN][PROFILE_MIGRATION] Fatal legacy profile migration error:', {
      ...(code ? { code } : {}),
      userDataDir: sanitizeUserPaths(deps.paths.userDataDir),
      errorChain: extractSanitizedCauseChain(err),
    });
    deps.dialog.showErrorBox(
      'YumeShelf Startup Migration Error',
      `Failed to migrate existing profile data safely (${sanitizeUserPaths(err instanceof Error ? err.message || err.name : err) || 'Unknown error'}). YumeShelf will exit without modifying your library.`
    );
    deps.app.quit();
    return false;
  }
}
