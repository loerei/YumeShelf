import * as path from 'node:path';
import { isPlainObject } from '../shared/object-guards';

export const HANDSHAKE_FLAG = '--installer-handshake';

export interface InstallerShellLocaleOption {
    readonly code: string;
    readonly englishName: string;
    readonly nativeName: string;
}

export interface InstallerShellBootstrap {
    readonly defaultInstallDir: string;
    readonly installerPath: string;
    readonly localeCode: string;
    readonly localeMaps: Record<string, Record<string, string>>;
    readonly localeOptions: InstallerShellLocaleOption[];
    readonly strings: Record<string, string>;
    readonly systemLocale: string;
}

export interface InstallerShellSubmitPayload {
    readonly deleteSetupFile: boolean;
    readonly installDir: string;
    readonly locale: string;
}

export interface PickInstallDirResult {
    readonly canceled: boolean;
    readonly path: string;
}

export interface InstallerShellActionResult {
    readonly ok: boolean;
}

export interface InstallerShellAPI {
    cancel(): Promise<InstallerShellActionResult>;
    getBootstrap(): Promise<InstallerShellBootstrap>;
    pickInstallDir(currentPath?: string): Promise<PickInstallDirResult>;
    submit(payload: InstallerShellSubmitPayload): Promise<InstallerShellActionResult>;
}

export interface InstallerShellSenderEventLike {
    readonly senderFrame: unknown;
}

export interface InstallerShellWindowLike {
    isDestroyed(): boolean;
    readonly webContents: {
        isDestroyed(): boolean;
        readonly mainFrame: unknown;
    };
}

export interface InstallerShellWebContentsLike {
    on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): unknown;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
}

export function getArgValue(argv: readonly string[], flagName: string): string {
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === flagName) {
            return argv[index + 1] ?? '';
        }
        if (token.startsWith(`${flagName}=`)) {
            return token.slice(flagName.length + 1);
        }
    }
    return '';
}

export function parseHandshakeCliPath(argv: readonly string[]): string {
    const raw = getArgValue(argv, HANDSHAKE_FLAG);
    if (raw.includes('\0')) {
        throw new Error('Invalid installer handshake file path.');
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('--')) {
        throw new Error('Missing installer handshake file path.');
    }
    return path.resolve(trimmed);
}

export function assertInstallerShellSender(
    event: InstallerShellSenderEventLike,
    mainWindow: InstallerShellWindowLike | null
): void {
    if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        mainWindow.webContents.isDestroyed() ||
        event.senderFrame === null ||
        event.senderFrame === undefined ||
        event.senderFrame !== mainWindow.webContents.mainFrame
    ) {
        throw new Error('Unauthorized IPC sender');
    }
}

export function attachInstallerShellWindowGuards(
    webContents: InstallerShellWebContentsLike
): void {
    webContents.on('will-navigate', (event) => {
        event.preventDefault();
    });
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

export function parsePickInstallDirArg(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) return undefined;
    return trimmed;
}

export function parseSubmitPayload(
    raw: unknown,
    fallbackLocale: string
): InstallerShellSubmitPayload {
    if (!isPlainObject(raw)) {
        throw new Error('Invalid installer submit payload');
    }
    const rawDir = typeof raw.installDir === 'string' ? raw.installDir.trim() : '';
    if (!rawDir || /[\0\r\n]/.test(rawDir)) {
        throw new Error('Invalid install directory');
    }
    const rawLocale = typeof raw.locale === 'string' ? raw.locale.trim() : '';
    const locale = rawLocale && !/[\0\r\n]/.test(rawLocale) ? rawLocale : fallbackLocale;
    const deleteSetupFile =
        typeof raw.deleteSetupFile === 'boolean' ? raw.deleteSetupFile : true;
    return { deleteSetupFile, installDir: rawDir, locale };
}
