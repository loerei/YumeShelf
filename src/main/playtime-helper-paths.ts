import * as path from 'node:path';
import {
  assertPlaytimeHelperExists,
  getHelperExeName,
  getNativeHelperProjectDir as getNativeHelperProjectDirBase,
  getNativeHelperReleasePath as getNativeHelperReleasePathBase,
  getPackagedHelperRelativePath,
  resolvePackagedHelperPath,
  resolvePlaytimeHelperPath as resolvePlaytimeHelperPathBase
} from '@yumeshelf/playtime';

export {
  assertPlaytimeHelperExists,
  getHelperExeName,
  getPackagedHelperRelativePath,
  resolvePackagedHelperPath
};

export const HELPER_EXE_NAME = getHelperExeName();

export function getRepoRoot(): string {
  return path.resolve(__dirname, '..', '..');
}

export function getNativeHelperProjectDir(): string {
  return getNativeHelperProjectDirBase(getRepoRoot());
}

export function getNativeHelperReleasePath(platform: NodeJS.Platform = process.platform): string {
  return getNativeHelperReleasePathBase(getRepoRoot(), platform);
}

export interface ResolvePlaytimeHelperOptions {
  app?: { isPackaged: boolean };
  resourcesPath?: string;
  platform?: NodeJS.Platform;
}

export function resolvePlaytimeHelperPath({
  app,
  resourcesPath = process.resourcesPath,
  platform = process.platform
}: ResolvePlaytimeHelperOptions = {}): string {
  return resolvePlaytimeHelperPathBase({
    isPackaged: Boolean(app?.isPackaged),
    repoRoot: getRepoRoot(),
    resourcesPath,
    platform
  });
}
