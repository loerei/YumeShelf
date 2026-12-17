const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function runInstallerShellCompile({
  spawnSyncFn = spawnSync,
  execPath = process.execPath,
  repoRootDir = repoRoot,
} = {}) {
  const buildScriptPath = path.join(repoRootDir, 'scripts', 'build-installer-shell.js');
  const result = spawnSyncFn(execPath, [buildScriptPath], {
    cwd: repoRootDir,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = result.signal ? `terminated by signal ${result.signal}` : `exit code ${result.status}`;
    throw new Error(`Installer shell compile failed (${detail})`);
  }
}

function runShellBuild({
  fast = false,
  noSign = false,
  spawnSyncFn = spawnSync,
  execPath = process.execPath,
  repoRootDir = repoRoot,
  env = process.env,
} = {}) {
  const builderCliPath = path.join(repoRootDir, 'node_modules', 'electron-builder', 'cli.js');
  const builderConfigPath = path.join(repoRootDir, 'build', 'installer-shell-builder.js');
  const args = [
    builderCliPath,
    'build',
    '--config',
    builderConfigPath,
    '--win',
    'portable',
  ];

  if (fast) {
    args.push(
      '--config.win.signAndEditExecutable=false',
      '--config.win.signtoolOptions.sign=./scripts/noop-windows-sign.js'
    );
  } else if (noSign) {
    args.push(
      '--config.win.signtoolOptions.sign=./scripts/noop-windows-sign.js'
    );
  }

  const result = spawnSyncFn(execPath, args, {
    cwd: repoRootDir,
    stdio: 'inherit',
    shell: false,
    env: (fast || noSign)
      ? { ...env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
      : { ...env },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = result.signal ? `terminated by signal ${result.signal}` : `exit code ${result.status}`;
    throw new Error(`Installer shell packaging failed (${detail})`);
  }
}

function ensureArtifactPresent({
  existsSyncFn = fs.existsSync,
  repoRootDir = repoRoot,
} = {}) {
  const shellArtifactPath = path.join(
    repoRootDir,
    'build',
    'installer-shell-dist',
    'YumeShelfInstallerShell.exe'
  );
  if (!existsSyncFn(shellArtifactPath)) {
    throw new Error(`Installer shell artifact was not produced: ${shellArtifactPath}`);
  }
  return shellArtifactPath;
}

function ensureInstallerShell({
  fast = false,
  noSign = false,
  spawnSyncFn = spawnSync,
  existsSyncFn = fs.existsSync,
  execPath = process.execPath,
  repoRootDir = repoRoot,
  env = process.env,
} = {}) {
  runInstallerShellCompile({ spawnSyncFn, execPath, repoRootDir });
  runShellBuild({ fast, noSign, spawnSyncFn, execPath, repoRootDir, env });
  return ensureArtifactPresent({ existsSyncFn, repoRootDir });
}

function main(argv = process.argv) {
  const fast = argv.includes('--fast');
  const noSign = argv.includes('--no-sign') || argv.includes('--noop-sign');
  const artifactPath = ensureInstallerShell({ fast, noSign });
  console.log(`[installer-shell] ready ${path.relative(repoRoot, artifactPath).replace(/\//g, '\\')}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? (error.stack || error.message) : String(error));
    process.exit(1);
  }
}

module.exports = {
  runInstallerShellCompile,
  runShellBuild,
  ensureArtifactPresent,
  ensureInstallerShell,
  main,
};
