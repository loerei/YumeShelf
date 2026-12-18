import { spawn } from 'node:child_process';
import { assertPlaytimeHelperExists } from './helper-paths.ts';
import type { SpawnPlaytimeHelperOptions } from './types.ts';

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function spawnPlaytimeHelper(
  { helperPath, dbFilePath, helperLogPath, logger, spawnImpl }: SpawnPlaytimeHelperOptions,
  mode: 'launch' | 'attach',
  journalPath: string
): number {
  const effectiveHelperPath = spawnImpl ? helperPath : assertPlaytimeHelperExists(helperPath);
  const args = [
    mode,
    '--journal',
    journalPath,
    '--db',
    dbFilePath,
    '--log',
    helperLogPath
  ];
  logger?.info?.(`spawning helper mode=${mode} journal=${journalPath}`);

  const spawnFn = spawnImpl ?? spawn;
  const child = spawnFn(effectiveHelperPath, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    // Keep windowsHide: false on Windows. Do NOT change this back to true:
    // libuv sets STARTF_USESHOWWINDOW + SW_HIDE on playtime-helper.exe, and
    // Rust Command::spawn() lets Windows inherit SW_HIDE into Game.exe so GUI
    // game windows launch invisible (IsWindowVisible === false). detached: true
    // with stdio: 'ignore' already prevents allocating a helper console window.
    windowsHide: false
  });
  child.on('error', (error) => {
    logger?.error?.(`Playtime helper process error (${journalPath}):`, {
      filePath: journalPath,
      error
    });
  });
  child.unref();
  return child.pid || 0;
}
