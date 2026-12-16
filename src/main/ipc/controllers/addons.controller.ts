import {
  BrowserWindow as electronBrowserWindow,
  dialog as electronDialog,
  shell as electronShell,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  isAddonError,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type GameAddonConfig,
  type InstalledAddonRecord,
} from '@yumeshelf/addons';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type {
  AddonCatalogIpcResult,
  AddonCredentialsStatusIpcResult,
  AddonDocType,
  AddonImportArchiveIpcResult,
  AddonPickExternalExecutableIpcResult,
  CreateSentRequestIpcResult,
  GameAddonCompatibilityIpcEntry,
} from '../../../shared/types/ipc';
import { MAX_CREDENTIAL_VALUE_CHARS } from '../../addons/addon-credential-vault';
import {
  validateHttpOrHttpsUrl,
  type CreateSentRequestInput,
  type SentRequestRecord,
  type SentRequestToggleAnswer,
} from '../../addons/sent-requests-store';
import type { AddonHostService } from '../../addons/addon-host-service';
import { isSafeRecordKey } from '../../library-state/scanner';
import { isAllowedWindowNavigation } from '../../window/navigation-guard';
import type { RegisterIpcOptions } from '../types';

function isStrictPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidSafeNonEmptyKey(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    isSafeRecordKey(raw) &&
    raw.trim().length > 0 &&
    isSafeRecordKey(raw.trim())
  );
}

const MAX_TASK_INPUT_ENTRIES = 64;
const MAX_TASK_INPUT_STRING_CHARS = 4096;

function sanitizeTaskEventForBroadcast(event: AddonTaskEvent): AddonTaskEvent {
  const { task } = event;
  if (task.status === 'running') {
    const safeStep = typeof task.step === 'string' ? sanitizeUserPaths(task.step) : task.step;
    const safeGameName =
      typeof task.gameName === 'string' ? sanitizeUserPaths(task.gameName) : task.gameName;
    if (safeStep === task.step && safeGameName === task.gameName) {
      return event;
    }
    return {
      ...event,
      task: {
        ...task,
        ...(safeGameName !== undefined ? { gameName: safeGameName } : {}),
        step: safeStep,
      },
    };
  }
  if (task.status === 'failed') {
    const safeErrorMessage = sanitizeUserPaths(task.errorMessage);
    const safeGameName =
      typeof task.gameName === 'string' ? sanitizeUserPaths(task.gameName) : task.gameName;
    if (safeErrorMessage === task.errorMessage && safeGameName === task.gameName) {
      return event;
    }
    return {
      ...event,
      task: {
        ...task,
        ...(safeGameName !== undefined ? { gameName: safeGameName } : {}),
        errorMessage: safeErrorMessage,
      },
    };
  }
  if (typeof task.gameName === 'string') {
    const safeGameName = sanitizeUserPaths(task.gameName);
    if (safeGameName !== task.gameName) {
      return {
        ...event,
        task: {
          ...task,
          gameName: safeGameName,
        },
      };
    }
  }
  return event;
}

export class AddonsIpcController {
  private unsubscribeTaskEvents: (() => void) | null = null;

  constructor(private readonly options: RegisterIpcOptions) {}

