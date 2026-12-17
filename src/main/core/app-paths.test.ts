/// <reference types="node" />
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLanguagePackServices } from '../language-packs/service';
import { createAppPaths, type ElectronAppInterface } from './app-paths';
import { sha256Hex } from './http-download';

function createMockApp(config: {
  isPackaged: boolean;
  name: string;
  userData: string;
  appData: string;
  home: string;
  exe: string;
}): ElectronAppInterface {
  return {
    isPackaged: config.isPackaged,
    getName: () => config.name,
    getPath: (name: string) => {
      switch (name) {
        case 'userData':
          return config.userData;
        case 'appData':
          return config.appData;
        case 'home':
          return config.home;
        case 'exe':
          return config.exe;
        default:
          throw new Error(`Unexpected app.getPath(${name})`);
      }
    },
  };
}

describe('createAppPaths', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-app-paths-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('derives pure win32 packaged paths with exe-adjacent defaultGamesDir and exact production filenames', () => {
    const app = createMockApp({
      isPackaged: true,
      name: 'yumeshelf',
      userData: 'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf',
      appData: 'C:\\Users\\alice\\AppData\\Roaming',
      home: 'C:\\Users\\alice',
      exe: 'C:\\Program Files\\YumeShelf\\YumeShelf.exe',
    });

    const paths = createAppPaths(app, 'C:\\Program Files\\YumeShelf\\resources\\app.asar\\dist', {
      targetPlatform: 'win32',
    });

    expect(paths.isDev).toBe(false);
    expect(paths.userDataDir).toBe('C:\\Users\\alice\\AppData\\Roaming\\yumeshelf');
    expect(paths.defaultGamesDir).toBe('C:\\Program Files\\YumeShelf\\YumeShelf');
    expect(paths.dbFile).toBe('C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\library_db.json');
    expect(paths.categoryStateFile).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\category_state.json'
    );
    expect(paths.userLocalesDir).toBe('C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\locales');
    expect(paths.languagePackCacheDir).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\language-pack-cache'
    );
    expect(paths.languagePackManifestCacheFile).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\language-pack-cache\\manifest.json'
    );
    expect(paths.addonsDir).toBe('C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\addons');
    expect(paths.addonDataDir).toBe('C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\addon-data');
    expect(paths.addonCredentialsFile).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\credentials.enc'
    );
    expect(paths.translationSecretsFile).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\save_editor_translation_secrets.enc'
    );
    expect(paths.translationsDir).toBe(paths.userDataDir);
    expect(paths.playtimeSessionsDir).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\playtime-sessions'
    );
    expect(paths.playtimeHelperLogFile).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\playtime-helper.log'
    );
    expect(paths.installerFirstLaunchFallbackMarkerFiles).toEqual([
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\install-handoff.ini',
      'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf\\install-handoff.ini',
      'C:\\Users\\alice\\AppData\\Roaming\\yumeshelf\\install-handoff.ini',
    ]);
    expect(paths.localLanguagePackRoot).toBeNull();
    expect(paths.localLanguagePackManifestFile).toBeNull();
    expect(paths.localLanguagePacksDir).toBeNull();

    // Cross-OS separator purity: zero forward slashes in win32 paths
    const allStringPaths = [
      paths.userDataDir,
      paths.defaultGamesDir,
      paths.dbFile,
      paths.categoryStateFile,
      paths.installerFirstLaunchMarkerFile,
      ...paths.installerFirstLaunchFallbackMarkerFiles,
      paths.installerFirstLaunchLogFile,
      paths.userLocalesDir,
      paths.languagePackCacheDir,
      paths.languagePackManifestCacheFile,
      paths.addonsDir,
      paths.addonDataDir,
      paths.addonCredentialsFile,
      paths.translationSecretsFile,
      paths.translationsDir,
      paths.playtimeSessionsDir,
      paths.playtimeHelperLogFile,
      paths.builtInLocalesDir,
      paths.mainWindowIconPath,
      paths.preloadPath,
      paths.indexHtmlPath,
      paths.saveEditorHtmlPath,
    ];
    for (const p of allStringPaths) {
      expect(p).not.toContain('/');
    }
  });

  it.each([
    {
      targetPlatform: 'linux' as const,
      userData: '/home/alice/.config/yumeshelf',
      appData: '/home/alice/.config',
      home: '/home/alice',
      exe: '/opt/YumeShelf/yumeshelf',
      sourceRootDir: '/opt/YumeShelf/resources/app.asar/dist',
    },
    {
      targetPlatform: 'darwin' as const,
      userData: '/Users/alice/Library/Application Support/yumeshelf',
      appData: '/Users/alice/Library/Application Support',
      home: '/Users/alice',
      exe: '/Applications/YumeShelf.app/Contents/MacOS/YumeShelf',
      sourceRootDir: '/Applications/YumeShelf.app/Contents/Resources/app.asar/dist',
    },
  ])(
    'derives pure POSIX packaged paths with home-rooted defaultGamesDir on $targetPlatform',
    ({ targetPlatform, userData, appData, home, exe, sourceRootDir }) => {
      const app = createMockApp({
        isPackaged: true,
        name: 'yumeshelf',
        userData,
        appData,
        home,
        exe,
      });

      const paths = createAppPaths(app, sourceRootDir, { targetPlatform });

      expect(paths.isDev).toBe(false);
      expect(paths.defaultGamesDir).toBe(`${home}/YumeShelf`);
      expect(paths.dbFile).toBe(`${userData}/library_db.json`);
      expect(paths.categoryStateFile).toBe(`${userData}/category_state.json`);
      expect(paths.addonCredentialsFile).toBe(`${userData}/credentials.enc`);
      expect(paths.translationSecretsFile).toBe(
        `${userData}/save_editor_translation_secrets.enc`
      );
      expect(paths.translationsDir).toBe(userData);
      expect(paths.playtimeSessionsDir).toBe(`${userData}/playtime-sessions`);
      expect(paths.playtimeHelperLogFile).toBe(`${userData}/playtime-helper.log`);
      expect(paths.installerFirstLaunchFallbackMarkerFiles).toEqual([
        `${appData}/yumeshelf/install-handoff.ini`,
        `${appData}/YumeShelf/install-handoff.ini`,
        `${appData}/yumeshelf/install-handoff.ini`,
      ]);
      expect(paths.localLanguagePackRoot).toBeNull();
      expect(paths.localLanguagePackManifestFile).toBeNull();
      expect(paths.localLanguagePacksDir).toBeNull();

      // Cross-OS separator purity: zero backslashes in POSIX paths
      const allStringPaths = [
        paths.userDataDir,
        paths.defaultGamesDir,
        paths.dbFile,
        paths.categoryStateFile,
        paths.installerFirstLaunchMarkerFile,
        ...paths.installerFirstLaunchFallbackMarkerFiles,
        paths.installerFirstLaunchLogFile,
        paths.userLocalesDir,
        paths.languagePackCacheDir,
        paths.languagePackManifestCacheFile,
        paths.addonsDir,
        paths.addonDataDir,
        paths.addonCredentialsFile,
        paths.translationSecretsFile,
        paths.translationsDir,
        paths.playtimeSessionsDir,
        paths.playtimeHelperLogFile,
        paths.builtInLocalesDir,
        paths.mainWindowIconPath,
        paths.preloadPath,
        paths.indexHtmlPath,
        paths.saveEditorHtmlPath,
      ];
      for (const p of allStringPaths) {
        expect(p).not.toContain('\\');
      }
    }
  );

  it('isolates YumeShelfDev storage and installer fallback markers from production in unpackaged dev mode', () => {
    const app = createMockApp({
      isPackaged: false,
      name: 'YumeShelfDev',
      userData: '/home/alice/.config/YumeShelfDev',
      appData: '/home/alice/.config',
      home: '/home/alice',
      exe: '/repo/node_modules/electron/dist/electron',
    });

    const paths = createAppPaths(app, '/repo/dist', { targetPlatform: 'linux' });

    expect(paths.isDev).toBe(true);
    expect(paths.dbFile).toBe('/home/alice/.config/YumeShelfDev/library_db.json');
    expect(paths.categoryStateFile).toBe('/home/alice/.config/YumeShelfDev/category_state.json');
    expect(paths.userLocalesDir).toBe('/home/alice/.config/YumeShelfDev/locales');
    expect(paths.languagePackCacheDir).toBe('/home/alice/.config/YumeShelfDev/language-pack-cache');
    expect(paths.installerFirstLaunchFallbackMarkerFiles).toEqual([
      '/home/alice/.config/YumeShelfDev/install-handoff.ini',
    ]);
    expect(paths.installerFirstLaunchFallbackMarkerFiles).not.toContain(
      '/home/alice/.config/YumeShelf/install-handoff.ini'
    );
    expect(paths.installerFirstLaunchFallbackMarkerFiles).not.toContain(
      '/home/alice/.config/yumeshelf/install-handoff.ini'
    );
    expect(paths.localLanguagePackRoot).toBe('/repo/language-packs');
    expect(paths.localLanguagePackManifestFile).toBe('/repo/language-packs/manifest.json');
    expect(paths.localLanguagePacksDir).toBe('/repo/language-packs/packs');
  });

  it('createLanguagePackServices handles null localLanguagePack* paths cleanly in both packaged and dev-with-null modes', async () => {
    const tmpDir = await makeTempDir();
    const userDataDir = path.join(tmpDir, 'userData');
    const appDataDir = path.join(tmpDir, 'appData');
    const sourceRootDir = path.join(tmpDir, 'dist');
    await fsPromises.mkdir(userDataDir, { recursive: true });
    await fsPromises.mkdir(path.join(sourceRootDir, 'locales', 'builtins'), { recursive: true });

    const packagedApp = createMockApp({
      isPackaged: true,
      name: 'yumeshelf',
      userData: userDataDir,
      appData: appDataDir,
      home: tmpDir,
      exe: path.join(tmpDir, 'YumeShelf.exe'),
    });

    const jaPackObj = {
      code: 'ja',
      bcp47: 'ja-JP',
      englishName: 'Japanese',
      nativeName: '日本語',
      packVersion: '1.0.0',
      minAppVersion: '3.0.0',
      reviewedForAppVersion: '3.2.1',
      aliases: ['jp'],
      keywords: ['japanese'],
      strings: {
        title: 'YumeShelf',
        settings: '設定',
        lang: '言語',
        welcome: 'ようこそ',
        welcome_desc: '説明',
        placeholders: ['検索...'],
      },
    };
    const jaPackBuf = Buffer.from(JSON.stringify(jaPackObj), 'utf8');
    const jaPackUrl = 'https://example.invalid/language-packs/ja.json';
    const manifestObj = {
      schemaVersion: 1,
      generatedAt: '2026-01-01T00:00:00Z',
      packs: [
        {
          code: 'ja',
          bcp47: 'ja-JP',
          englishName: 'Japanese',
          nativeName: '日本語',
          packVersion: '1.0.0',
          minAppVersion: '3.0.0',
          reviewedForAppVersion: '3.2.1',
          aliases: ['jp'],
          keywords: ['japanese'],
          downloadUrl: jaPackUrl,
          sha256: sha256Hex(jaPackBuf),
        },
      ],
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj), 'utf8');

    const packagedPaths = createAppPaths(packagedApp, sourceRootDir);
    expect(packagedPaths.localLanguagePackManifestFile).toBeNull();
    expect(packagedPaths.localLanguagePacksDir).toBeNull();

    const modes = [
      { label: 'packaged (isDev: false, null local paths)', paths: packagedPaths },
      {
        label: 'dev with null localLanguagePack* guards',
        paths: {
          ...packagedPaths,
          isDev: true,
          localLanguagePackManifestFile: null,
          localLanguagePacksDir: null,
        },
      },
    ];

    for (const mode of modes) {
      const downloadBufferStub = vi.fn(async (urlString: string) => {
        if (urlString === jaPackUrl) {
          return Buffer.from(jaPackBuf);
        }
        return Buffer.from(manifestBuf);
      });

      const service = createLanguagePackServices({
        app: { getVersion: () => '3.2.1' },
        paths: mode.paths,
        downloadBuffer: downloadBufferStub,
      });

      const manifestRes = await service.fetchLanguageManifest();
      expect(manifestRes.ok, mode.label).toBe(true);
      expect(manifestRes.source, mode.label).toBe('remote');

      const installRes = await service.installLanguagePack('ja');
      expect(installRes.ok, mode.label).toBe(true);
      expect(installRes.installedCode, mode.label).toBe('ja');

      // fetchLanguageManifest (1) + installLanguagePack -> fetchLanguageManifest (1) + ja.json (1)
      expect(downloadBufferStub).toHaveBeenCalledTimes(3);
      expect(downloadBufferStub.mock.calls[2][0]).toBe(jaPackUrl);
    }
  });
});
