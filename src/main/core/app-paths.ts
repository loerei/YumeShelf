import * as path from 'node:path';

export interface AppPathsInstance {
  isDev: boolean;
  userDataDir: string;
  defaultGamesDir: string;
  dbFile: string;
  categoryStateFile: string;
  installerFirstLaunchMarkerFile: string;
  installerFirstLaunchFallbackMarkerFiles: string[];
  installerFirstLaunchLogFile: string;
  userLocalesDir: string;
  languagePackCacheDir: string;
  languagePackManifestCacheFile: string;
  addonsDir: string;
  addonDataDir: string;
  addonCredentialsFile: string;
  translationSecretsFile: string;
  translationsDir: string;
  playtimeSessionsDir: string;
  playtimeHelperLogFile: string;
  builtInLocalesDir: string;
  localLanguagePackRoot: string | null;
  localLanguagePackManifestFile: string | null;
  localLanguagePacksDir: string | null;
  mainWindowIconPath: string;
  preloadPath: string;
  indexHtmlPath: string;
  saveEditorHtmlPath: string;
}

export interface ElectronAppInterface {
  isPackaged: boolean;
  getPath(name: string): string;
  getName(): string;
}

export interface CreateAppPathsOptions {
  readonly targetPlatform?: NodeJS.Platform;
}

export function createAppPaths(
  app: ElectronAppInterface,
  sourceRootDir: string,
  options?: CreateAppPathsOptions
): AppPathsInstance {
  const targetPlatform = options?.targetPlatform ?? process.platform;
  const pathApi = targetPlatform === 'win32' ? path.win32 : path.posix;
  const isDev = !app.isPackaged;
  const userDataDir = app.getPath('userData');
  const appDataDir = app.getPath('appData');
  const appName = app.getName();
  const homeDir = app.getPath('home');
  const packagedDefaultGamesDir =
    targetPlatform === 'win32'
      ? pathApi.join(pathApi.dirname(app.getPath('exe')), 'YumeShelf')
      : pathApi.join(homeDir, 'YumeShelf');

  return {
    isDev,
    userDataDir,
    defaultGamesDir: isDev
      ? pathApi.join(sourceRootDir, '..', 'YumeShelf')
      : packagedDefaultGamesDir,
    dbFile: pathApi.join(userDataDir, 'library_db.json'),
    categoryStateFile: pathApi.join(userDataDir, 'category_state.json'),
    installerFirstLaunchMarkerFile: pathApi.join(userDataDir, 'install-handoff.ini'),
    installerFirstLaunchFallbackMarkerFiles: isDev
      ? [pathApi.join(appDataDir, appName, 'install-handoff.ini')]
      : [
          pathApi.join(appDataDir, appName, 'install-handoff.ini'),
          pathApi.join(appDataDir, 'YumeShelf', 'install-handoff.ini'),
          pathApi.join(appDataDir, 'yumeshelf', 'install-handoff.ini'),
        ],
    installerFirstLaunchLogFile: pathApi.join(userDataDir, 'install-handoff.log'),
    userLocalesDir: pathApi.join(userDataDir, 'locales'),
    languagePackCacheDir: pathApi.join(userDataDir, 'language-pack-cache'),
    languagePackManifestCacheFile: pathApi.join(userDataDir, 'language-pack-cache', 'manifest.json'),
    addonsDir: pathApi.join(userDataDir, 'addons'),
    addonDataDir: pathApi.join(userDataDir, 'addon-data'),
    addonCredentialsFile: pathApi.join(userDataDir, 'credentials.enc'),
    translationSecretsFile: pathApi.join(userDataDir, 'save_editor_translation_secrets.enc'),
    translationsDir: userDataDir,
    playtimeSessionsDir: pathApi.join(userDataDir, 'playtime-sessions'),
    playtimeHelperLogFile: pathApi.join(userDataDir, 'playtime-helper.log'),
    builtInLocalesDir: isDev
      ? pathApi.join(sourceRootDir, '..', 'src', 'locales', 'builtins')
      : pathApi.join(sourceRootDir, 'locales', 'builtins'),
    localLanguagePackRoot: isDev ? pathApi.join(sourceRootDir, '..', 'language-packs') : null,
    localLanguagePackManifestFile: isDev
      ? pathApi.join(sourceRootDir, '..', 'language-packs', 'manifest.json')
      : null,
    localLanguagePacksDir: isDev
      ? pathApi.join(sourceRootDir, '..', 'language-packs', 'packs')
      : null,
    mainWindowIconPath: pathApi.join(
      sourceRootDir,
      '..',
      'assets',
      'yumeshelf_icon_highres_4096.png'
    ),
    preloadPath: pathApi.join(sourceRootDir, 'preload.js'),
    indexHtmlPath: isDev
      ? pathApi.join(sourceRootDir, '..', 'src', 'index.html')
      : pathApi.join(sourceRootDir, 'renderer', 'index.html'),
    saveEditorHtmlPath: isDev
      ? pathApi.join(sourceRootDir, '..', 'src', 'save-editor.html')
      : pathApi.join(sourceRootDir, 'renderer', 'save-editor.html'),
  };
}
