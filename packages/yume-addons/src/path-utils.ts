import * as path from 'node:path';

const WINDOWS_DRIVE_RE = /^([a-zA-Z]):(\/.*)?$/;
const UNC_PREFIX_RE = /^\/\/[^/]+\/[^/]+(\/.*)?$/;

export function isWindowsStylePath(p: string): boolean {
  return WINDOWS_DRIVE_RE.test(p) || UNC_PREFIX_RE.test(p);
}

/**
 * Normalize path separators to POSIX forward slashes while preserving
 * Windows drive roots (`C:/`) and normalizing drive-letter casing (`c:/` -> `C:/`).
 */
export function toPosixPath(p: string): string {
  let normalized = p.replace(/\\/g, '/');
  const driveMatch = WINDOWS_DRIVE_RE.exec(normalized);
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase();
    const rest = driveMatch[2] ?? '/';
    normalized = `${drive}:${rest}`;
    return normalized.length > 3 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  }
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

/**
 * Resolve `target` against `baseDir` without corrupting Windows drive-letter
 * or UNC paths via `path.posix.resolve` (which treats `C:/...` as relative to cwd).
 */
export function resolveCrossPlatformPath(baseDir: string, target: string): string {
  const basePosix = toPosixPath(baseDir);
  const targetPosix = target.replace(/\\/g, '/');
  if (isWindowsStylePath(basePosix)) {
    return toPosixPath(path.win32.resolve(basePosix, targetPosix));
  }
  return toPosixPath(path.posix.resolve(basePosix, targetPosix));
}

/**
 * Cross-platform dirname that terminates at `C:/` for Windows drive roots
 * and `/` for POSIX roots instead of degrading `C:/foo` -> `C:` -> `.`.
 */
export function dirnameCrossPlatform(p: string): string {
  const norm = toPosixPath(p);
  if (isWindowsStylePath(norm)) {
    return toPosixPath(path.win32.dirname(norm));
  }
  return toPosixPath(path.posix.dirname(norm));
}

/**
 * Return true iff `targetReal` is strictly inside `rootReal` (not equal, not escaping
 * via `..`, not on another Windows drive or UNC share, and not mixing path styles).
 */
export function isStrictlyContained(rootReal: string, targetReal: string): boolean {
  const normRoot = toPosixPath(rootReal);
  const normTarget = toPosixPath(targetReal);
  if (isWindowsStylePath(normRoot) || isWindowsStylePath(normTarget)) {
    if (!isWindowsStylePath(normRoot) || !isWindowsStylePath(normTarget)) {
      return false;
    }
    const rel = path.win32.relative(normRoot, normTarget);
    return (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith('..\\') &&
      !rel.startsWith('../') &&
      !path.win32.isAbsolute(rel)
    );
  }
  const rel = path.posix.relative(normRoot, normTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel);
}

/**
 * Normalize a game directory path for session tracking and comparison:
 * Windows drive paths, `\\` UNC paths, and POSIX-normalized UNC paths (`//server/share/...`)
 * route through `path.win32.resolve`; other leading `/` paths route through `path.posix.resolve`;
 * relative paths fall back to `path.resolve`.
 */
export function normalizeGameDirPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('\\\\') ||
    UNC_PREFIX_RE.test(trimmed)
  ) {
    return path.win32.resolve(trimmed);
  }
  if (trimmed.startsWith('/')) {
    return path.posix.resolve(trimmed);
  }
  return path.resolve(trimmed);
}

/**
 * Resolve the sibling `addon-data` directory next to `addonsDir` across POSIX and Windows paths.
 */
export function resolveDefaultAddonDataDir(addonsDir: string): string {
  const parent = dirnameCrossPlatform(addonsDir);
  return parent.endsWith('/') ? `${parent}addon-data` : `${parent}/addon-data`;
}
