import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ResolvePlaytimeHelperOptions } from './types.ts';

export function getHelperExeName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'playtime-helper.exe' : 'playtime-helper';
}

export function getNativeHelperProjectDir(repoRoot: string): string {
  return path.join(repoRoot, 'packages', 'yume-playtime', 'native');
}

export function getNativeHelperReleasePath(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(getNativeHelperProjectDir(repoRoot), 'target', 'release', getHelperExeName(platform));
}

export function getPackagedHelperRelativePath(platform: NodeJS.Platform = process.platform): string {
  return path.join('native', 'playtime-helper', getHelperExeName(platform));
}

export function resolvePackagedHelperPath(
  resourcesPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(resourcesPath, getPackagedHelperRelativePath(platform));
}

export function resolvePlaytimeHelperPath({
  isPackaged = false,
  repoRoot = '',
  resourcesPath = '',
  platform = process.platform
}: ResolvePlaytimeHelperOptions = {}): string {
  if (isPackaged) {
    return resolvePackagedHelperPath(resourcesPath, platform);
  }
  return getNativeHelperReleasePath(repoRoot, platform);
}

export function assertPlaytimeHelperExists(helperPath: string): string {
  if (!fs.existsSync(helperPath)) {
    throw new Error(`Playtime helper was not found: ${helperPath}`);
  }
  return helperPath;
}
