import * as path from 'node:path';
import { AddonError } from './errors.js';
import type { IAddonFileSystem } from './fs-adapter.js';
import { toPosixPath } from './path-utils.js';
import type { ExternalExecutableSpec } from './types.js';

const BLOCKED_EXTERNAL_EXE_EXT = /\.(?:bat|cmd)$/i;

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

export async function validateExternalExecutablePath(
  fs: IAddonFileSystem,
  rawPath: string,
  spec?: ExternalExecutableSpec
): Promise<string> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new AddonError('EXTERNAL_EXECUTABLE_MISSING', 'External executable path is required', {
      operation: 'externalExecutable.validate',
    });
  }

  if (rawPath.includes('\0')) {
    throw new AddonError(
      'EXTERNAL_EXECUTABLE_INVALID',
      'External executable path must not contain NUL bytes',
      { operation: 'externalExecutable.validate' }
    );
  }

  const trimmed = rawPath.trim();
  if (BLOCKED_EXTERNAL_EXE_EXT.test(trimmed)) {
    throw new AddonError(
      'EXTERNAL_EXECUTABLE_INVALID',
      'Batch scripts (.bat/.cmd) are forbidden as external executables',
      { operation: 'externalExecutable.validate' }
    );
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(trimmed);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new AddonError(
        'EXTERNAL_EXECUTABLE_MISSING',
        'Configured external executable does not exist on disk',
        { operation: 'externalExecutable.realpath' },
        { cause: err }
      );
    }
    throw new AddonError(
      'EXTERNAL_EXECUTABLE_INVALID',
      'Failed to resolve external executable path',
      { operation: 'externalExecutable.realpath' },
      { cause: err }
    );
  }

  if (BLOCKED_EXTERNAL_EXE_EXT.test(realPath)) {
    throw new AddonError(
      'EXTERNAL_EXECUTABLE_INVALID',
      'External executable resolves to a forbidden batch script (.bat/.cmd)',
      { operation: 'externalExecutable.realpath' }
    );
  }

  let stat;
  try {
    stat = await fs.stat(realPath);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new AddonError(
        'EXTERNAL_EXECUTABLE_MISSING',
        'Configured external executable does not exist on disk',
        { operation: 'externalExecutable.stat' },
        { cause: err }
      );
    }
    throw new AddonError(
      'EXTERNAL_EXECUTABLE_INVALID',
      'Failed to inspect external executable file',
      { operation: 'externalExecutable.stat' },
      { cause: err }
    );
  }

  if (!stat.isFile()) {
    throw new AddonError(
      'EXTERNAL_EXECUTABLE_INVALID',
      'External executable path must point to a regular file',
      { operation: 'externalExecutable.stat' }
    );
  }

  if (spec?.allowedFileNames && spec.allowedFileNames.length > 0) {
    const actualName = path.posix.basename(toPosixPath(realPath));
    const actualLower = actualName.toLowerCase();
    const allowed = spec.allowedFileNames.some((name) => name.toLowerCase() === actualLower);
    if (!allowed) {
      throw new AddonError(
        'EXTERNAL_EXECUTABLE_INVALID',
        `External executable filename "${actualName}" is not in allowedFileNames`,
        {
          operation: 'externalExecutable.allowedFileNames',
          allowedFileNames: [...spec.allowedFileNames],
        }
      );
    }
  }

  return realPath;
}
