import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    type BrowserWindowConstructorOptions,
    type IpcMainInvokeEvent
} from 'electron';
import { readInstallerContract, writeInstallerContract } from '../shared/installer-contract';
import { isPlainObject, isSafeRecordKey } from '../shared/object-guards';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../shared/path-sanitizer';
import {
    assertInstallerShellSender,
    attachInstallerShellWindowGuards,
    parseHandshakeCliPath,
    parsePickInstallDirArg,
    parseSubmitPayload,
    type InstallerShellActionResult,
    type InstallerShellBootstrap,
    type PickInstallDirResult
} from './handshake';

export { attachInstallerShellWindowGuards };

interface LoadedLocale {
    readonly aliases: string[];
    readonly code: string;
    readonly englishName: string;
    readonly nativeName: string;
    readonly strings: Record<string, string>;
}

export interface InstallerShellRuntimeOptions {
    readonly argv?: readonly string[];
    readonly localeDirs?: readonly string[];
    readonly baseDir?: string;
    readonly readdir?: (
        dirPath: string,
        options: { withFileTypes: true }
    ) => Promise<Array<{ readonly name: string; isFile(): boolean }>>;
    readonly readFile?: (filePath: string, encoding: BufferEncoding) => Promise<string>;
    readonly writeContract?: typeof writeInstallerContract;
}

type SettleLifecycle =
    | { readonly status: 'idle' }
    | { readonly status: 'writing'; readonly promise: Promise<void>; closing: boolean }
    | { readonly status: 'settled' }
    | { readonly status: 'closing' };

function safeLog(
    level: 'warn' | 'error',
    message: string,
    payload: Record<string, unknown>
): void {
    try {
        console[level](message, payload);
    } catch {
        // Non-blocking diagnostic sink: standalone NSIS-spawned main.ts has no safe-console.ts wrapper
    }
}

function normalizeLocaleCode(value: string): string {
    return String(value || '')
        .trim()
        .replaceAll('_', '-')
        .toLowerCase();
}

function matchLocale(locales: readonly LoadedLocale[], requestedCode: string): LoadedLocale | null {
    const normalizedRequestedCode = normalizeLocaleCode(requestedCode);
    const normalizedBaseCode = normalizedRequestedCode.split('-')[0];
    return (
        locales.find((locale) => {
            const candidates = new Set(
                [locale.code, ...locale.aliases]
                    .map(normalizeLocaleCode)
                    .filter(Boolean)
            );
            return candidates.has(normalizedRequestedCode) || candidates.has(normalizedBaseCode);
        }) || null
    );
}

async function readLocaleFile(
    filePath: string,
    readFileImpl: (filePath: string, encoding: BufferEncoding) => Promise<string>
): Promise<LoadedLocale | null> {
    const raw = await readFileImpl(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
        return null;
    }
    const code = typeof parsed.code === 'string' ? parsed.code.trim() : '';
    if (!isSafeRecordKey(code)) {
        return null;
    }
    const aliases = Array.isArray(parsed.aliases)
        ? parsed.aliases.filter((alias): alias is string => typeof alias === 'string')
        : [];
    const englishName =
        typeof parsed.englishName === 'string' && parsed.englishName.trim()
            ? parsed.englishName.trim()
            : code;
    const nativeName =
        typeof parsed.nativeName === 'string' && parsed.nativeName.trim()
            ? parsed.nativeName.trim()
            : englishName;
    const strings: Record<string, string> = {};
    if (isPlainObject(parsed.strings)) {
        for (const [key, value] of Object.entries(parsed.strings)) {
            if (isSafeRecordKey(key) && typeof value === 'string') {
                strings[key] = value;
            }
        }
    }
    return {
        aliases,
        code,
        englishName,
        nativeName,
        strings,
    };
}

async function loadLocales(
    localeDirs: readonly string[],
    readFileImpl: (filePath: string, encoding: BufferEncoding) => Promise<string>,
    readdirImpl: (
        dirPath: string,
        options: { withFileTypes: true }
    ) => Promise<Array<{ readonly name: string; isFile(): boolean }>>
): Promise<LoadedLocale[]> {
    const localeMap = new Map<string, LoadedLocale>();

    for (const dirPath of localeDirs) {
        let entries: Array<{ readonly name: string; isFile(): boolean }> = [];
        try {
            entries = await readdirImpl(dirPath, { withFileTypes: true });
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code !== 'ENOENT') {
                safeLog('warn', '[INSTALLER-SHELL] failed to read locale directory:', {
                    dirPath: sanitizeUserPaths(dirPath),
                    ...(typeof code === 'string' ? { code } : {}),
                    errorChain: extractSanitizedCauseChain(error),
                });
            }
            entries = [];
        }

        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) {
                continue;
            }
            try {
                const locale = await readLocaleFile(path.join(dirPath, entry.name), readFileImpl);
                if (locale && locale.code && !localeMap.has(locale.code)) {
                    localeMap.set(locale.code, locale);
                }
            } catch (error: unknown) {
                safeLog('warn', '[INSTALLER-SHELL] failed to load locale:', {
                    fileName: entry.name,
                    errorChain: extractSanitizedCauseChain(error),
                });
            }
        }
    }

    return Array.from(localeMap.values()).sort((left, right) =>
        left.nativeName.localeCompare(right.nativeName)
    );
}

