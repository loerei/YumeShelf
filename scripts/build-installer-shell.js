const path = require('node:path');
const esbuild = require('esbuild');

function getInstallerShellBuildConfigs(repoRoot = path.resolve(__dirname, '..')) {
  return [
    {
      entryPoints: [path.join(repoRoot, 'src', 'installer-shell', 'main.ts')],
      outfile: path.join(repoRoot, 'dist', 'installer-shell', 'main.js'),
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external: ['electron'],
    },
    {
      entryPoints: [path.join(repoRoot, 'src', 'installer-shell', 'preload.ts')],
      outfile: path.join(repoRoot, 'dist', 'installer-shell', 'preload.js'),
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external: ['electron'],
    },
    {
      entryPoints: [path.join(repoRoot, 'src', 'installer-shell', 'renderer.ts')],
      outfile: path.join(repoRoot, 'dist', 'installer-shell', 'renderer.js'),
      bundle: true,
      format: 'iife',
      platform: 'browser',
    },
  ];
}

function buildInstallerShell({ repoRoot = path.resolve(__dirname, '..'), write = true } = {}) {
  const configs = getInstallerShellBuildConfigs(repoRoot);
  return configs.map((cfg) => esbuild.buildSync({ ...cfg, write }));
}

if (require.main === module) {
  buildInstallerShell();
}

module.exports = { getInstallerShellBuildConfigs, buildInstallerShell };
