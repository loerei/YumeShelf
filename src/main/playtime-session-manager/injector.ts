import { spawn } from 'node:child_process';
import { assertPlaytimeHelperExists, resolvePlaytimeHelperPath } from '../playtime-helper-paths';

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

export interface SpawnHelperOptions {
    app: any;
    dbFilePath: string;
    helperLogPath: string;
    log?: ((msg: string) => void) | null;
}

export function spawnHelper({ app, dbFilePath, helperLogPath, log }: SpawnHelperOptions, mode: string, journalPath: string): number {
    const helperPath = assertPlaytimeHelperExists(resolvePlaytimeHelperPath({ app }));
    const args = [
        mode,
        '--journal',
        journalPath,
        '--db',
        dbFilePath,
        '--log',
        helperLogPath
    ];
    if (typeof log === 'function') {
        log(`spawning helper mode=${mode} journal=${journalPath}`);
    }
    const child = spawn(helperPath, args, {
        detached: true,
        stdio: 'ignore'
    });
    child.unref();
    return child.pid || 0;
}