function buildLocaleStrings(
    locales: readonly LoadedLocale[],
    localeCode: string
): { localeCode: string; strings: Record<string, string> } {
    const fallbackLocale = { code: 'en', strings: {} as Record<string, string> };
    const englishLocale = matchLocale(locales, 'en') || locales[0] || fallbackLocale;
    const selectedLocale = matchLocale(locales, localeCode) || englishLocale;
    return {
        localeCode: selectedLocale.code || 'en',
        strings: {
            ...englishLocale.strings,
            ...selectedLocale.strings,
        },
    };
}

export function createInstallerShellWindowOptions(baseDir: string): BrowserWindowConstructorOptions {
    return {
        width: 980,
        height: 720,
        minWidth: 900,
        minHeight: 680,
        backgroundColor: '#121212',
        autoHideMenuBar: true,
        icon: path.join(baseDir, '..', '..', 'assets', 'yumeshelf_icon_highres_4096.png'),
        webPreferences: {
            preload: path.join(baseDir, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    };
}

export async function createInstallerShellRuntime(
    options: InstallerShellRuntimeOptions = {}
): Promise<void> {
    const argv = options.argv ?? process.argv.slice(1);
    const baseDir = options.baseDir ?? __dirname;
    const localeDirs = options.localeDirs ?? [
        path.join(baseDir, '..', 'locales', 'builtins'),
        path.join(baseDir, '..', '..', 'language-packs', 'packs'),
    ];
    const readdirImpl =
        options.readdir ??
        ((dirPath: string, opts: { withFileTypes: true }) => fs.readdir(dirPath, opts));
    const readFileImpl =
        options.readFile ??
        ((filePath: string, encoding: BufferEncoding) => fs.readFile(filePath, encoding));
    const writeContractImpl = options.writeContract ?? writeInstallerContract;

    const handshakePath = parseHandshakeCliPath(argv);
    const handshakeData = await readInstallerContract(handshakePath);
    const input: Record<string, string> = handshakeData.input || {};
    const locales = await loadLocales(localeDirs, readFileImpl, readdirImpl);
    const systemLocale = app.getLocale();
    const preferredLocale = input.locale || input.systemLocale || systemLocale || 'en';
    const { localeCode, strings } = buildLocaleStrings(locales, preferredLocale);

    const localeMaps: Record<string, Record<string, string>> = {};
    for (const locale of locales) {
        if (isSafeRecordKey(locale.code)) {
            localeMaps[locale.code] = locale.strings;
        }
    }

    let mainWindow: BrowserWindow | null = null;
    let settleState: SettleLifecycle = { status: 'idle' };
    let quitRequested = false;

    function getSettleState(): SettleLifecycle {
        return settleState;
    }

    function requestQuit(): void {
        if (quitRequested) return;
        quitRequested = true;
        app.quit();
    }

    function settle(
        result: {
            action: 'continue' | 'cancel';
            deleteSetupFile: boolean;
            installDir: string;
            locale: string;
        },
        settleOptions?: { readonly closing?: boolean }
    ): Promise<void> {
        const current = getSettleState();
        if (current.status === 'settled' || current.status === 'closing') {
            return Promise.resolve();
        }
        if (current.status === 'writing') {
            if (settleOptions?.closing) {
                current.closing = true;
            }
            return current.promise;
        }
        let writePromise: Promise<void> | null = null;
        async function executeSettleWrite(): Promise<void> {
            await Promise.resolve();
            try {
                await writeContractImpl(handshakePath, {
                    input,
                    result: {
                        action: String(result.action || 'cancel'),
                        deleteSetupFile: result.deleteSetupFile ? 'true' : 'false',
                        installDir: String(result.installDir || ''),
                        locale: String(result.locale || localeCode || 'en'),
                    },
                });
                const latest = getSettleState();
                if (latest.status === 'writing' && latest.promise === writePromise) {
                    settleState = { status: 'settled' };
                }
            } catch (error: unknown) {
                const latest = getSettleState();
                if (latest.status === 'writing' && latest.promise === writePromise) {
                    settleState = latest.closing ? { status: 'closing' } : { status: 'idle' };
                }
                throw error;
            }
        }
        writePromise = executeSettleWrite();
        settleState = {
            status: 'writing',
            promise: writePromise,
            closing: Boolean(settleOptions?.closing),
        };
        return writePromise;
    }

    function initiateCloseSettle(logContext: string): void {
        const current = getSettleState();
        if (current.status === 'settled' || current.status === 'closing') {
            requestQuit();
            return;
        }
        if (current.status === 'writing' && current.closing) {
            return;
        }
        const pendingSettle = settle(
            {
                action: 'cancel',
                deleteSetupFile: false,
                installDir: '',
                locale: localeCode,
            },
            { closing: true }
        );
        void pendingSettle
            .catch((error: unknown) => {
                safeLog('error', logContext, {
                    errorChain: extractSanitizedCauseChain(error),
                });
            })
            .finally(() => {
                if (getSettleState().status !== 'settled') {
                    settleState = { status: 'closing' };
                }
                requestQuit();
            });
    }

    ipcMain.handle(
        'installer-shell:get-bootstrap',
        async (event: IpcMainInvokeEvent): Promise<InstallerShellBootstrap> => {
            assertInstallerShellSender(event, mainWindow);
            return {
                defaultInstallDir: String(input.defaultInstallDir || '').trim(),
                installerPath: String(input.installerPath || '').trim(),
                localeCode,
                localeMaps,
                localeOptions: locales.map((locale) => ({
                    code: locale.code,
                    englishName: locale.englishName,
                    nativeName: locale.nativeName,
                })),
                strings,
                systemLocale,
            };
        }
    );

    ipcMain.handle(
        'installer-shell:pick-install-dir',
        async (event: IpcMainInvokeEvent, currentPath: unknown): Promise<PickInstallDirResult> => {
            assertInstallerShellSender(event, mainWindow);
            const safeCurrentPath = parsePickInstallDirArg(currentPath);
            const defaultPath = safeCurrentPath ?? parsePickInstallDirArg(input.defaultInstallDir);
            const result = await dialog.showOpenDialog({
                defaultPath,
                properties: ['openDirectory', 'createDirectory'],
            });
            if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
                return { canceled: true, path: safeCurrentPath ?? '' };
            }
            return {
                canceled: false,
                path: String(result.filePaths[0] || '').trim(),
            };
        }
    );

    ipcMain.handle(
        'installer-shell:submit',
        async (event: IpcMainInvokeEvent, payload: unknown): Promise<InstallerShellActionResult> => {
            assertInstallerShellSender(event, mainWindow);
            const validated = parseSubmitPayload(payload, localeCode || 'en');
            await settle({
                action: 'continue',
                deleteSetupFile: validated.deleteSetupFile,
                installDir: validated.installDir,
                locale: validated.locale,
            });
            requestQuit();
            return { ok: true };
        }
    );

    ipcMain.handle(
        'installer-shell:cancel',
        async (event: IpcMainInvokeEvent): Promise<InstallerShellActionResult> => {
            assertInstallerShellSender(event, mainWindow);
            await settle({
                action: 'cancel',
                deleteSetupFile: false,
                installDir: '',
                locale: localeCode,
            });
            requestQuit();
            return { ok: true };
        }
    );

    function createWindow(): void {
        mainWindow = new BrowserWindow(createInstallerShellWindowOptions(baseDir));
        mainWindow.removeMenu();
        mainWindow.setMenuBarVisibility(false);
        attachInstallerShellWindowGuards(mainWindow.webContents);
        mainWindow.webContents.on('render-process-gone', (_event, details) => {
            safeLog('error', '[INSTALLER-SHELL] renderer process gone:', {
                reason: details.reason,
                exitCode: details.exitCode,
            });
            initiateCloseSettle('[INSTALLER-SHELL] failed to write handshake result after renderer crash:');
        });
        void Promise.resolve(mainWindow.loadFile(path.join(baseDir, 'index.html'))).catch(
            (error: unknown) => {
                const current = getSettleState();
                if (
                    current.status === 'settled' ||
                    current.status === 'closing' ||
                    (current.status === 'writing' && current.closing)
                ) {
                    return;
                }
                safeLog('error', '[INSTALLER-SHELL] failed to load installer shell page:', {
                    errorChain: extractSanitizedCauseChain(error),
                });
                initiateCloseSettle(
                    '[INSTALLER-SHELL] failed to write handshake result after page load failure:'
                );
            }
        );

        mainWindow.on('close', (event) => {
            const current = getSettleState();
            if (current.status === 'settled' || current.status === 'closing') {
                return;
            }
            event.preventDefault();
            initiateCloseSettle('[INSTALLER-SHELL] failed to write handshake result on close:');
        });
    }

    await app.whenReady();
    createWindow();
}

if (typeof require !== 'undefined' && require.main === module) {
    void createInstallerShellRuntime().catch((error: unknown) => {
        safeLog('error', '[INSTALLER-SHELL] fatal:', {
            errorChain: extractSanitizedCauseChain(error),
        });
        app.exit(1);
    });
}
