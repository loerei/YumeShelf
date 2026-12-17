import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallerShellAPI, InstallerShellBootstrap } from './handshake';

interface BuildInstallerShellModule {
  getInstallerShellBuildConfigs(repoRoot?: string): esbuild.BuildOptions[];
  buildInstallerShell(options?: { repoRoot?: string; write?: boolean }): esbuild.BuildResult[];
}

interface SpawnSyncResultStub {
  error?: Error;
  signal?: NodeJS.Signals | null;
  status: number | null;
}

interface SpawnSyncOptionsLike {
  cwd: string;
  env?: Record<string, string | undefined>;
  shell: boolean;
  stdio: string;
}

type SpawnSyncStub = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsLike
) => SpawnSyncResultStub;

interface EnsureInstallerShellModule {
  runInstallerShellCompile(options?: {
    execPath?: string;
    repoRootDir?: string;
    spawnSyncFn?: SpawnSyncStub;
  }): void;
  runShellBuild(options?: {
    env?: Record<string, string | undefined>;
    execPath?: string;
    fast?: boolean;
    noSign?: boolean;
    repoRootDir?: string;
    spawnSyncFn?: SpawnSyncStub;
  }): void;
  ensureArtifactPresent(options?: {
    existsSyncFn?: (filePath: string) => boolean;
    repoRootDir?: string;
  }): string;
  ensureInstallerShell(options?: {
    env?: Record<string, string | undefined>;
    execPath?: string;
    existsSyncFn?: (filePath: string) => boolean;
    fast?: boolean;
    noSign?: boolean;
    repoRootDir?: string;
    spawnSyncFn?: SpawnSyncStub;
  }): string;
}

interface BuilderFileSet {
  filter?: string[];
  from: string;
  to?: string;
}

interface InstallerShellBuilderConfig {
  extraMetadata: {
    main: string;
  };
  files: Array<string | BuilderFileSet>;
}

interface RootPackageJson {
  build: {
    files: string[];
  };
  scripts: Record<string, string>;
}

const requireFromTest = createRequire(import.meta.url);
const expectedRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { getInstallerShellBuildConfigs } = requireFromTest(
  '../../scripts/build-installer-shell.js'
) as BuildInstallerShellModule;
const { runInstallerShellCompile, runShellBuild, ensureInstallerShell } = requireFromTest(
  '../../scripts/ensure-installer-shell.js'
) as EnsureInstallerShellModule;
const builderConfig = requireFromTest(
  '../../build/installer-shell-builder.js'
) as InstallerShellBuilderConfig;

function readRootPackageJson(): RootPackageJson {
  const pkgPath = path.join(expectedRepoRoot, 'package.json');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as RootPackageJson;
}

