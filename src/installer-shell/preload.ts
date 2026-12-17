import { contextBridge, ipcRenderer } from 'electron';
import type {
    InstallerShellAPI,
    InstallerShellSubmitPayload
} from './handshake';

const api: InstallerShellAPI = {
    cancel: () => ipcRenderer.invoke('installer-shell:cancel'),
    getBootstrap: () => ipcRenderer.invoke('installer-shell:get-bootstrap'),
    pickInstallDir: (currentPath?: string) =>
        ipcRenderer.invoke('installer-shell:pick-install-dir', currentPath),
    submit: (payload: InstallerShellSubmitPayload) =>
        ipcRenderer.invoke('installer-shell:submit', payload),
};

contextBridge.exposeInMainWorld('installerShellAPI', api);
