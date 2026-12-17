import type { App, Protocol } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject } from '../../shared/object-guards';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';

export type VersionOverrideApp = Pick<App, 'isPackaged' | 'getVersion'>;
export type PrivilegedSchemesProtocol = Pick<Protocol, 'registerSchemesAsPrivileged'>;
export type BootDiagnosticsApp = Pick<App, 'isPackaged' | 'name' | 'getName' | 'getPath'>;
export type BootDiagnosticsPathName = Parameters<App['getPath']>[0];

export interface ApplyVersionOverrideOptions {
  readonly readFileSync?: (filePath: string, encoding: BufferEncoding) => string;
  readonly argv?: readonly string[];
  readonly electronVersion?: string;
}

export interface LogBootDiagnosticsOptions {
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function readPackageJsonVersion(
  readFileSyncImpl: (filePath: string, encoding: BufferEncoding) => string
): string | null {
  const candidates = [
    path.join(__dirname, '..', '..', 'package.json'),
    path.join(__dirname, '..', '..', '..', 'package.json'),
    path.join(process.cwd(), 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(readFileSyncImpl(candidate, 'utf8'));
      if (
        isPlainObject(parsed) &&
        parsed.name === 'yumeshelf' &&
        typeof parsed.version === 'string'
      ) {
        return parsed.version;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function applyVersionOverride(
  app: VersionOverrideApp,
  options: ApplyVersionOverrideOptions = {}
): void {
  const readFileSyncImpl = options.readFileSync ?? fs.readFileSync;
  const getArgv = (): readonly string[] => options.argv ?? process.argv;
  const electronVersion = options.electronVersion ?? process.versions.electron;

  let packageVersionLoaded = false;
  let cachedPackageVersion: string | null = null;

  const getCachedPackageVersion = (): string | null => {
    if (!packageVersionLoaded) {
      packageVersionLoaded = true;
      cachedPackageVersion = readPackageJsonVersion(readFileSyncImpl);
    }
    return cachedPackageVersion;
  };

  const rawOriginalGetVersion = app.getVersion.bind(app);
  const originalGetVersion = (): string => {
    const raw = rawOriginalGetVersion();
    if (!app.isPackaged && raw === electronVersion) {
      return getCachedPackageVersion() || raw;
    }
    return raw;
  };
  const readOverrideVersion = (): string | null => {
    const overrideArg = getArgv().find((arg) => /^-\d+\.\d+\.\d+/.test(arg));
    return overrideArg ? overrideArg.slice(1) : null;
  };

  try {
    Object.defineProperty(app, 'getVersion', {
      value: function getVersionWithOverride(): string {
        return readOverrideVersion() || originalGetVersion();
      },
      configurable: true,
      writable: true,
    });
  } catch {
    app.getVersion = function getVersionWithOverride(): string {
      return readOverrideVersion() || originalGetVersion();
    };
  }
}

export function registerPrivilegedSchemes(protocol: PrivilegedSchemesProtocol): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'game-icon',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: true,
      },
    },
  ]);
}

function safeGetPath(app: Pick<App, 'getPath'>, name: BootDiagnosticsPathName): string {
  try {
    return sanitizeUserPaths(app.getPath(name));
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message || err.name : err;
    return `ERROR:${sanitizeUserPaths(detail)}`;
  }
}

export function logBootDiagnostics(
  app: BootDiagnosticsApp,
  options: LogBootDiagnosticsOptions = {}
): void {
  const argv = (options.argv ?? process.argv).map((arg) => sanitizeUserPaths(arg));
  const env = options.env ?? process.env;
  console.log(
    `[MAIN][BOOT] summary=${JSON.stringify({
      pid: process.pid,
      argv,
      defaultApp: Boolean(process.defaultApp),
      isPackaged: app.isPackaged,
      appName: app.name,
      appGetName: typeof app.getName === 'function' ? app.getName() : null,
      appData: safeGetPath(app, 'appData'),
      userData: safeGetPath(app, 'userData'),
      sessionData: safeGetPath(app, 'sessionData'),
      temp: safeGetPath(app, 'temp'),
      localAppDataEnv: env.LOCALAPPDATA ? sanitizeUserPaths(env.LOCALAPPDATA) : null,
      appDataEnv: env.APPDATA ? sanitizeUserPaths(env.APPDATA) : null,
    })}`
  );
}
