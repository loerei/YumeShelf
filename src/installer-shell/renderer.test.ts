import * as fs from 'node:fs';
import * as path from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  InstallerShellAPI,
  InstallerShellActionResult,
  InstallerShellBootstrap,
  PickInstallDirResult,
} from './handshake';
import { bootstrapInstallerShellRenderer } from './renderer';

const INSTALLER_SHELL_DIR = __dirname;
const INDEX_HTML_PATH = path.join(INSTALLER_SHELL_DIR, 'index.html');
const RENDERER_TS_PATH = path.join(INSTALLER_SHELL_DIR, 'renderer.ts');

interface Deferred<T> {
  promise: Promise<T>;
  reject(reason?: unknown): void;
  resolve(value: T | PromiseLike<T>): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createBootstrapFixture(
  overrides: Partial<InstallerShellBootstrap> = {}
): InstallerShellBootstrap {
  const enStrings: Record<string, string> = {
    title: 'YumeShelf',
    installer_shell_brand: 'Installer',
    installer_shell_path_title: 'Choose where YumeShelf lives',
    installer_shell_path_notice: 'Will not affect your game folder path.',
    installer_shell_delete_setup: 'Remove this setup file after YumeShelf launches',
    installer_shell_cancel: 'Cancel',
    installer_shell_install: 'Install',
    installer_shell_path_missing: 'Choose a folder to continue.',
  };
  const jaStrings: Record<string, string> = {
    title: 'YumeShelf',
    installer_shell_brand: 'インストーラー',
    installer_shell_path_title: 'YumeShelfのインストール先を選択',
    installer_shell_path_notice: 'ゲームフォルダには影響しません。',
    installer_shell_delete_setup: '起動後にセットアップファイルを削除する',
    installer_shell_cancel: 'キャンセル',
    installer_shell_install: 'インストール',
    installer_shell_path_missing: '続行するにはフォルダを選択してください。',
  };

  return {
    defaultInstallDir: 'C:\\Program Files\\YumeShelf',
    installerPath: 'C:\\Temp\\YumeShelf-Setup.exe',
    localeCode: 'en',
    localeMaps: {
      en: enStrings,
      ja: jaStrings,
    },
    localeOptions: [
      { code: 'en', englishName: 'English', nativeName: 'English' },
      { code: 'ja', englishName: 'Japanese', nativeName: '日本語' },
    ],
    strings: enStrings,
    systemLocale: 'en-US',
    ...overrides,
  };
}

function createMockApi(overrides: Partial<InstallerShellAPI> = {}): {
  api: InstallerShellAPI;
  cancel: ReturnType<typeof vi.fn<InstallerShellAPI['cancel']>>;
  getBootstrap: ReturnType<typeof vi.fn<InstallerShellAPI['getBootstrap']>>;
  pickInstallDir: ReturnType<typeof vi.fn<InstallerShellAPI['pickInstallDir']>>;
  submit: ReturnType<typeof vi.fn<InstallerShellAPI['submit']>>;
} {
  const getBootstrap = vi.fn<InstallerShellAPI['getBootstrap']>(async () =>
    createBootstrapFixture()
  );
  const pickInstallDir = vi.fn<InstallerShellAPI['pickInstallDir']>(async () => ({
    canceled: true,
    path: '',
  }));
  const submit = vi.fn<InstallerShellAPI['submit']>(async () => ({ ok: true }));
  const cancel = vi.fn<InstallerShellAPI['cancel']>(async () => ({ ok: true }));

  const api: InstallerShellAPI = {
    getBootstrap: overrides.getBootstrap ?? getBootstrap,
    pickInstallDir: overrides.pickInstallDir ?? pickInstallDir,
    submit: overrides.submit ?? submit,
    cancel: overrides.cancel ?? cancel,
  };

  return { api, getBootstrap, pickInstallDir, submit, cancel };
}

function stripExternalResourceTags(html: string): string {
  return html
    .replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

async function withInstallerWindow<T>(
  fn: (win: Window) => Promise<T>,
  options: { preserveStylesheets?: boolean } = {}
): Promise<T> {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const win = new Window({ url: 'file:///installer-shell/index.html' });
  try {
    win.document.documentElement.innerHTML = options.preserveStylesheets
      ? html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      : stripExternalResourceTags(html);
    return await fn(win);
  } finally {
    await win.happyDOM.close();
  }
}

function getButton(win: Window, id: string): HTMLButtonElement {
  const el = win.document.getElementById(id);
  expect(el).not.toBeNull();
  return el as unknown as HTMLButtonElement;
}

function getInput(win: Window, id: string): HTMLInputElement {
  const el = win.document.getElementById(id);
  expect(el).not.toBeNull();
  return el as unknown as HTMLInputElement;
}

function getElement(win: Window, id: string): HTMLElement {
  const el = win.document.getElementById(id);
  expect(el).not.toBeNull();
  return el as unknown as HTMLElement;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('src/installer-shell/renderer.ts static DOM & sink contract', () => {
  it('uses replaceChildren(), forbids dangerous HTML sinks, and references only existing index.html IDs', () => {
    const rendererSource = fs.readFileSync(RENDERER_TS_PATH, 'utf8');
    const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');

    expect(rendererSource).toContain('.replaceChildren(');
    expect(rendererSource).not.toContain('.innerHTML');
    expect(rendererSource).not.toContain('.outerHTML');
    expect(rendererSource).not.toContain('.insertAdjacentHTML(');
    expect(rendererSource).not.toContain('document.write(');

    const referencedIds = new Set(
      [...rendererSource.matchAll(/(?:\.getElementById|setText)\(\s*['"]([^'"]+)['"]/g)].map(
        (match) => match[1]
      )
    );

    expect(referencedIds.size).toBeGreaterThanOrEqual(9);
    expect(referencedIds.has('installer-error')).toBe(true);

    for (const id of referencedIds) {
      expect(indexHtml).toContain(`id="${id}"`);
    }
  });
});

describe('src/installer-shell/index.html CSP3 & inline handler contract', () => {
  it('enforces exact 7-directive CSP3 and contains zero inline scripts, styles, or event handlers', async () => {
    const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const win = new Window({ url: 'file:///installer-shell/index.html' });
    try {
      win.document.documentElement.innerHTML = indexHtml
        .replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi, '')
        .replace(/<script\b[^>]*src=[^>]*>[\s\S]*?<\/script>/gi, '');

      const cspMeta = win.document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      expect(cspMeta).not.toBeNull();

      const cspContent = cspMeta?.getAttribute('content') ?? '';
      expect(cspContent).not.toContain("'unsafe-inline'");
      expect(cspContent).not.toContain("'unsafe-eval'");
      expect(cspContent).not.toContain('*');

      const directives = new Map<string, string>();
      for (const rawDirective of cspContent.split(';')) {
        const trimmed = rawDirective.trim();
        if (!trimmed) continue;
        const firstSpace = trimmed.indexOf(' ');
        expect(firstSpace).toBeGreaterThan(0);
        const name = trimmed.slice(0, firstSpace).trim();
        const value = trimmed.slice(firstSpace + 1).trim();
        directives.set(name, value);
      }

      expect(directives.size).toBe(7);
      expect(directives.get('default-src')).toBe("'none'");
      expect(directives.get('script-src')).toBe("'self'");
      expect(directives.get('style-src')).toBe("'self'");
      expect(directives.get('img-src')).toBe("'self' data:");
      expect(directives.get('font-src')).toBe("'self'");
      expect(directives.get('base-uri')).toBe("'none'");
      expect(directives.get('form-action')).toBe("'none'");

      // Check raw HTML for zero inline <script> without src=, zero <style>, zero style= or on*= attrs
      const scriptTags = [...indexHtml.matchAll(/<script\b([^>]*)>/gi)];
      expect(scriptTags.length).toBeGreaterThan(0);
      for (const [, attrs] of scriptTags) {
        expect(attrs).toMatch(/\bsrc\s*=\s*["'][^"']+["']/i);
      }
      expect(indexHtml).not.toMatch(/<style\b/i);
      expect(indexHtml).not.toMatch(/\sstyle\s*=/i);
      expect(indexHtml).not.toMatch(/\son[a-z]+\s*=/i);
    } finally {
      await win.happyDOM.close();
    }
  });
});

describe('src/installer-shell 4-stylesheet computed cascade regression', () => {
  it('computes expected overrides when theme.css, base.css, settings.css, and styles.css load in order', async () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const win = new Window({ url: 'file:///installer-shell/index.html' });
    try {
      const linkHrefs = [
        ...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi),
      ].map((match) => match[1]);

      expect(linkHrefs).toEqual([
        '../styles/theme.css',
        '../styles/base.css',
        '../styles/settings.css',
        './styles.css',
      ]);

      win.document.documentElement.innerHTML = stripExternalResourceTags(html);

      for (const href of linkHrefs) {
        const cssPath = path.resolve(INSTALLER_SHELL_DIR, href);
        const cssText = fs.readFileSync(cssPath, 'utf8');
        const styleEl = win.document.createElement('style');
        styleEl.textContent = cssText;
        win.document.head.appendChild(styleEl);
      }

      const bodyEl = win.document.querySelector('.installer-shell-body');
      const headerEl = win.document.querySelector('.installer-shell-header');
      const pathDisplayEl = win.document.getElementById('path-display');
      const cancelBtn = win.document.getElementById('path-cancel');
      const installBtn = win.document.getElementById('path-install');
      const errorEl = getElement(win, 'installer-error');

      expect(bodyEl).not.toBeNull();
      expect(headerEl).not.toBeNull();
      expect(pathDisplayEl).not.toBeNull();
      expect(cancelBtn).not.toBeNull();
      expect(installBtn).not.toBeNull();

      const bodyStyle = win.getComputedStyle(bodyEl!);
      expect(bodyStyle.padding).toBe('24px 30px');
      expect(bodyStyle.overflowY).toBe('auto');
      expect(bodyStyle.getPropertyValue('scrollbar-gutter')).toBe('stable');
      expect(bodyStyle.minWidth).toBe('0');

      const headerStyle = win.getComputedStyle(headerEl!);
      expect(headerStyle.flexShrink).toBe('0');

      const pathDisplayStyle = win.getComputedStyle(pathDisplayEl!);
      expect(pathDisplayStyle.minWidth).toBe('0');
      expect(pathDisplayStyle.overflowWrap).toBe('anywhere');

      const cancelStyle = win.getComputedStyle(cancelBtn!);
      expect(cancelStyle.padding).toBe('8px 16px');
      expect(cancelStyle.fontSize).toBe('14px');

      const installStyle = win.getComputedStyle(installBtn!);
      expect(installStyle.padding).toBe('8px 16px');
      expect(installStyle.fontSize).toBe('14px');

      expect(win.getComputedStyle(errorEl as unknown as Parameters<Window['getComputedStyle']>[0]).display).toBe('none');
      errorEl.hidden = false;
      expect(win.getComputedStyle(errorEl as unknown as Parameters<Window['getComputedStyle']>[0]).display).toBe('block');

      for (const control of [cancelBtn!, installBtn!, pathDisplayEl!]) {
        control.setAttribute('aria-disabled', 'true');
        const style = win.getComputedStyle(control);
        expect(style.opacity).toBe('0.5');
        expect(style.cursor).toBe('not-allowed');
        expect(style.pointerEvents).toBe('auto');
      }
    } finally {
      await win.happyDOM.close();
    }
  });
});

describe('bootstrapInstallerShellRenderer runtime behavior', () => {
  it('(i) renders initial idle state, syncs <html lang>, hides #installer-error, and marks controls enabled', async () => {
    await withInstallerWindow(async (win) => {
      const fixture = createBootstrapFixture();
      const { api } = createMockApi({
        getBootstrap: vi.fn(async () => fixture),
      });

      await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

      expect(win.document.documentElement.lang).toBe('en');
      expect(getElement(win, 'path-title').textContent).toBe('Choose where YumeShelf lives');
      expect(getElement(win, 'path-note').textContent).toBe(
        'Will not affect your game folder path.'
      );
      expect(getElement(win, 'delete-setup-label').textContent).toBe(
        'Remove this setup file after YumeShelf launches'
      );
      expect(getButton(win, 'path-cancel').textContent).toBe('Cancel');
      expect(getButton(win, 'path-install').textContent).toBe('Install');
      expect(getButton(win, 'path-display').textContent).toBe('C:\\Program Files\\YumeShelf');

      const errorEl = getElement(win, 'installer-error');
      expect(errorEl.hidden).toBe(true);

      expect(getButton(win, 'path-display').getAttribute('aria-disabled')).toBe('false');
      expect(getButton(win, 'path-cancel').getAttribute('aria-disabled')).toBe('false');
      expect(getButton(win, 'path-install').getAttribute('aria-disabled')).toBe('false');

      const strip = getElement(win, 'language-strip');
      expect(strip.children.length).toBe(fixture.localeOptions.length);
      for (const child of Array.from(strip.children)) {
        expect(child.getAttribute('aria-disabled')).toBe('false');
      }
    });
  });

  it('(ii) switches locale with focus retention, clears #installer-error, and does not steal focus on changePath()', async () => {
    await withInstallerWindow(async (win) => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const fixture = createBootstrapFixture();
      const pickInstallDir = vi
        .fn<InstallerShellAPI['pickInstallDir']>()
        .mockRejectedValueOnce(new Error('Picker failed'))
        .mockResolvedValueOnce({ canceled: false, path: 'D:\\YumeShelf' });
      const { api } = createMockApi({
        getBootstrap: vi.fn(async () => fixture),
        pickInstallDir,
      });

      await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

      // Reveal #installer-error first via a pickInstallDir failure
      const pathDisplay = getButton(win, 'path-display');
      pathDisplay.click();
      await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
      const errorEl = getElement(win, 'installer-error');
      expect(errorEl.hidden).toBe(false);

      // Focus secondary locale button and click it
      const strip = getElement(win, 'language-strip');
      const secondaryBtn = strip.querySelector('[data-locale-code="ja"]') as unknown as HTMLButtonElement;
      expect(secondaryBtn).not.toBeNull();
      secondaryBtn.focus();
      expect(win.document.activeElement).toBe(secondaryBtn);

      secondaryBtn.click();

      expect(strip.children.length).toBe(fixture.localeOptions.length);
      const updatedJaBtn = strip.querySelector('[data-locale-code="ja"]') as unknown as HTMLButtonElement;
      const updatedEnBtn = strip.querySelector('[data-locale-code="en"]') as unknown as HTMLButtonElement;
      expect(updatedJaBtn.classList.contains('active')).toBe(true);
      expect(updatedJaBtn.getAttribute('aria-pressed')).toBe('true');
      expect(updatedEnBtn.classList.contains('active')).toBe(false);
      expect(updatedEnBtn.getAttribute('aria-pressed')).toBe('false');
      expect(win.document.documentElement.lang).toBe('ja');
      expect(getElement(win, 'path-title').textContent).toBe('YumeShelfのインストール先を選択');
      expect(getButton(win, 'path-install').textContent).toBe('インストール');
      expect(getButton(win, 'path-cancel').textContent).toBe('キャンセル');
      expect(win.document.activeElement).toBe(updatedJaBtn);
      expect(win.document.activeElement).not.toBe(win.document.body);
      expect(errorEl.hidden).toBe(true);

      // Calling changePath() when #path-display is focused must not steal focus
      pathDisplay.focus();
      expect(win.document.activeElement).toBe(pathDisplay);
      pathDisplay.click();
      await vi.waitFor(() => expect(pathDisplay.textContent).toBe('D:\\YumeShelf'));
      expect(win.document.activeElement).toBe(pathDisplay);
    });
  });

  it('(iii) sets aria-disabled="true" (native disabled=false) while pickInstallDir is pending and updates path on resolve', async () => {
    await withInstallerWindow(async (win) => {
      const deferredPick = createDeferred<PickInstallDirResult>();
      const pickInstallDir = vi.fn<InstallerShellAPI['pickInstallDir']>(
        () => deferredPick.promise
      );
      const { api } = createMockApi({ pickInstallDir });

      await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

      const pathDisplay = getButton(win, 'path-display');
      const installBtn = getButton(win, 'path-install');
      pathDisplay.click();

      expect(pickInstallDir).toHaveBeenCalledTimes(1);
      expect(pathDisplay.getAttribute('aria-disabled')).toBe('true');
      expect(pathDisplay.disabled).toBe(false);
      expect(installBtn.getAttribute('aria-disabled')).toBe('true');
      expect(installBtn.disabled).toBe(false);

      deferredPick.resolve({ canceled: false, path: 'D:\\Apps\\YumeShelf' });
      await vi.waitFor(() => expect(pathDisplay.textContent).toBe('D:\\Apps\\YumeShelf'));

      expect(pathDisplay.getAttribute('aria-disabled')).toBe('false');
      expect(installBtn.getAttribute('aria-disabled')).toBe('false');
    });
  });

  it('(iv) blocks double-submit and locale changes while submit is pending, retains focus, and latches aria-disabled on resolve', async () => {
    await withInstallerWindow(async (win) => {
      const deferredSubmit = createDeferred<InstallerShellActionResult>();
      const submit = vi.fn<InstallerShellAPI['submit']>(() => deferredSubmit.promise);
      const { api } = createMockApi({ submit });

      await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

      const checkbox = getInput(win, 'delete-setup-checkbox');
      checkbox.checked = false;

      const installBtn = getButton(win, 'path-install');
      const pathDisplay = getButton(win, 'path-display');
      const cancelBtn = getButton(win, 'path-cancel');
      const strip = getElement(win, 'language-strip');

      installBtn.focus();
      installBtn.click();
      installBtn.click();

      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith({
        deleteSetupFile: false,
        installDir: 'C:\\Program Files\\YumeShelf',
        locale: 'en',
      });

      expect(installBtn.getAttribute('aria-disabled')).toBe('true');
      expect(pathDisplay.getAttribute('aria-disabled')).toBe('true');
      expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
      expect(installBtn.disabled).toBe(false);
      expect(pathDisplay.disabled).toBe(false);
      expect(cancelBtn.disabled).toBe(false);
      for (const child of Array.from(strip.children)) {
        expect(child.getAttribute('aria-disabled')).toBe('true');
      }
      expect(win.document.activeElement).toBe(installBtn);

      // Clicking a secondary locale button during pending submit must be ignored
      const jaBtn = strip.querySelector('[data-locale-code="ja"]') as unknown as HTMLButtonElement;
      const enBtn = strip.querySelector('[data-locale-code="en"]') as unknown as HTMLButtonElement;
      jaBtn.click();
      expect(enBtn.classList.contains('active')).toBe(true);
      expect(enBtn.getAttribute('aria-pressed')).toBe('true');
      expect(jaBtn.classList.contains('active')).toBe(false);
      expect(getElement(win, 'path-title').textContent).toBe('Choose where YumeShelf lives');

      deferredSubmit.resolve({ ok: true });
      await flushMacrotask();

      expect(installBtn.getAttribute('aria-disabled')).toBe('true');
      expect(pathDisplay.getAttribute('aria-disabled')).toBe('true');
      expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
    });
  });

  it('(v) isolates per-invocation state across fresh windows and deduplicates double-cancel with terminal latch', async () => {
    // First window latches submitting = true via submit
    await withInstallerWindow(async (win1) => {
      const { api: api1, submit } = createMockApi();
      await bootstrapInstallerShellRenderer(win1.document as unknown as Document, api1);
      getButton(win1, 'path-install').click();
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(getButton(win1, 'path-install').getAttribute('aria-disabled')).toBe('true');
    });

    // Second fresh window must start cleanly with submitting = false
    await withInstallerWindow(async (win2) => {
      const deferredCancel = createDeferred<InstallerShellActionResult>();
      const cancel = vi.fn<InstallerShellAPI['cancel']>(() => deferredCancel.promise);
      const { api: api2 } = createMockApi({ cancel });

      await bootstrapInstallerShellRenderer(win2.document as unknown as Document, api2);

      const cancelBtn = getButton(win2, 'path-cancel');
      expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');

      cancelBtn.click();
      cancelBtn.click();

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
      expect(cancelBtn.disabled).toBe(false);

      deferredCancel.resolve({ ok: true });
      await flushMacrotask();

      expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
    });
  });

  it('(vi) recovers from submit() and symmetric cancel() rejections with sanitized logs, error banner, and clean retry', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // submit() rejection -> retry
      await withInstallerWindow(async (win) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const submit = vi
          .fn<InstallerShellAPI['submit']>()
          .mockRejectedValueOnce(
            new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini')
          )
          .mockResolvedValueOnce({ ok: true });
        const { api } = createMockApi({ submit });

        await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

        const installBtn = getButton(win, 'path-install');
        const errorEl = getElement(win, 'installer-error');

        installBtn.click();
        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        const serializedLog = JSON.stringify(consoleErrorSpy.mock.calls[0]);
        expect(serializedLog).toContain('<USER_DIR>');
        expect(serializedLog).not.toContain('alice');
        expect(installBtn.getAttribute('aria-disabled')).toBe('false');
        expect(errorEl.hidden).toBe(false);
        expect(errorEl.textContent?.length).toBeGreaterThan(0);
        expect(errorEl.textContent).not.toContain('alice');

        installBtn.click();
        expect(errorEl.hidden).toBe(true);
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
        expect(installBtn.getAttribute('aria-disabled')).toBe('true');
      });

      // cancel() symmetric rejection -> retry
      await withInstallerWindow(async (win) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        consoleErrorSpy.mockClear();
        const cancel = vi
          .fn<InstallerShellAPI['cancel']>()
          .mockRejectedValueOnce(
            new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini')
          )
          .mockResolvedValueOnce({ ok: true });
        const { api } = createMockApi({ cancel });

        await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

        const cancelBtn = getButton(win, 'path-cancel');
        const errorEl = getElement(win, 'installer-error');

        cancelBtn.click();
        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        const serializedLog = JSON.stringify(consoleErrorSpy.mock.calls[0]);
        expect(serializedLog).toContain('<USER_DIR>');
        expect(serializedLog).not.toContain('alice');
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');
        expect(errorEl.hidden).toBe(false);
        expect(errorEl.textContent?.length).toBeGreaterThan(0);
        expect(errorEl.textContent).not.toContain('alice');

        cancelBtn.click();
        expect(errorEl.hidden).toBe(true);
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('(vii) handles concurrent changePath() and cancel-during-pick races across resolved and failed cancel()', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // (1) Resolved cancel during pending submitInstall -> changePath()
      await withInstallerWindow(async (win) => {
        const deferredPick = createDeferred<PickInstallDirResult>();
        const pickInstallDir = vi.fn<InstallerShellAPI['pickInstallDir']>(
          () => deferredPick.promise
        );
        const submit = vi.fn<InstallerShellAPI['submit']>(async () => ({ ok: true }));
        const cancel = vi.fn<InstallerShellAPI['cancel']>(async () => ({ ok: true }));
        const { api } = createMockApi({
          getBootstrap: vi.fn(async () => createBootstrapFixture({ defaultInstallDir: '' })),
          pickInstallDir,
          submit,
          cancel,
        });

        await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

        const installBtn = getButton(win, 'path-install');
        const cancelBtn = getButton(win, 'path-cancel');
        const pathDisplay = getButton(win, 'path-display');

        installBtn.click();
        installBtn.click();

        expect(pickInstallDir).toHaveBeenCalledTimes(1);
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');

        cancelBtn.click();
        deferredPick.resolve({ canceled: false, path: 'C:\\Picked' });
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(submit).not.toHaveBeenCalled();
        expect(pathDisplay.textContent).not.toBe('C:\\Picked');
      });

      // (2) Pending pickInstallDir rejects after cancel latches state.submitting = true
      await withInstallerWindow(async (win) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const deferredPick = createDeferred<PickInstallDirResult>();
        const pickInstallDir = vi.fn<InstallerShellAPI['pickInstallDir']>(
          () => deferredPick.promise
        );
        const cancel = vi.fn<InstallerShellAPI['cancel']>(async () => ({ ok: true }));
        const { api } = createMockApi({ pickInstallDir, cancel });

        await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

        const pathDisplay = getButton(win, 'path-display');
        const cancelBtn = getButton(win, 'path-cancel');
        const errorEl = getElement(win, 'installer-error');

        pathDisplay.click();
        cancelBtn.click();
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));

        deferredPick.reject(new Error('Dialog failed at C:\\Users\\alice\\Games'));
        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        expect(errorEl.hidden).toBe(true);
        const serializedLog = JSON.stringify(consoleErrorSpy.mock.calls[0]);
        expect(serializedLog).toContain('<USER_DIR>');
        expect(serializedLog).not.toContain('alice');
      });

