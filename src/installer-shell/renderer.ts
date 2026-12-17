import type { InstallerShellAPI, InstallerShellBootstrap } from './handshake';
import { extractSanitizedCauseChain } from '../shared/path-sanitizer';

const INSTALLER_ERROR_MESSAGES = {
  bootstrap: 'Failed to initialize installer. Close this window and run setup again.',
  pickDir: 'Could not open folder picker. Please try again.',
  cancel: 'Could not cancel installation. Please try again.',
  submit: 'Could not save installer settings. Please try again.',
} as const;

declare global {
  interface Window {
    installerShellAPI?: InstallerShellAPI;
  }
}

export async function bootstrapInstallerShellRenderer(
  rootDocument: Document,
  api: InstallerShellAPI
): Promise<void> {
  let bootstrapData: InstallerShellBootstrap;
  try {
    bootstrapData = await api.getBootstrap();
  } catch (error) {
    const errorEl = rootDocument.getElementById('installer-error');
    if (errorEl) {
      errorEl.textContent = INSTALLER_ERROR_MESSAGES.bootstrap;
      errorEl.hidden = false;
    }
    rootDocument.getElementById('path-display')?.setAttribute('aria-disabled', 'true');
    rootDocument.getElementById('path-install')?.setAttribute('aria-disabled', 'true');
    const cancelBtn = rootDocument.getElementById('path-cancel');
    if (cancelBtn) {
      let fallbackCancelling = false;
      cancelBtn.setAttribute('aria-disabled', 'false');
      cancelBtn.onclick = async () => {
        if (fallbackCancelling) return;
        fallbackCancelling = true;
        cancelBtn.setAttribute('aria-disabled', 'true');
        try {
          await api.cancel();
        } catch (cancelError) {
          fallbackCancelling = false;
          cancelBtn.setAttribute('aria-disabled', 'false');
          if (errorEl) {
            errorEl.textContent = INSTALLER_ERROR_MESSAGES.cancel;
            errorEl.hidden = false;
          }
          console.error(
            '[INSTALLER-SHELL][RENDERER] failed to cancel install after bootstrap error:',
            { errorChain: extractSanitizedCauseChain(cancelError) }
          );
        }
      };
    }
    throw error;
  }

  const localizedStrings: Record<string, Record<string, string>> = {};
  for (const locale of bootstrapData.localeOptions) {
    localizedStrings[locale.code] = bootstrapData.localeMaps[locale.code] || {};
  }
  const state = {
    bootstrap: {
      ...bootstrapData,
      englishStrings: bootstrapData.localeMaps.en || bootstrapData.strings || {},
      localizedStrings,
    },
    currentLocale: bootstrapData.localeCode || 'en',
    currentPath: bootstrapData.defaultInstallDir || '',
    errorMessage: null as string | null,
    submitting: false,
  };
  let pickingDir = false;
  let cancelSeq = 0;

  function getStrings(): Record<string, string> {
    return state.bootstrap.strings || {};
  }

  function setText(id: string, value: string): void {
    const element = rootDocument.getElementById(id);
    if (element) {
      element.textContent = value;
    }
  }

  function readDeleteSetupChecked(): boolean {
    const checkbox = rootDocument.getElementById('delete-setup-checkbox');
    return checkbox !== null && 'checked' in checkbox && typeof checkbox.checked === 'boolean'
      ? checkbox.checked
      : true;
  }

  function syncErrorBanner(): void {
    const errorEl = rootDocument.getElementById('installer-error');
    if (!errorEl) return;
    if (state.errorMessage) {
      errorEl.textContent = state.errorMessage;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  }

  function syncInteractiveControls(): void {
    const pathDisplay = rootDocument.getElementById('path-display');
    const cancelBtn = rootDocument.getElementById('path-cancel');
    const installBtn = rootDocument.getElementById('path-install');
    const disablePathAndInstall = String(state.submitting || pickingDir);
    const disableCancelAndLocale = String(state.submitting);
    pathDisplay?.setAttribute('aria-disabled', disablePathAndInstall);
    installBtn?.setAttribute('aria-disabled', disablePathAndInstall);
    cancelBtn?.setAttribute('aria-disabled', disableCancelAndLocale);
    const strip = rootDocument.getElementById('language-strip');
    if (strip) {
      for (const child of Array.from(strip.children)) {
        child.setAttribute('aria-disabled', disableCancelAndLocale);
      }
    }
  }

  function updateLanguageStrip(): void {
    const strip = rootDocument.getElementById('language-strip');
    if (!strip) return;
    const activeEl = rootDocument.activeElement;
    const focusedLocaleCode =
      activeEl !== null && strip.contains(activeEl)
        ? activeEl.getAttribute('data-locale-code')
        : null;

    let buttonToFocus: HTMLButtonElement | null = null;
    const buttons: HTMLButtonElement[] = [];
    for (const locale of state.bootstrap.localeOptions) {
      const button = rootDocument.createElement('button');
      const isActive = locale.code === state.currentLocale;
      button.type = 'button';
      button.className = `language-link${isActive ? ' active' : ''}`;
      button.setAttribute('data-locale-code', locale.code);
      button.setAttribute('aria-pressed', String(isActive));
      button.setAttribute('aria-disabled', String(state.submitting));
      button.textContent = locale.nativeName;
      button.onclick = () => {
        if (state.submitting) return;
        state.errorMessage = null;
        state.currentLocale = locale.code;
        render();
      };
      if (focusedLocaleCode === locale.code) {
        buttonToFocus = button;
      }
      buttons.push(button);
    }
    strip.replaceChildren(...buttons);
    buttonToFocus?.focus();
  }

  function render(): void {
    const englishStrings = state.bootstrap.englishStrings || {};
    const localizedStringsForLocale = state.bootstrap.localizedStrings[state.currentLocale] || {};
    state.bootstrap.strings = {
      ...englishStrings,
      ...localizedStringsForLocale,
    };
    const strings = getStrings();
    rootDocument.documentElement.lang = state.currentLocale;
    rootDocument.title = `${strings.title || 'YumeShelf'} ${strings.installer_shell_brand || 'Installer'}`;

    setText('path-title', strings.installer_shell_path_title || 'Choose where YumeShelf lives');
    setText(
      'path-note',
      strings.installer_shell_path_notice || 'Will not affect your game folder path.'
    );
    setText(
      'delete-setup-label',
      strings.installer_shell_delete_setup || 'Remove this setup file after YumeShelf launches'
    );
    setText('path-cancel', strings.installer_shell_cancel || 'Cancel');
    setText('path-install', strings.installer_shell_install || 'Install');

    const pathDisplay = rootDocument.getElementById('path-display');
    if (pathDisplay) {
      pathDisplay.textContent =
        state.currentPath ||
        (strings.installer_shell_path_missing || 'Choose a folder to continue.');
    }

    updateLanguageStrip();
    syncErrorBanner();
    syncInteractiveControls();
  }

  async function changePath(): Promise<void> {
    if (pickingDir || state.submitting) return;
    state.errorMessage = null;
    syncErrorBanner();
    pickingDir = true;
    syncInteractiveControls();
    const startCancelSeq = cancelSeq;
    try {
      const result = await api.pickInstallDir(
        state.currentPath || state.bootstrap.defaultInstallDir
      );
      if (!state.submitting && cancelSeq === startCancelSeq && !result?.canceled && result?.path) {
        state.currentPath = result.path;
        render();
      }
    } catch (error) {
      if (!state.submitting && cancelSeq === startCancelSeq && state.errorMessage === null) {
        state.errorMessage = INSTALLER_ERROR_MESSAGES.pickDir;
        syncErrorBanner();
      }
      console.error('[INSTALLER-SHELL][RENDERER] failed to pick install dir:', {
        errorChain: extractSanitizedCauseChain(error),
      });
    } finally {
      pickingDir = false;
      syncInteractiveControls();
    }
  }

  async function cancelInstall(): Promise<void> {
    if (state.submitting) return;
    cancelSeq += 1;
    state.errorMessage = null;
    syncErrorBanner();
    state.submitting = true;
    syncInteractiveControls();
    try {
      await api.cancel();
    } catch (error) {
      state.submitting = false;
      state.errorMessage = INSTALLER_ERROR_MESSAGES.cancel;
      syncErrorBanner();
      syncInteractiveControls();
      console.error('[INSTALLER-SHELL][RENDERER] failed to cancel install:', {
        errorChain: extractSanitizedCauseChain(error),
      });
    }
  }

  async function submitInstall(): Promise<void> {
    if (state.submitting || pickingDir) return;
    state.errorMessage = null;
    syncErrorBanner();
    if (!state.currentPath) {
      const startCancelSeq = cancelSeq;
      await changePath();
      if (state.submitting || cancelSeq !== startCancelSeq || !state.currentPath) return;
    }
    state.submitting = true;
    syncInteractiveControls();
    try {
      await api.submit({
        deleteSetupFile: readDeleteSetupChecked(),
        installDir: state.currentPath,
        locale: state.currentLocale,
      });
    } catch (error) {
      state.submitting = false;
      state.errorMessage = INSTALLER_ERROR_MESSAGES.submit;
      syncErrorBanner();
      syncInteractiveControls();
      console.error('[INSTALLER-SHELL][RENDERER] failed to submit install:', {
        errorChain: extractSanitizedCauseChain(error),
      });
    }
  }

  const pathDisplay = rootDocument.getElementById('path-display');
  if (pathDisplay) {
    pathDisplay.onclick = () => {
      void changePath();
    };
  }
  const cancelBtn = rootDocument.getElementById('path-cancel');
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      void cancelInstall();
    };
  }
  const installBtn = rootDocument.getElementById('path-install');
  if (installBtn) {
    installBtn.onclick = () => {
      void submitInstall();
    };
  }

  render();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (window.installerShellAPI) {
    void bootstrapInstallerShellRenderer(document, window.installerShellAPI).catch(
      (error: unknown) => {
        console.error('[INSTALLER-SHELL][RENDERER] bootstrap failed:', {
          errorChain: extractSanitizedCauseChain(error),
        });
      }
    );
  } else {
    const errorEl = document.getElementById('installer-error');
    if (errorEl) {
      errorEl.textContent = INSTALLER_ERROR_MESSAGES.bootstrap;
      errorEl.hidden = false;
    }
    document.getElementById('path-display')?.setAttribute('aria-disabled', 'true');
    document.getElementById('path-install')?.setAttribute('aria-disabled', 'true');
    document.getElementById('path-cancel')?.setAttribute('aria-disabled', 'true');
    console.error('[INSTALLER-SHELL][RENDERER] bootstrap failed:', {
      errorChain: extractSanitizedCauseChain(
        new Error('Installer preload API is unavailable')
      ),
    });
  }
}
