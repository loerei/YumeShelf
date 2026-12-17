module.exports = {
  productName: 'YumeShelf Installer Shell',
  appId: 'com.loerei.yumeshelf.installer-shell',
  publish: null,
  directories: {
    output: 'build/installer-shell-dist'
  },
  files: [
    'dist/installer-shell/**/*',
    { from: 'src/installer-shell', to: 'dist/installer-shell', filter: ['index.html', 'styles.css'] },
    { from: 'src/styles', to: 'dist/styles', filter: ['theme.css', 'base.css', 'settings.css'] },
    { from: 'src/locales/builtins', to: 'dist/locales/builtins', filter: ['*.json'] },
    'language-packs/packs/*.json',
    'assets/yumeshelf_icon_highres_4096.png',
    'package.json'
  ],
  extraResources: [],
  extraMetadata: {
    main: 'dist/installer-shell/main.js'
  },
  win: {
    target: ['portable'],
    icon: 'assets/yumeshelf_icon_highres_4096.png',
    artifactName: 'YumeShelfInstallerShell.${ext}'
  }
};