function globMatches(pattern: string, target: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`).test(target);
}

function isCoveredByBuilderFiles(
  packagedPosixPath: string,
  files: ReadonlyArray<string | BuilderFileSet>
): boolean {
  for (const entry of files) {
    if (typeof entry === 'string') {
      if (globMatches(entry, packagedPosixPath)) {
        return true;
      }
      continue;
    }
    const destRoot = (entry.to ?? entry.from).replace(/\/+$/, '');
    if (!packagedPosixPath.startsWith(`${destRoot}/`)) {
      continue;
    }
    const rel = packagedPosixPath.slice(destRoot.length + 1);
    const filters = entry.filter ?? ['**/*'];
    if (filters.some((filterPattern) => globMatches(filterPattern, rel))) {
      return true;
    }
  }
  return false;
}

function createBootstrapFixture(): InstallerShellBootstrap {
  const enStrings: Record<string, string> = {
    title: 'YumeShelf',
    installer_shell_brand: 'Installer',
    installer_shell_path_title: 'Choose where YumeShelf lives',
    installer_shell_path_notice: 'Will not affect your game folder path.',
    installer_shell_delete_setup: 'Remove this setup file after YumeShelf launches',
    installer_shell_cancel: 'Cancel',
    installer_shell_install: 'Install',
    installer_shell_path_missing: 'Choose a folder to continue.',
  };
  const jaStrings: Record<string, string> = {
    ...enStrings,
    installer_shell_brand: 'インストーラー',
  };

  return {
    defaultInstallDir: 'C:\\Games\\YumeShelf',
    installerPath: 'C:\\Temp\\YumeShelf-Setup.exe',
    localeCode: 'ja',
    localeMaps: { en: enStrings, ja: jaStrings },
    localeOptions: [
      { code: 'en', englishName: 'English', nativeName: 'English' },
      { code: 'ja', englishName: 'Japanese', nativeName: '日本語' },
    ],
    strings: jaStrings,
    systemLocale: 'ja-JP',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('installer-shell packaging and main-app app.asar exclusion', () => {
  it('excludes dist/installer-shell from root package.json build.files and wires build:installer-shell:compile', () => {
    const pkg = readRootPackageJson();
    expect(pkg.build.files).toContain('!dist/installer-shell{,/**/*}');
    expect(pkg.scripts['build:installer-shell:compile']).toBe(
      'node scripts/build-installer-shell.js'
    );
  });

  it('uses directory-rooted FileSet entries in build/installer-shell-builder.js and covers all HTML and runtime assets', () => {
    const mainEntry = builderConfig.extraMetadata.main;
    expect(mainEntry).toBe('dist/installer-shell/main.js');
    const baseDir = path.posix.dirname(mainEntry);

    for (const entry of builderConfig.files) {
      if (typeof entry === 'object' && entry !== null) {
        const resolvedFrom = path.resolve(expectedRepoRoot, entry.from);
        expect(fs.existsSync(resolvedFrom)).toBe(true);
        expect(fs.statSync(resolvedFrom).isDirectory()).toBe(true);
      }
    }

    const indexHtmlPath = path.join(expectedRepoRoot, 'src', 'installer-shell', 'index.html');
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');

    const linkHrefs = [
      ...indexHtml.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi),
    ].map((match) => match[1]);
    const scriptSrcs = [
      ...indexHtml.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi),
    ].map((match) => match[1]);

    expect(linkHrefs.length).toBeGreaterThanOrEqual(4);
    expect(scriptSrcs).toEqual(['./renderer.js']);

    for (const relRef of [...linkHrefs, ...scriptSrcs]) {
      const packagedPath = path.posix.normalize(path.posix.join(baseDir, relRef));
      expect(isCoveredByBuilderFiles(packagedPath, builderConfig.files)).toBe(true);
    }

    // Verify all CSS source files exist on disk under src/
    for (const href of linkHrefs) {
      const srcAsset = path.resolve(path.dirname(indexHtmlPath), href);
      expect(fs.existsSync(srcAsset)).toBe(true);
    }

    // Verify main.ts runtime paths are covered by packaged files mappings
    const runtimeTargets = [
      path.posix.normalize(path.posix.join(baseDir, 'preload.js')),
      path.posix.normalize(path.posix.join(baseDir, 'index.html')),
      path.posix.normalize(path.posix.join(baseDir, '../locales/builtins/en.json')),
      path.posix.normalize(path.posix.join(baseDir, '../../language-packs/packs/en.json')),
      path.posix.normalize(path.posix.join(baseDir, '../../assets/yumeshelf_icon_highres_4096.png')),
    ];
    for (const target of runtimeTargets) {
      expect(isCoveredByBuilderFiles(target, builderConfig.files)).toBe(true);
    }

    expect(fs.existsSync(path.join(expectedRepoRoot, 'src', 'installer-shell', 'index.html'))).toBe(
      true
    );
    expect(fs.existsSync(path.join(expectedRepoRoot, 'src', 'installer-shell', 'styles.css'))).toBe(
      true
    );
    expect(fs.existsSync(path.join(expectedRepoRoot, 'src', 'locales', 'builtins', 'en.json'))).toBe(
      true
    );
    expect(
      fs.existsSync(path.join(expectedRepoRoot, 'assets', 'yumeshelf_icon_highres_4096.png'))
    ).toBe(true);
  });
});

describe('scripts/build-installer-shell.js canonical esbuild configs & IIFE execution', () => {
  it('builds main, preload, and renderer in-memory with expected formats and executes renderer IIFE in happy-dom', async () => {
    const configs = getInstallerShellBuildConfigs(expectedRepoRoot);
    expect(configs).toHaveLength(3);

    const byBasename = new Map<string, esbuild.BuildOptions>();
    for (const cfg of configs) {
      expect(typeof cfg.outfile).toBe('string');
      byBasename.set(path.basename(cfg.outfile as string), cfg);
    }

    const mainCfg = byBasename.get('main.js');
    const preloadCfg = byBasename.get('preload.js');
    const rendererCfg = byBasename.get('renderer.js');

    expect(mainCfg).toBeDefined();
    expect(preloadCfg).toBeDefined();
    expect(rendererCfg).toBeDefined();

    expect(mainCfg).toMatchObject({
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external: ['electron'],
    });
    expect(preloadCfg).toMatchObject({
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external: ['electron'],
    });
    expect(rendererCfg).toMatchObject({
      bundle: true,
      format: 'iife',
      platform: 'browser',
    });

    const mainResult = await esbuild.build({ ...mainCfg!, write: false });
    const [mainOutputFile] = mainResult.outputFiles ?? [];
    expect(mainOutputFile).toBeDefined();
    expect(mainOutputFile!.text).not.toMatch(/require\(\s*['"]\.\.?\//);

    const preloadResult = await esbuild.build({ ...preloadCfg!, write: false });
    const [preloadOutputFile] = preloadResult.outputFiles ?? [];
    expect(preloadOutputFile).toBeDefined();
    expect(preloadOutputFile!.text).not.toMatch(/require\(\s*['"](?:\.\.?\/|node:)/);

    const rendererResult = await esbuild.build({ ...rendererCfg!, write: false });
    const [rendererOutputFile] = rendererResult.outputFiles ?? [];
    expect(rendererOutputFile).toBeDefined();
    const rendererBundleText = rendererOutputFile!.text;
    expect(rendererBundleText).not.toMatch(/Object\.defineProperty\(\s*exports/);
    expect(rendererBundleText).not.toMatch(/\bmodule\.exports\b/);

    const indexHtmlSource = fs.readFileSync(
      path.join(expectedRepoRoot, 'src', 'installer-shell', 'index.html'),
      'utf8'
    );

    const mockApi: InstallerShellAPI = {
      getBootstrap: vi.fn(async () => createBootstrapFixture()),
      pickInstallDir: vi.fn(async () => ({ canceled: true, path: '' })),
      submit: vi.fn(async () => ({ ok: true })),
      cancel: vi.fn(async () => ({ ok: true })),
    };

    // 1. Happy-path IIFE auto-bootstrap smoke
    const win = new Window({ url: 'file:///installer-shell/index.html' });
    try {
      win.document.documentElement.innerHTML = indexHtmlSource;
      await win.happyDOM.waitUntilComplete();
      (win as unknown as { installerShellAPI?: InstallerShellAPI }).installerShellAPI = mockApi;
      win.eval(rendererBundleText);
      await vi.waitFor(() => {
        expect(mockApi.getBootstrap).toHaveBeenCalledTimes(1);
        expect(win.document.documentElement.lang).toBe('ja');
        expect(win.document.getElementById('path-display')?.textContent).toBe(
          'C:\\Games\\YumeShelf'
        );
      });
    } finally {
      await win.happyDOM.close();
    }

    // 2. Rejected getBootstrap() IIFE .catch(...) isolation smoke
    const errWin = new Window({ url: 'file:///installer-shell/index.html' });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      errWin.document.documentElement.innerHTML = indexHtmlSource;
      await errWin.happyDOM.waitUntilComplete();
      const winConsoleErrorSpy = vi.spyOn(errWin.console, 'error').mockImplementation(() => {});
      (errWin as unknown as { installerShellAPI?: InstallerShellAPI }).installerShellAPI = {
        ...mockApi,
        getBootstrap: vi.fn(async () => {
          throw new errWin.Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini');
        }),
      };
      errWin.eval(rendererBundleText);
      await vi.waitFor(() => expect(winConsoleErrorSpy).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
      const [prefix, payload] = winConsoleErrorSpy.mock.calls[0];
      expect(prefix).toBe('[INSTALLER-SHELL][RENDERER] bootstrap failed:');
      const serialized = JSON.stringify(payload);
      expect(serialized).toContain('<USER_DIR>');
      expect(serialized).not.toContain('alice');
      const errorEl = errWin.document.getElementById('installer-error') as unknown as HTMLElement | null;
      expect(errorEl?.hidden).toBe(false);
      expect(errorEl?.textContent).not.toContain('alice');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await errWin.happyDOM.close();
    }

    // 3. Missing window.installerShellAPI preload-failure smoke
    const missingApiWin = new Window({ url: 'file:///installer-shell/index.html' });
    try {
      missingApiWin.document.documentElement.innerHTML = indexHtmlSource;
      await missingApiWin.happyDOM.waitUntilComplete();
      const winConsoleErrorSpy = vi
        .spyOn(missingApiWin.console, 'error')
        .mockImplementation(() => {});
      missingApiWin.eval(rendererBundleText);
      expect(winConsoleErrorSpy).toHaveBeenCalledTimes(1);
      const [prefix, payload] = winConsoleErrorSpy.mock.calls[0];
      expect(prefix).toBe('[INSTALLER-SHELL][RENDERER] bootstrap failed:');
      expect(payload).toMatchObject({
        errorChain: [
          expect.objectContaining({
            name: 'Error',
            message: 'Installer preload API is unavailable',
          }),
        ],
      });
      const errorEl = missingApiWin.document.getElementById('installer-error');
      expect(errorEl).not.toBeNull();
      expect(errorEl?.hasAttribute('hidden')).toBe(false);
      expect(errorEl?.textContent).toBe(
        'Failed to initialize installer. Close this window and run setup again.'
      );
      for (const controlId of ['path-display', 'path-install', 'path-cancel']) {
        const control = missingApiWin.document.getElementById(controlId);
        expect(control?.getAttribute('aria-disabled')).toBe('true');
        expect(control?.hasAttribute('disabled')).toBe(false);
      }
    } finally {
      await missingApiWin.happyDOM.close();
    }
  });
});

describe('scripts/ensure-installer-shell.js shell-free orchestration and fail-fast matrix', () => {
  it('runs compile before electron-builder with shell: false and returns the artifact path', () => {
    const spawnSyncFn = vi.fn<SpawnSyncStub>(() => ({ status: 0 }));
    const existsSyncFn = vi.fn(() => true);

    const artifact = ensureInstallerShell({
      fast: true,
      spawnSyncFn,
      existsSyncFn,
    });

    expect(spawnSyncFn).toHaveBeenCalledTimes(2);
    expect(spawnSyncFn).toHaveBeenNthCalledWith(
      1,
      process.execPath,
      [path.join(expectedRepoRoot, 'scripts', 'build-installer-shell.js')],
      expect.objectContaining({
        cwd: expectedRepoRoot,
        shell: false,
      })
    );
    expect(spawnSyncFn).toHaveBeenNthCalledWith(
      2,
      process.execPath,
      expect.arrayContaining([
        path.join(expectedRepoRoot, 'node_modules', 'electron-builder', 'cli.js'),
        'build',
        '--config',
        path.join(expectedRepoRoot, 'build', 'installer-shell-builder.js'),
        '--win',
        'portable',
      ]),
      expect.objectContaining({
        cwd: expectedRepoRoot,
        shell: false,
      })
    );
    expect(artifact).toBe(
      path.join(expectedRepoRoot, 'build', 'installer-shell-dist', 'YumeShelfInstallerShell.exe')
    );
  });

  it('applies runShellBuild env (CSC_IDENTITY_AUTO_DISCOVERY) and signing-flag matrix accurately', () => {
    // 1. fast: false, noSign: false -> omits CSC_IDENTITY_AUTO_DISCOVERY and signing bypass flags
    const spawnDefault = vi.fn<SpawnSyncStub>(() => ({ status: 0 }));
    ensureInstallerShell({
      fast: false,
      noSign: false,
      env: {},
      spawnSyncFn: spawnDefault,
      existsSyncFn: () => true,
    });
    const [, defaultArgs, defaultOpts] = spawnDefault.mock.calls[1];
    expect('CSC_IDENTITY_AUTO_DISCOVERY' in (defaultOpts.env ?? {})).toBe(false);
    expect(defaultArgs).not.toContain('--config.win.signAndEditExecutable=false');
    expect(defaultArgs).not.toContain(
      '--config.win.signtoolOptions.sign=./scripts/noop-windows-sign.js'
    );

    // 2. fast: false, noSign: true -> sets CSC_IDENTITY_AUTO_DISCOVERY='false' and noop sign only
    const spawnNoSign = vi.fn<SpawnSyncStub>(() => ({ status: 0 }));
    ensureInstallerShell({
      fast: false,
      noSign: true,
      env: {},
      spawnSyncFn: spawnNoSign,
      existsSyncFn: () => true,
    });
    const [, noSignArgs, noSignOpts] = spawnNoSign.mock.calls[1];
    expect(noSignOpts.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false');
    expect(noSignArgs).toContain(
      '--config.win.signtoolOptions.sign=./scripts/noop-windows-sign.js'
    );
    expect(noSignArgs).not.toContain('--config.win.signAndEditExecutable=false');

    // 3. fast: true, noSign: false -> sets CSC_IDENTITY_AUTO_DISCOVERY='false' and both flags
    const spawnFast = vi.fn<SpawnSyncStub>(() => ({ status: 0 }));
    ensureInstallerShell({
      fast: true,
      noSign: false,
      env: {},
      spawnSyncFn: spawnFast,
      existsSyncFn: () => true,
    });
    const [, fastArgs, fastOpts] = spawnFast.mock.calls[1];
    expect(fastOpts.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false');
    expect(fastArgs).toContain('--config.win.signAndEditExecutable=false');
    expect(fastArgs).toContain('--config.win.signtoolOptions.sign=./scripts/noop-windows-sign.js');
  });

  it('fails fast on Call 1 (runInstallerShellCompile) non-zero status, signal, and spawn error', () => {
    const spawnExit1 = vi.fn<SpawnSyncStub>(() => ({ status: 1 }));
    expect(() =>
      ensureInstallerShell({ spawnSyncFn: spawnExit1, existsSyncFn: () => true })
    ).toThrow(/exit code 1/);
    expect(spawnExit1).toHaveBeenCalledTimes(1);

    const spawnSigterm = vi.fn<SpawnSyncStub>(() => ({ status: null, signal: 'SIGTERM' }));
    expect(() =>
      ensureInstallerShell({ spawnSyncFn: spawnSigterm, existsSyncFn: () => true })
    ).toThrow(/terminated by signal SIGTERM/);
    expect(spawnSigterm).toHaveBeenCalledTimes(1);

    const spawnEnoent = vi.fn<SpawnSyncStub>(() => ({
      error: new Error('ENOENT'),
      status: null,
    }));
    expect(() =>
      ensureInstallerShell({ spawnSyncFn: spawnEnoent, existsSyncFn: () => true })
    ).toThrow('ENOENT');
    expect(spawnEnoent).toHaveBeenCalledTimes(1);

    // Direct runInstallerShellCompile check
    expect(() =>
      runInstallerShellCompile({
        spawnSyncFn: () => ({ status: 2 }),
        repoRootDir: expectedRepoRoot,
      })
    ).toThrow(/exit code 2/);
  });

  it('fails fast on Call 2 (runShellBuild) non-zero status, signal, and spawn error without checking artifact', () => {
    const existsExit1 = vi.fn(() => true);
    const spawnExit1 = vi
      .fn<SpawnSyncStub>()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 1 });
    expect(() =>
      ensureInstallerShell({ spawnSyncFn: spawnExit1, existsSyncFn: existsExit1 })
    ).toThrow(/Installer shell packaging failed \(exit code 1\)/);
    expect(spawnExit1).toHaveBeenCalledTimes(2);
    expect(existsExit1).not.toHaveBeenCalled();

    const existsSigterm = vi.fn(() => true);
    const spawnSigterm = vi
      .fn<SpawnSyncStub>()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: null, signal: 'SIGTERM' });
    expect(() =>
      ensureInstallerShell({ spawnSyncFn: spawnSigterm, existsSyncFn: existsSigterm })
    ).toThrow(/Installer shell packaging failed \(terminated by signal SIGTERM\)/);
    expect(spawnSigterm).toHaveBeenCalledTimes(2);
    expect(existsSigterm).not.toHaveBeenCalled();

    const existsEacces = vi.fn(() => true);
    const spawnEacces = vi
      .fn<SpawnSyncStub>()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ error: new Error('EACCES'), status: null });
    expect(() =>
      ensureInstallerShell({ spawnSyncFn: spawnEacces, existsSyncFn: existsEacces })
    ).toThrow('EACCES');
    expect(spawnEacces).toHaveBeenCalledTimes(2);
    expect(existsEacces).not.toHaveBeenCalled();

    // Direct runShellBuild check
    expect(() =>
      runShellBuild({
        spawnSyncFn: () => ({ status: 1 }),
        repoRootDir: expectedRepoRoot,
      })
    ).toThrow(/Installer shell packaging failed \(exit code 1\)/);
  });

  it('throws when the installer shell artifact is missing after compile and build succeed', () => {
    const spawnSyncFn = vi.fn<SpawnSyncStub>(() => ({ status: 0 }));
    expect(() =>
      ensureInstallerShell({
        spawnSyncFn,
        existsSyncFn: () => false,
      })
    ).toThrow(/Installer shell artifact was not produced/);
  });
});