      // (3) Failed cancel during pending submitInstall -> changePath (resolve path + fresh recovery)
      await withInstallerWindow(async (win) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        consoleErrorSpy.mockClear();
        const deferredPick1 = createDeferred<PickInstallDirResult>();
        const pickInstallDir = vi
          .fn<InstallerShellAPI['pickInstallDir']>()
          .mockImplementationOnce(() => deferredPick1.promise)
          .mockResolvedValueOnce({ canceled: false, path: 'C:\\FreshPick' });
        const cancel = vi
          .fn<InstallerShellAPI['cancel']>()
          .mockRejectedValueOnce(
            new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini')
          );
        const submit = vi.fn<InstallerShellAPI['submit']>(async () => ({ ok: true }));
        const { api } = createMockApi({
          getBootstrap: vi.fn(async () => createBootstrapFixture({ defaultInstallDir: '' })),
          pickInstallDir,
          cancel,
          submit,
        });

        await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

        const installBtn = getButton(win, 'path-install');
        const cancelBtn = getButton(win, 'path-cancel');
        const pathDisplay = getButton(win, 'path-display');
        const strip = getElement(win, 'language-strip');
        const errorEl = getElement(win, 'installer-error');

        installBtn.click();
        cancelBtn.click();

        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        const serializedLog = JSON.stringify(consoleErrorSpy.mock.calls[0]);
        expect(serializedLog).toContain('<USER_DIR>');
        expect(serializedLog).not.toContain('alice');
        expect(errorEl.hidden).toBe(false);
        expect(errorEl.textContent).toBe('Could not cancel installation. Please try again.');
        expect(errorEl.textContent).not.toContain('alice');

        expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');
        expect(cancelBtn.disabled).toBe(false);
        for (const child of Array.from(strip.children)) {
          expect(child.getAttribute('aria-disabled')).toBe('false');
        }
        expect(pathDisplay.getAttribute('aria-disabled')).toBe('true');
        expect(installBtn.getAttribute('aria-disabled')).toBe('true');

        // Resolve stale pickInstallDir
        deferredPick1.resolve({ canceled: false, path: 'C:\\Picked' });
        await flushMacrotask();

        expect(pathDisplay.getAttribute('aria-disabled')).toBe('false');
        expect(installBtn.getAttribute('aria-disabled')).toBe('false');
        expect(submit).not.toHaveBeenCalled();
        expect(pathDisplay.textContent).not.toBe('C:\\Picked');
        expect(errorEl.textContent).toBe('Could not cancel installation. Please try again.');

        // Trigger fresh #path-install recovery
        installBtn.click();
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
        expect(submit).toHaveBeenCalledWith({
          deleteSetupFile: true,
          installDir: 'C:\\FreshPick',
          locale: 'en',
        });
        expect(pathDisplay.textContent).toBe('C:\\FreshPick');
        expect(errorEl.hidden).toBe(true);
        expect(installBtn.getAttribute('aria-disabled')).toBe('true');
      });

      // (4) Failed cancel + locale switch + stale pickInstallDir rejection (cancelSeq guard)
      await withInstallerWindow(async (win) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        consoleErrorSpy.mockClear();
        const deferredPick = createDeferred<PickInstallDirResult>();
        const pickInstallDir = vi.fn<InstallerShellAPI['pickInstallDir']>(
          () => deferredPick.promise
        );
        const cancel = vi
          .fn<InstallerShellAPI['cancel']>()
          .mockRejectedValueOnce(
            new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini')
          );
        const { api } = createMockApi({ pickInstallDir, cancel });

        await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

        const pathDisplay = getButton(win, 'path-display');
        const installBtn = getButton(win, 'path-install');
        const cancelBtn = getButton(win, 'path-cancel');
        const strip = getElement(win, 'language-strip');
        const errorEl = getElement(win, 'installer-error');

        pathDisplay.click();
        cancelBtn.click();

        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
        await flushMacrotask();
        expect(errorEl.hidden).toBe(false);
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');

        // Switch locale -> clears error banner
        const jaBtn = strip.querySelector('[data-locale-code="ja"]') as unknown as HTMLButtonElement;
        jaBtn.click();
        expect(errorEl.hidden).toBe(true);

        // Stale pickInstallDir rejects -> banner must remain suppressed by cancelSeq guard
        deferredPick.reject(new Error('Dialog failed at C:\\Users\\alice\\Games'));
        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(2));
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        expect(errorEl.hidden).toBe(true);
        expect(pathDisplay.getAttribute('aria-disabled')).toBe('false');
        expect(installBtn.getAttribute('aria-disabled')).toBe('false');
        const secondLog = JSON.stringify(consoleErrorSpy.mock.calls[1]);
        expect(secondLog).toContain('<USER_DIR>');
        expect(secondLog).not.toContain('alice');
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('(viii) recovers from changePath() rejection with sanitized log, error banner, and retry', async () => {
    await withInstallerWindow(async (win) => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const pickInstallDir = vi
        .fn<InstallerShellAPI['pickInstallDir']>()
        .mockRejectedValueOnce(new Error('Dialog failed at C:\\Users\\alice\\Games'))
        .mockResolvedValueOnce({ canceled: false, path: 'C:\\Recovered' });
      const { api } = createMockApi({ pickInstallDir });

      await bootstrapInstallerShellRenderer(win.document as unknown as Document, api);

      const pathDisplayEl = getButton(win, 'path-display');
      const errorEl = getElement(win, 'installer-error');

      pathDisplayEl.click();
      await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));

      const serializedLog = JSON.stringify(consoleErrorSpy.mock.calls[0]);
      expect(serializedLog).toContain('<USER_DIR>');
      expect(serializedLog).not.toContain('alice');
      expect(errorEl.hidden).toBe(false);
      expect(errorEl.textContent?.length).toBeGreaterThan(0);
      expect(errorEl.textContent).not.toContain('alice');
      expect(pathDisplayEl.getAttribute('aria-disabled')).toBe('false');

      pathDisplayEl.click();
      await vi.waitFor(() => {
        expect(errorEl.hidden).toBe(true);
        expect(pathDisplayEl.textContent).toBe('C:\\Recovered');
      });
    });
  });

  it('(ix) handles api.getBootstrap() rejection and fallback api.cancel() rejection recovery', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await withInstallerWindow(async (win) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const deferredCancel1 = createDeferred<InstallerShellActionResult>();
        const cancel = vi
          .fn<InstallerShellAPI['cancel']>()
          .mockImplementationOnce(() => deferredCancel1.promise)
          .mockResolvedValueOnce({ ok: true });
        const { api } = createMockApi({
          getBootstrap: vi.fn(async () => {
            throw new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini');
          }),
          cancel,
        });

        await expect(
          bootstrapInstallerShellRenderer(win.document as unknown as Document, api)
        ).rejects.toThrow('EACCES');

        const errorEl = getElement(win, 'installer-error');
        const pathDisplay = getButton(win, 'path-display');
        const installBtn = getButton(win, 'path-install');
        const cancelBtn = getButton(win, 'path-cancel');

        expect(errorEl.hidden).toBe(false);
        expect(errorEl.textContent).not.toContain('alice');
        expect(pathDisplay.getAttribute('aria-disabled')).toBe('true');
        expect(installBtn.getAttribute('aria-disabled')).toBe('true');
        expect(cancelBtn.textContent?.trim().length).toBeGreaterThan(0);
        expect(installBtn.textContent?.trim().length).toBeGreaterThan(0);

        // Click #path-cancel twice while pending -> only 1 call
        cancelBtn.click();
        cancelBtn.click();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
        expect(cancelBtn.disabled).toBe(false);

        // Reject first cancel
        deferredCancel1.reject(
          new Error('EACCES: C:\\Users\\alice\\AppData\\Local\\Temp\\handshake.ini')
        );
        await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalledTimes(1));
        await flushMacrotask();

        expect(unhandledRejections).toHaveLength(0);
        expect(consoleErrorSpy.mock.calls[0][0]).toBe(
          '[INSTALLER-SHELL][RENDERER] failed to cancel install after bootstrap error:'
        );
        const serializedPayload = JSON.stringify(consoleErrorSpy.mock.calls[0][1]);
        expect(serializedPayload).toContain('<USER_DIR>');
        expect(serializedPayload).not.toContain('alice');
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('false');
        expect(errorEl.hidden).toBe(false);
        expect(errorEl.textContent).toBe('Could not cancel installation. Please try again.');
        expect(errorEl.textContent).not.toContain('alice');

        // Retry cancel -> resolves and latches aria-disabled="true"
        cancelBtn.click();
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
        await flushMacrotask();
        expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