  public registerHandlers(): void {
    const { ipcMain } = this.options;
    if (!ipcMain) {
      return;
    }

    ipcMain.handle(
      'addons:list-catalog',
      async (event, rawArg?: unknown): Promise<AddonCatalogIpcResult> => {
        const channel = 'addons:list-catalog';
        this.assertAllowedSenderFrame(event, channel);
        let parsedGameKey: string | undefined;
        try {
          const service = this.requireAddonHostService();
          if (rawArg !== undefined) {
            if (isStrictPlainObject(rawArg)) {
              if (rawArg.gameKey !== undefined) {
                parsedGameKey = this.assertValidGameKey(rawArg.gameKey);
              }
            } else {
              parsedGameKey = this.assertValidGameKey(rawArg);
            }
          }
          return await service.listCatalog(parsedGameKey);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { gameKey: parsedGameKey ?? rawArg }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:list-installed',
      async (event): Promise<InstalledAddonRecord[]> => {
        const channel = 'addons:list-installed';
        this.assertAllowedSenderFrame(event, channel);
        try {
          const service = this.requireAddonHostService();
          return await service.listInstalled();
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    ipcMain.handle(
      'addons:list-for-game',
      async (event, rawArg: unknown): Promise<GameAddonCompatibilityIpcEntry[]> => {
        const channel = 'addons:list-for-game';
        this.assertAllowedSenderFrame(event, channel);
        const candidateKey = isStrictPlainObject(rawArg) ? rawArg.gameKey : rawArg;
        try {
          const validGameKey = this.assertValidGameKey(candidateKey);
          const service = this.requireAddonHostService();
          return await service.listForGame(validGameKey);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { gameKey: candidateKey }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:install',
      async (event, rawArg: unknown): Promise<InstalledAddonRecord> => {
        const channel = 'addons:install';
        this.assertAllowedSenderFrame(event, channel);
        const candidateAddonId = isStrictPlainObject(rawArg) ? rawArg.addonId : rawArg;
        try {
          const validAddonId = this.assertValidAddonId(candidateAddonId);
          const service = this.requireAddonHostService();
          const unsubscribe = service.onInstallProgress((progress) => {
            if (progress.addonId !== validAddonId) {
              return;
            }
            if (!event?.sender?.isDestroyed?.()) {
              event?.sender?.send?.('addons:install-progress', progress);
            }
          });
          try {
            return await service.install(validAddonId);
          } finally {
            unsubscribe();
          }
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: candidateAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:import-archive',
      async (event, ...extraArgs: unknown[]): Promise<AddonImportArchiveIpcResult> => {
        const channel = 'addons:import-archive';
        this.assertAllowedSenderFrame(event, channel);
        try {
          if (extraArgs.some((arg) => arg !== undefined)) {
            throw new Error('addons:import-archive does not accept renderer arguments');
          }
          const service = this.requireAddonHostService();
          const dialogImpl = this.options.dialog || electronDialog;
          if (!dialogImpl || typeof dialogImpl.showOpenDialog !== 'function') {
            return { canceled: true };
          }

          const browserWindowImpl = this.options.browserWindow || electronBrowserWindow;
          const parentWindow =
            event?.sender && typeof browserWindowImpl?.fromWebContents === 'function'
              ? browserWindowImpl.fromWebContents(event.sender)
              : null;

          const dialogOptions: Electron.OpenDialogOptions = {
            properties: ['openFile'],
            filters: [{ name: 'Add-on Archive', extensions: ['zip'] }],
          };

          let dialogResult: Electron.OpenDialogReturnValue;
          try {
            dialogResult = parentWindow
              ? await dialogImpl.showOpenDialog(parentWindow, dialogOptions)
              : await dialogImpl.showOpenDialog(dialogOptions);
          } catch (dialogErr: unknown) {
            console.warn('[IPC][addons:import-archive] Dialog open failed:', {
              errorChain: extractSanitizedCauseChain(dialogErr),
            });
            return { canceled: true };
          }

          if (
            !dialogResult ||
            dialogResult.canceled ||
            !Array.isArray(dialogResult.filePaths) ||
            typeof dialogResult.filePaths[0] !== 'string' ||
            dialogResult.filePaths[0].trim().length === 0
          ) {
            return { canceled: true };
          }

          const record = await service.importLocalArchive(dialogResult.filePaths[0]);
          return { canceled: false, record };
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    ipcMain.handle(
      'addons:has-data',
      async (event, rawArg: unknown): Promise<boolean> => {
        const channel = 'addons:has-data';
        this.assertAllowedSenderFrame(event, channel);
        const candidateAddonId = isStrictPlainObject(rawArg) ? rawArg.addonId : rawArg;
        try {
          const validAddonId = this.assertValidAddonId(candidateAddonId);
          const service = this.requireAddonHostService();
          return await service.hasAddonData(validAddonId);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: candidateAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:uninstall',
      async (event, rawArg: unknown, rawOptions?: unknown): Promise<{ ok: true }> => {
        const channel = 'addons:uninstall';
        this.assertAllowedSenderFrame(event, channel);
        const isPayloadObj = rawOptions === undefined && isStrictPlainObject(rawArg);
        const candidateAddonId = isPayloadObj ? rawArg.addonId : rawArg;
        try {
          const validAddonId = this.assertValidAddonId(candidateAddonId);
          let removeData: boolean | undefined;
          if (rawOptions !== undefined) {
            if (!isStrictPlainObject(rawOptions)) {
              throw new Error('invalid-uninstall-options');
            }
            for (const key of Object.getOwnPropertyNames(rawOptions)) {
              if (key !== 'removeData') {
                throw new Error(`Disallowed property "${key}" on addons:uninstall options`);
              }
            }
            if (rawOptions.removeData !== undefined) {
              if (typeof rawOptions.removeData !== 'boolean') {
                throw new Error('invalid-remove-data-flag');
              }
              removeData = rawOptions.removeData;
            }
          } else if (isPayloadObj) {
            for (const key of Object.getOwnPropertyNames(rawArg)) {
              if (key !== 'addonId' && key !== 'removeData') {
                throw new Error(`Disallowed property "${key}" on addons:uninstall payload`);
              }
            }
            if (rawArg.removeData !== undefined) {
              if (typeof rawArg.removeData !== 'boolean') {
                throw new Error('invalid-remove-data-flag');
              }
              removeData = rawArg.removeData;
            }
          }
          const service = this.requireAddonHostService();
          await service.uninstall(validAddonId, removeData !== undefined ? { removeData } : undefined);
          return { ok: true };
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: candidateAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:set-pin',
      async (event, arg1: unknown, arg2?: unknown): Promise<InstalledAddonRecord[]> => {
        const channel = 'addons:set-pin';
        this.assertAllowedSenderFrame(event, channel);
        let rawAddonId: unknown;
        let rawPinned: unknown;
        if (arg2 !== undefined) {
          rawAddonId = arg1;
          rawPinned = arg2;
        } else if (isStrictPlainObject(arg1)) {
          rawAddonId = arg1.addonId;
          rawPinned = arg1.pinned;
        }
        try {
          const validAddonId = this.assertValidAddonId(rawAddonId);
          if (typeof rawPinned !== 'boolean') {
            throw new Error('invalid-pinned-flag');
          }
          const service = this.requireAddonHostService();
          return await service.setPinned(validAddonId, rawPinned);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:set-auto-update',
      async (event, arg1: unknown, arg2?: unknown): Promise<InstalledAddonRecord[]> => {
        const channel = 'addons:set-auto-update';
        this.assertAllowedSenderFrame(event, channel);
        let rawAddonId: unknown;
        let rawAutoUpdate: unknown;
        if (arg2 !== undefined) {
          rawAddonId = arg1;
          rawAutoUpdate = arg2;
        } else if (isStrictPlainObject(arg1)) {
          rawAddonId = arg1.addonId;
          rawAutoUpdate = arg1.autoUpdate;
        }
        try {
          const validAddonId = this.assertValidAddonId(rawAddonId);
          if (typeof rawAutoUpdate !== 'boolean') {
            throw new Error('invalid-auto-update-flag');
          }
          const service = this.requireAddonHostService();
          return await service.setAutoUpdate(validAddonId, rawAutoUpdate);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:pick-external-executable',
      async (event, rawArg: unknown): Promise<AddonPickExternalExecutableIpcResult> => {
        const channel = 'addons:pick-external-executable';
        this.assertAllowedSenderFrame(event, channel);
        const candidateAddonId = isStrictPlainObject(rawArg) ? rawArg.addonId : rawArg;
        try {
          const validAddonId = this.assertValidAddonId(candidateAddonId);
          const service = this.requireAddonHostService();
          const dialogImpl = this.options.dialog || electronDialog;
          if (!dialogImpl || typeof dialogImpl.showOpenDialog !== 'function') {
            return { cancelled: true };
          }

          const browserWindowImpl = this.options.browserWindow || electronBrowserWindow;
          const parentWindow =
            event?.sender && typeof browserWindowImpl?.fromWebContents === 'function'
              ? browserWindowImpl.fromWebContents(event.sender)
              : null;

          const filters: Electron.FileFilter[] =
            process.platform === 'win32'
              ? [
                  { name: 'Executable', extensions: ['exe'] },
                  { name: 'All Files', extensions: ['*'] },
                ]
              : process.platform === 'darwin'
                ? [
                    { name: 'Application', extensions: ['app'] },
                    { name: 'All Files', extensions: ['*'] },
                  ]
                : [{ name: 'All Files', extensions: ['*'] }];

          const dialogOptions: Electron.OpenDialogOptions = {
            properties: ['openFile'],
            filters,
          };

          let dialogResult: Electron.OpenDialogReturnValue;
          try {
            dialogResult = parentWindow
              ? await dialogImpl.showOpenDialog(parentWindow, dialogOptions)
              : await dialogImpl.showOpenDialog(dialogOptions);
          } catch (dialogErr: unknown) {
            console.warn('[IPC][addons:pick-external-executable] Dialog open failed:', {
              addonId: sanitizeUserPaths(validAddonId),
              errorChain: extractSanitizedCauseChain(dialogErr),
            });
            return { cancelled: true };
          }

          if (
            !dialogResult ||
            dialogResult.canceled ||
            !Array.isArray(dialogResult.filePaths) ||
            typeof dialogResult.filePaths[0] !== 'string' ||
            dialogResult.filePaths[0].trim().length === 0
          ) {
            return { cancelled: true };
          }

          const pickedPath = dialogResult.filePaths[0];
          const installed = await service.setExternalExecutable(validAddonId, pickedPath);
          const persistedPath =
            installed.find((entry) => entry.id === validAddonId)?.externalExecutablePath ??
            pickedPath;
          return { cancelled: false, path: persistedPath, installed };
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: candidateAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:clear-external-executable',
      async (event, rawArg: unknown): Promise<InstalledAddonRecord[]> => {
        const channel = 'addons:clear-external-executable';
        this.assertAllowedSenderFrame(event, channel);
        const candidateAddonId = isStrictPlainObject(rawArg) ? rawArg.addonId : rawArg;
        try {
          const validAddonId = this.assertValidAddonId(candidateAddonId);
          const service = this.requireAddonHostService();
          return await service.setExternalExecutable(validAddonId, null);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: candidateAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:set-game-config',
      async (event, arg1: unknown, arg2?: unknown): Promise<GameAddonConfig[]> => {
        const channel = 'addons:set-game-config';
        this.assertAllowedSenderFrame(event, channel);
        let rawGameKey: unknown;
        let rawConfig: unknown;
        if (arg2 !== undefined) {
          rawGameKey = arg1;
          rawConfig = arg2;
        } else if (isStrictPlainObject(arg1)) {
          rawGameKey = arg1.gameKey;
          rawConfig = arg1.config;
        }
        const rawAddonId = isStrictPlainObject(rawConfig) ? rawConfig.addonId : undefined;
        try {
          const validGameKey = this.assertValidGameKey(rawGameKey);
          const validatedConfig = this.validateGameAddonConfig(rawConfig);
          const service = this.requireAddonHostService();
          return await service.setGameAddonConfig(validGameKey, validatedConfig);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { gameKey: rawGameKey, addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:remove-game-config',
      async (event, arg1: unknown, arg2?: unknown): Promise<GameAddonConfig[]> => {
        const channel = 'addons:remove-game-config';
        this.assertAllowedSenderFrame(event, channel);
        let rawGameKey: unknown;
        let rawAddonId: unknown;
        if (arg2 !== undefined) {
          rawGameKey = arg1;
          rawAddonId = arg2;
        } else if (isStrictPlainObject(arg1)) {
          rawGameKey = arg1.gameKey;
          rawAddonId = arg1.addonId;
        }
        try {
          const validGameKey = this.assertValidGameKey(rawGameKey);
          const validAddonId = this.assertValidAddonId(rawAddonId);
          const service = this.requireAddonHostService();
          return await service.removeGameAddonConfig(validGameKey, validAddonId);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { gameKey: rawGameKey, addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:get-doc',
      async (event, arg1: unknown, arg2?: unknown): Promise<string | null> => {
        const channel = 'addons:get-doc';
        this.assertAllowedSenderFrame(event, channel);
        let rawAddonId: unknown;
        let rawDocType: unknown;
        if (arg2 !== undefined) {
          rawAddonId = arg1;
          rawDocType = arg2;
        } else if (isStrictPlainObject(arg1)) {
          for (const key of Object.getOwnPropertyNames(arg1)) {
            if (key !== 'addonId' && key !== 'docType') {
              try {
                throw new Error(`Disallowed property "${key}" on addons:get-doc payload`);
              } catch (err) {
                this.logAndRethrow(channel, { addonId: arg1.addonId }, err);
              }
            }
          }
          rawAddonId = arg1.addonId;
          rawDocType = arg1.docType;
        }
        try {
          const validAddonId = this.assertValidAddonId(rawAddonId);
          const validDocType = this.assertValidDocType(rawDocType);
          const service = this.requireAddonHostService();
          return await service.getDoc(validAddonId, validDocType);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'sent-requests:list',
      async (event): Promise<SentRequestRecord[]> => {
        const channel = 'sent-requests:list';
        this.assertAllowedSenderFrame(event, channel);
        try {
          const service = this.requireAddonHostService();
          return await service.listSentRequests();
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    ipcMain.handle(
      'sent-requests:create',
      async (event, rawPayload: unknown): Promise<CreateSentRequestIpcResult> => {
        const channel = 'sent-requests:create';
        this.assertAllowedSenderFrame(event, channel);
        try {
          const validatedInput = this.validateCreateSentRequestInput(rawPayload);
          const service = this.requireAddonHostService();
          const { record, draftIssueUrl } = await service.createSentRequest(validatedInput);

          let openedExternal = false;
          try {
            const safeUrl = validateHttpOrHttpsUrl(draftIssueUrl, 'draftIssueUrl');
            const shellImpl = this.options.shell ?? electronShell;
            if (shellImpl && typeof shellImpl.openExternal === 'function') {
              await shellImpl.openExternal(safeUrl);
              openedExternal = true;
            }
          } catch (openErr: unknown) {
            console.warn(
              '[IPC][sent-requests:create] Failed to open external GitHub draft URL:',
              sanitizeUserPaths(openErr instanceof Error ? openErr.message : String(openErr))
            );
          }

          return {
            record,
            draftIssueUrl,
            openedExternal,
          };
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    ipcMain.handle(
      'sent-requests:update-issue-url',
      async (event, arg1: unknown, arg2?: unknown): Promise<SentRequestRecord> => {
        const channel = 'sent-requests:update-issue-url';
        this.assertAllowedSenderFrame(event, channel);
        let rawId: unknown;
        let rawIssueUrl: unknown;
        if (arg2 !== undefined) {
          rawId = arg1;
          rawIssueUrl = arg2;
        } else if (isStrictPlainObject(arg1)) {
          rawId = arg1.id;
          rawIssueUrl = arg1.issueUrl;
        }
        try {
          if (!isValidSafeNonEmptyKey(rawId)) {
            throw new Error('invalid-request-id');
          }
          const normalizedIssueUrl =
            rawIssueUrl === null ? null : validateHttpOrHttpsUrl(rawIssueUrl, 'issueUrl');
          const service = this.requireAddonHostService();
          return await service.updateSentRequestIssueUrl(rawId, normalizedIssueUrl);
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    ipcMain.handle(
      'sent-requests:delete',
      async (event, rawArg: unknown): Promise<{ deleted: boolean }> => {
        const channel = 'sent-requests:delete';
        this.assertAllowedSenderFrame(event, channel);
        const rawId = isStrictPlainObject(rawArg) ? rawArg.id : rawArg;
        try {
          if (!isValidSafeNonEmptyKey(rawId)) {
            throw new Error('invalid-request-id');
          }
          const service = this.requireAddonHostService();
          const deleted = await service.deleteSentRequest(rawId);
          return { deleted };
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    ipcMain.handle(
      'addons:credentials-status',
      async (event, rawArg: unknown): Promise<AddonCredentialsStatusIpcResult> => {
        const channel = 'addons:credentials-status';
        this.assertAllowedSenderFrame(event, channel);
        const rawAddonId = isStrictPlainObject(rawArg) ? rawArg.addonId : rawArg;
        try {
          const validAddonId = this.assertValidAddonId(rawAddonId);
          const service = this.requireAddonHostService();
          return await service.getAddonCredentialsStatus(validAddonId);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:credentials-set',
      async (event, arg1: unknown, arg2?: unknown, arg3?: unknown): Promise<void> => {
        const channel = 'addons:credentials-set';
        this.assertAllowedSenderFrame(event, channel);
        let rawAddonId: unknown;
        let rawKey: unknown;
        let rawValue: unknown;
        if (arg2 !== undefined || arg3 !== undefined) {
          rawAddonId = arg1;
          rawKey = arg2;
          rawValue = arg3;
        } else if (isStrictPlainObject(arg1)) {
          rawAddonId = arg1.addonId;
          rawKey = arg1.key;
          rawValue = arg1.value;
        }
        try {
          const validAddonId = this.assertValidAddonId(rawAddonId);
          if (!isValidSafeNonEmptyKey(rawKey)) {
            throw new Error('invalid-credential-key');
          }
          if (
            typeof rawValue !== 'string' ||
            rawValue.length > MAX_CREDENTIAL_VALUE_CHARS ||
            rawValue.includes('\0')
          ) {
            throw new Error('invalid-credential-value');
          }
          const service = this.requireAddonHostService();
          await service.setAddonCredential(validAddonId, rawKey, rawValue);
        } catch (err: unknown) {
          // Never log rawValue in error metadata
          this.logAndRethrow(channel, { addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:credentials-delete',
      async (event, arg1: unknown, arg2?: unknown): Promise<void> => {
        const channel = 'addons:credentials-delete';
        this.assertAllowedSenderFrame(event, channel);
        let rawAddonId: unknown;
        let rawKey: unknown;
        if (arg2 !== undefined) {
          rawAddonId = arg1;
          rawKey = arg2;
        } else if (isStrictPlainObject(arg1)) {
          rawAddonId = arg1.addonId;
          rawKey = arg1.key;
        }
        try {
          const validAddonId = this.assertValidAddonId(rawAddonId);
          if (!isValidSafeNonEmptyKey(rawKey)) {
            throw new Error('invalid-credential-key');
          }
          const service = this.requireAddonHostService();
          await service.deleteAddonCredential(validAddonId, rawKey);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:task-run',
      async (event, rawPayload: unknown): Promise<AddonTaskRecord> => {
        const channel = 'addons:task-run';
        this.assertAllowedSenderFrame(event, channel);
        const rawGameKey = isStrictPlainObject(rawPayload) ? rawPayload.gameKey : undefined;
        const rawAddonId = isStrictPlainObject(rawPayload) ? rawPayload.addonId : undefined;
        try {
          const validated = this.validateRunTaskPayload(rawPayload);
          const service = this.requireAddonHostService();
          return await service.enqueueAddonTask(validated);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { gameKey: rawGameKey, addonId: rawAddonId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:task-cancel',
      async (event, rawArg: unknown): Promise<boolean> => {
        const channel = 'addons:task-cancel';
        this.assertAllowedSenderFrame(event, channel);
        let rawTaskId: unknown;
        if (isStrictPlainObject(rawArg)) {
          rawTaskId = rawArg.taskId;
        } else {
          rawTaskId = rawArg;
        }
        try {
          if (isStrictPlainObject(rawArg)) {
            if (Object.getOwnPropertySymbols(rawArg).length > 0) {
              throw new Error('invalid-task-cancel-payload');
            }
            for (const key of Object.getOwnPropertyNames(rawArg)) {
              if (key !== 'taskId') {
                throw new Error(`disallowed-task-cancel-key:${key}`);
              }
            }
          }
          if (!isValidSafeNonEmptyKey(rawTaskId)) {
            throw new Error('invalid-task-id');
          }
          const service = this.requireAddonHostService();
          return await service.cancelAddonTask(rawTaskId);
        } catch (err: unknown) {
          this.logAndRethrow(channel, { taskId: rawTaskId }, err);
        }
      }
    );

    ipcMain.handle(
      'addons:task-list',
      async (event): Promise<AddonTaskListSnapshot> => {
        const channel = 'addons:task-list';
        this.assertAllowedSenderFrame(event, channel);
        try {
          const service = this.requireAddonHostService();
          return service.listAddonTasks();
        } catch (err: unknown) {
          this.logAndRethrow(channel, undefined, err);
        }
      }
    );

    if (
      !this.unsubscribeTaskEvents &&
      typeof this.options.addonHostService?.onTaskEvent === 'function'
    ) {
      this.unsubscribeTaskEvents = this.options.addonHostService.onTaskEvent((taskEvent) => {
        this.broadcastTaskEvent(taskEvent);
      });
    }
  }

  private requireAddonHostService(): AddonHostService {
    if (!this.options.addonHostService) {
      throw new Error('addon-host-service-unavailable');
    }
    return this.options.addonHostService;
  }

  private assertAllowedSenderFrame(event: IpcMainInvokeEvent | undefined, channel: string): void {
    const frameUrl = event?.senderFrame?.url;
    if (!frameUrl) {
      return;
    }
    const allowedHtmlPath =
      this.options.paths?.indexHtmlPath ?? this.options.paths?.saveEditorHtmlPath;
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    if (!allowedHtmlPath && !devServerUrl) {
      return;
    }
    if (
      !isAllowedWindowNavigation(frameUrl, {
        devServerUrl,
        allowedHtmlPath,
        platform: this.options.platform,
      })
    ) {
      console.warn(
        `[IPC][${channel}] Rejected request from disallowed frame:`,
        sanitizeUserPaths(frameUrl)
      );
      throw new Error('disallowed-sender-frame');
    }
  }

  private assertValidGameKey(gameKey: unknown): string {
    if (!isValidSafeNonEmptyKey(gameKey)) {
      throw new Error('invalid-game-key');
    }
    return gameKey;
  }

  private assertValidAddonId(addonId: unknown): string {
    if (!isValidSafeNonEmptyKey(addonId)) {
      throw new Error('invalid-addon-id');
    }
    return addonId;
  }

  private assertValidDocType(docType: unknown): AddonDocType {
    if (docType !== 'readme' && docType !== 'changelog' && docType !== 'license') {
      throw new Error('invalid-doc-type');
    }
    return docType;
  }

  private validateGameAddonConfig(raw: unknown): GameAddonConfig {
    if (!isStrictPlainObject(raw) || Object.getOwnPropertySymbols(raw).length > 0) {
      throw new Error('invalid-addon-config');
    }
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (!isValidSafeNonEmptyKey(key)) {
        throw new Error(`disallowed-config-key:${key}`);
      }
    }
    const validAddonId = this.assertValidAddonId(raw.addonId);
    if (typeof raw.enabled !== 'boolean') {
      throw new Error('invalid-addon-enabled-flag');
    }

    if (raw.settings === undefined) {
      return {
        addonId: validAddonId,
        enabled: raw.enabled,
      };
    }

    if (
      Array.isArray(raw.settings) ||
      !isStrictPlainObject(raw.settings) ||
      Object.getOwnPropertySymbols(raw.settings).length > 0
    ) {
      throw new Error('invalid-addon-settings');
    }

    const cleanSettings: Record<string, string | number | boolean> = {};
    for (const key of Object.getOwnPropertyNames(raw.settings)) {
      if (!isValidSafeNonEmptyKey(key)) {
        throw new Error(`disallowed-settings-key:${key}`);
      }
      const val = raw.settings[key];
      if (typeof val === 'string' || typeof val === 'boolean') {
        cleanSettings[key] = val;
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        cleanSettings[key] = val;
      } else {
        throw new Error(`invalid-settings-value:${key}`);
      }
    }

    return {
      addonId: validAddonId,
      enabled: raw.enabled,
      settings: cleanSettings,
    };
  }

  private validateCreateSentRequestInput(raw: unknown): CreateSentRequestInput {
    if (!isStrictPlainObject(raw) || Object.getOwnPropertySymbols(raw).length > 0) {
      throw new Error('invalid-sent-request-payload');
    }
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (!isValidSafeNonEmptyKey(key)) {
        throw new Error(`disallowed-request-key:${key}`);
      }
    }
    if (typeof raw.toolName !== 'string' || raw.toolName.trim().length === 0) {
      throw new Error('invalid-tool-name');
    }
    const toolUrl = validateHttpOrHttpsUrl(raw.toolUrl, 'toolUrl');

    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string' || raw.description.length > 1500) {
        throw new Error('invalid-description');
      }
    }
    if (raw.targetEngines !== undefined) {
      if (typeof raw.targetEngines !== 'string' || raw.targetEngines.length > 500) {
        throw new Error('invalid-target-engines');
      }
    }

    let cleanQuestions: Record<string, SentRequestToggleAnswer> | undefined;
    if (raw.questions !== undefined) {
      if (
        !isStrictPlainObject(raw.questions) ||
        Object.getOwnPropertySymbols(raw.questions).length > 0
      ) {
        throw new Error('invalid-questions');
      }
      cleanQuestions = {};
      for (const key of Object.getOwnPropertyNames(raw.questions)) {
        if (!isValidSafeNonEmptyKey(key)) {
          throw new Error(`disallowed-question-key:${key}`);
        }
        const val = raw.questions[key];
        if (
          val !== undefined &&
          val !== null &&
          typeof val !== 'boolean' &&
          val !== 'yes' &&
          val !== 'no' &&
          val !== 'unknown'
        ) {
          throw new Error(`invalid-question-value:${key}`);
        }
        cleanQuestions[key] = val as SentRequestToggleAnswer;
      }
    }

    return {
      toolName: raw.toolName,
      toolUrl,
      ...(typeof raw.targetEngines === 'string' ? { targetEngines: raw.targetEngines } : {}),
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(cleanQuestions !== undefined ? { questions: cleanQuestions } : {}),
    };
  }

  private broadcastTaskEvent(taskEvent: AddonTaskEvent): void {
    const browserWindowImpl = this.options.browserWindow ?? electronBrowserWindow;
    if (!browserWindowImpl || typeof browserWindowImpl.getAllWindows !== 'function') {
      return;
    }
    const sanitizedEvent = sanitizeTaskEventForBroadcast(taskEvent);
    const windows = browserWindowImpl.getAllWindows();
    for (const win of windows) {
      if (
        !win ||
        (typeof win.isDestroyed === 'function' && win.isDestroyed()) ||
        !win.webContents ||
        (typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed())
      ) {
        continue;
      }
      try {
        win.webContents.send('addons:task-event', sanitizedEvent);
      } catch {
        // Ignore race when window closes mid-broadcast
      }
    }
  }

  private validateRunTaskPayload(raw: unknown): {
    readonly gameKey: string;
    readonly addonId: string;
    readonly actionId: string;
    readonly inputs?: Readonly<Record<string, string | number | boolean>>;
  } {
    if (!isStrictPlainObject(raw) || Object.getOwnPropertySymbols(raw).length > 0) {
      throw new Error('invalid-task-run-payload');
    }
    const allowedTopKeys = new Set(['gameKey', 'addonId', 'actionId', 'inputs']);
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (!isValidSafeNonEmptyKey(key) || !allowedTopKeys.has(key)) {
        throw new Error(`disallowed-task-run-key:${key}`);
      }
    }

    const gameKey = this.assertValidGameKey(raw.gameKey);
    const addonId = this.assertValidAddonId(raw.addonId);
    if (!isValidSafeNonEmptyKey(raw.actionId)) {
      throw new Error('invalid-action-id');
    }

    if (raw.inputs === undefined) {
      return { gameKey, addonId, actionId: raw.actionId };
    }

    if (!isStrictPlainObject(raw.inputs) || Object.getOwnPropertySymbols(raw.inputs).length > 0) {
      throw new Error('invalid-task-inputs');
    }

    const inputKeys = Object.getOwnPropertyNames(raw.inputs);
    if (inputKeys.length > MAX_TASK_INPUT_ENTRIES) {
      throw new Error('too-many-task-inputs');
    }

    const cleanInputs: Record<string, string | number | boolean> = {};
    for (const key of inputKeys) {
      if (!isValidSafeNonEmptyKey(key)) {
        throw new Error(`disallowed-task-input-key:${key}`);
      }
      const val = raw.inputs[key];
      if (typeof val === 'string') {
        if (val.length > MAX_TASK_INPUT_STRING_CHARS || val.includes('\0')) {
          throw new Error(`invalid-task-input-value:${key}`);
        }
        cleanInputs[key] = val;
      } else if (typeof val === 'boolean') {
        cleanInputs[key] = val;
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        cleanInputs[key] = val;
      } else {
        throw new Error(`invalid-task-input-value:${key}`);
      }
    }

    return {
      gameKey,
      addonId,
      actionId: raw.actionId,
      inputs: cleanInputs,
    };
  }

  private logAndRethrow(
    channel: string,
    meta:
      | { readonly gameKey?: unknown; readonly addonId?: unknown; readonly taskId?: unknown }
      | undefined,
    err: unknown
  ): never {
    const safeMsg = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
    console.error(`[IPC][${channel}] Handler failed:`, {
      gameKey:
        typeof meta?.gameKey === 'string' ? sanitizeUserPaths(meta.gameKey) : meta?.gameKey,
      addonId:
        typeof meta?.addonId === 'string' ? sanitizeUserPaths(meta.addonId) : meta?.addonId,
      taskId:
        typeof meta?.taskId === 'string' ? sanitizeUserPaths(meta.taskId) : meta?.taskId,
      errorCode: isAddonError(err) ? err.code : undefined,
      error: safeMsg,
      stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
    });
    throw new Error(safeMsg, { cause: err });
  }
}
