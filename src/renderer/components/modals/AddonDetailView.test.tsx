import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { AddonManifest, GameAddonConfig, InstalledAddonRecord } from '@yumeshelf/addons';
import type {
  AddonCatalogIpcResult,
  AddonInstallProgressEvent,
  ElectronAPI,
  GameAddonCompatibilityIpcEntry,
} from '../../../shared/types/ipc';
import enLocale from '../../../locales/builtins/en.json';
import { LibraryStateProvider } from '../../context/LibraryStateContext';
import type { LocaleStrings } from '../../i18n/locale-strings';
import { OverlayProvider } from '../../providers/OverlayProvider';
import { createUiRuntimeState } from '../../state/ui-runtime-state';
import { AddonDetailView } from './AddonDetailView';
import { AddonsManagerModal } from './AddonsManagerModal';

type DetailTestElectronAPI = Pick<
  ElectronAPI,
  | 'getAppVersion'
  | 'openExternalUrl'
  | 'listAddonCatalog'
  | 'listInstalledAddons'
  | 'listAddonsForGame'
  | 'installAddon'
  | 'uninstallAddon'
  | 'setAddonPinned'
  | 'setAddonAutoUpdate'
  | 'pickAddonExternalExecutable'
  | 'clearAddonExternalExecutable'
  | 'setGameAddonConfig'
  | 'getAddonDoc'
  | 'onAddonInstallProgress'
  | 'listSentAddonRequests'
>;

const STRINGS = enLocale.strings as unknown as LocaleStrings;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeManifest(overrides: Partial<AddonManifest> = {}): AddonManifest {
  return {
    manifestVersion: 1,
    id: 'addon-alpha',
    name: 'Alpha Translator',
    version: '1.2.0',
    author: 'Alice',
    description: 'Translates Unity games.',
    engineCompatibility: ['Unity'],
    category: 'translation',
    strategy: 'launch-args',
    readmeUrl: 'https://example.com/alpha/README.md',
    configSchema: [
      { key: 'targetLang', type: 'select', label: 'Target Language', options: ['en', 'ja', 'zh'], default: 'en' },
      { key: 'timeoutMs', type: 'number', label: 'Timeout (ms)', default: 3000 },
      { key: 'enableCache', type: 'boolean', label: 'Enable Cache', default: true },
      { key: 'customTag', type: 'string', label: 'Custom Tag', default: '' },
    ],
    ...overrides,
  } as AddonManifest;
}

function makeInstalled(overrides: Partial<InstalledAddonRecord> = {}): InstalledAddonRecord {
  const manifest = overrides.manifest ?? makeManifest({ id: overrides.id ?? 'addon-alpha' });
  return {
    id: manifest.id,
    version: '1.0.0',
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    manifest,
    ...overrides,
  };
}

describe('AddonDetailView & AddonSettingsForm', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces CSP-safe icon filtering (png/jpeg/webp only) and readmeUrl scheme validation (http/https only)', async () => {
    const openExternalUrl = vi.fn(async () => ({ ok: true }));
    const getAddonDoc = vi.fn(async () => '# Hello\n\nOpen [docs](https://example.com/doc).');
    const api: Pick<ElectronAPI, 'openExternalUrl' | 'getAddonDoc'> = {
      openExternalUrl,
      getAddonDoc,
    };

    const validPng = 'data:image/png;base64,iVBORw0KGgo=';
    const { rerender } = render(
      <AddonDetailView
        addonId="addon-alpha"
        catalogManifest={makeManifest({ readmeUrl: 'https://example.com/readme' })}
        iconDataUrl={validPng}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    const iconWrap = screen.getByTestId('addon-detail-icon');
    expect(iconWrap.querySelector('img')).toHaveAttribute('src', validPng);

    const readmeLink = screen.getByTestId('addon-detail-readme-link');
    expect(readmeLink).toHaveAttribute('href', 'https://example.com/readme');
    fireEvent.click(readmeLink);
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/readme');

    // Reject data:image/svg+xml and remote https: icon URLs -> fall back to inline SVG
    for (const badIcon of [
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'https://evil.example.com/icon.png',
    ]) {
      rerender(
        <AddonDetailView
          addonId="addon-alpha"
          catalogManifest={makeManifest({ readmeUrl: 'javascript:alert(1)' })}
          iconDataUrl={badIcon}
          appVersion="2.10.0"
          electronAPI={api}
          strings={STRINGS}
          onInstall={vi.fn(async () => null)}
          onUninstall={vi.fn(async () => true)}
          onTogglePin={vi.fn(async () => true)}
          onToggleAutoUpdate={vi.fn(async () => true)}
          onSaveSettings={vi.fn(async () => true)}
        />
      );
      expect(screen.getByTestId('addon-detail-icon').querySelector('img')).toBeNull();
      expect(screen.getByTestId('addon-detail-icon').querySelector('svg')).toBeInTheDocument();
      expect(screen.queryByTestId('addon-detail-readme-link')).toBeNull();
    }

    // Also verify file: and data: readmeUrl schemes are omitted
    for (const badUrl of ['file:///etc/passwd', 'data:text/html,hi']) {
      rerender(
        <AddonDetailView
          addonId="addon-alpha"
          catalogManifest={makeManifest({ readmeUrl: badUrl })}
          appVersion="2.10.0"
          electronAPI={api}
          strings={STRINGS}
          onInstall={vi.fn(async () => null)}
          onUninstall={vi.fn(async () => true)}
          onTogglePin={vi.fn(async () => true)}
          onToggleAutoUpdate={vi.fn(async () => true)}
          onSaveSettings={vi.fn(async () => true)}
        />
      );
      expect(screen.queryByTestId('addon-detail-readme-link')).toBeNull();
    }
  });

  it('renders clickable https: links for title (repositoryUrl) and author (authorUrl), falls back to catalogManifest, and rejects unsafe schemes', () => {
    const openExternalUrl = vi.fn(async () => ({ ok: true }));
    const api: Pick<ElectronAPI, 'openExternalUrl' | 'getAddonDoc'> = {
      openExternalUrl,
      getAddonDoc: vi.fn(async () => null),
    };

    const { rerender } = render(
      <AddonDetailView
        addonId="addon-alpha"
        installedRecord={makeInstalled({ manifest: makeManifest({ author: 'loerei' }) })}
        catalogManifest={makeManifest({
          author: 'loerei',
          authorUrl: 'https://github.com/loerei',
          repositoryUrl: 'https://github.com/yumeshelf/addon-background-win32',
        })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    const repoLink = screen.getByTestId('addon-detail-repo-link');
    expect(repoLink).toHaveAttribute('href', 'https://github.com/yumeshelf/addon-background-win32');
    expect(repoLink).toHaveTextContent('Alpha Translator');
    fireEvent.click(repoLink);
    expect(openExternalUrl).toHaveBeenCalledWith(
      'https://github.com/yumeshelf/addon-background-win32'
    );

    const authorLink = screen.getByTestId('addon-detail-author-link');
    expect(authorLink).toHaveAttribute('href', 'https://github.com/loerei');
    expect(authorLink).toHaveTextContent('by loerei');
    fireEvent.click(authorLink);
    expect(openExternalUrl).toHaveBeenCalledWith('https://github.com/loerei');

    expect(screen.getByTestId('addon-detail-description')).toHaveTextContent(
      'Translates Unity games.'
    );
    const readmeLink = screen.getByTestId('addon-detail-readme-link');
    expect(readmeLink.closest('.addons-row-header')).not.toBeNull();

    // Non-https and unsafe schemes fall back to plain spans without links
    for (const badUrl of [
      'http://github.com/loerei',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,hi',
    ]) {
      rerender(
        <AddonDetailView
          addonId="addon-alpha"
          catalogManifest={makeManifest({
            author: 'loerei',
            authorUrl: badUrl,
            repositoryUrl: badUrl,
          })}
          appVersion="2.10.0"
          electronAPI={api}
          strings={STRINGS}
          onInstall={vi.fn(async () => null)}
          onUninstall={vi.fn(async () => true)}
          onTogglePin={vi.fn(async () => true)}
          onToggleAutoUpdate={vi.fn(async () => true)}
          onSaveSettings={vi.fn(async () => true)}
        />
      );
      expect(screen.queryByTestId('addon-detail-repo-link')).toBeNull();
      expect(screen.queryByTestId('addon-detail-author-link')).toBeNull();
      expect(screen.getByText('Alpha Translator')).toBeInTheDocument();
      expect(screen.getByText('by loerei')).toBeInTheDocument();
    }
  });

  it('guards against out-of-order getAddonDoc responses, logs sanitized console.error on rejection, and retains focus on Retry with aria-disabled', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const docADeferred = createDeferred<string | null>();
    const docBDeferred = createDeferred<string | null>();
    const retryDeferred = createDeferred<string | null>();

    let callNum = 0;
    const api: Pick<ElectronAPI, 'getAddonDoc' | 'openExternalUrl'> = {
      openExternalUrl: vi.fn(async () => ({ ok: true })),
      getAddonDoc: vi.fn((addonId: string) => {
        callNum += 1;
        if (addonId === 'addon-a') return docADeferred.promise;
        if (callNum === 2) return docBDeferred.promise;
        return retryDeferred.promise;
      }),
    };

    const { rerender } = render(
      <AddonDetailView
        addonId="addon-a"
        catalogManifest={makeManifest({ id: 'addon-a', name: 'Addon A' })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    // Switch to Add-on B before Add-on A resolves
    rerender(
      <AddonDetailView
        addonId="addon-b"
        catalogManifest={makeManifest({ id: 'addon-b', name: 'Addon B' })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    // Resolve B first, then stale A -> B content must remain rendered
    await act(async () => {
      docBDeferred.resolve('# Addon B Docs');
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Addon B Docs' })).toBeInTheDocument();

    await act(async () => {
      docADeferred.resolve('# Stale Addon A Docs');
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Addon B Docs' })).toBeInTheDocument();
    expect(screen.queryByText('Stale Addon A Docs')).toBeNull();

    // Switch to Changelog tab -> reject with home-directory path -> verify sanitized console.error & Retry focus retention
    const changelogErrDeferred = createDeferred<string | null>();
    (api.getAddonDoc as ReturnType<typeof vi.fn>).mockImplementationOnce(() => changelogErrDeferred.promise);
    fireEvent.click(screen.getByRole('tab', { name: 'Changelog' }));

    await act(async () => {
      changelogErrDeferred.reject(
        new Error('ENOENT reading C:\\Users\\alice\\addons\\addon-b\\CHANGELOG.md')
      );
      await Promise.resolve();
    });

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[AddonDetailView] Failed to load addon doc:',
      expect.objectContaining({
        addonId: 'addon-b',
        docType: 'changelog',
        error: expect.stringContaining('<USER_DIR>'),
      })
    );
    const errMeta = consoleErrorSpy.mock.calls[0]?.[1] as { error?: string };
    expect(errMeta.error).not.toContain('alice');

    const retryBtn = within(screen.getByTestId('addon-doc-error')).getByRole('button', {
      name: 'Retry',
    });
    retryBtn.focus();
    expect(document.activeElement).toBe(retryBtn);

    fireEvent.click(retryBtn);
    expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(retryBtn);

    // Duplicate click while retrying is ignored
    const callsBeforeDup = (api.getAddonDoc as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(retryBtn);
    expect((api.getAddonDoc as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeDup);

    await act(async () => {
      retryDeferred.resolve('# Changelog v1.2.0');
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Changelog v1.2.0' })).toBeInTheDocument();
  });

  it('verifies bidirectional Form <-> Raw JSON sync, enabled preservation, empty gameKey state, IME guards, Save Settings aria-disabled focus retention, and invalid/unsafe Raw JSON rejection', async () => {
    const store = createUiRuntimeState();
    store.setAllGames([
      {
        gameKey: 'game-unity-1',
        gameId: '100',
        name: 'Unity Game',
        engine: 'Unity',
        addons: [{ addonId: 'addon-alpha', enabled: true, settings: { targetLang: 'en' } }],
      },
    ]);

    const saveDeferred = createDeferred<GameAddonConfig[]>();
    let progressCb: ((ev: AddonInstallProgressEvent) => void) | null = null;
    const installDeferred = createDeferred<InstalledAddonRecord>();

    const alphaRecord = makeInstalled({
      id: 'addon-alpha',
      version: '1.0.0',
      pinned: false,
      autoUpdate: true,
      manifest: makeManifest({ id: 'addon-alpha', version: '1.0.0' }),
    });
    const catalog: AddonCatalogIpcResult = {
      addons: [makeManifest({ id: 'addon-alpha', version: '1.2.0' })],
      lastSyncedAt: '2026-06-01T00:00:00.000Z',
      offline: false,
    };

    const api: DetailTestElectronAPI = {
      getAppVersion: vi.fn(async () => '2.10.0'),
      openExternalUrl: vi.fn(async () => ({ ok: true })),
      listAddonCatalog: vi.fn(async () => catalog),
      listInstalledAddons: vi.fn(async () => [alphaRecord]),
      listAddonsForGame: vi.fn(async (): Promise<GameAddonCompatibilityIpcEntry[]> => [
        { record: alphaRecord, compatibility: 'exact' },
      ]),
      installAddon: vi.fn(() => installDeferred.promise),
      uninstallAddon: vi.fn(async () => ({ ok: true as const })),
      setAddonPinned: vi.fn(async (_id, pinned) => [{ ...alphaRecord, pinned }]),
      setAddonAutoUpdate: vi.fn(async (_id, autoUpdate) => [{ ...alphaRecord, autoUpdate }]),
      pickAddonExternalExecutable: vi.fn(async () => ({ cancelled: true as const })),
      clearAddonExternalExecutable: vi.fn(async () => [alphaRecord]),
      setGameAddonConfig: vi.fn(() => saveDeferred.promise),
      getAddonDoc: vi.fn(async () => '# Alpha Docs'),
      onAddonInstallProgress: vi.fn((cb) => {
        progressCb = cb;
        return () => {
          progressCb = null;
        };
      }),
      listSentAddonRequests: vi.fn(async () => []),
    };

    // First verify empty gameKey renders disabled/empty-context state in Settings
    const { unmount } = render(
      <AddonDetailView
        addonId="addon-alpha"
        catalogManifest={makeManifest()}
        installedRecord={alphaRecord}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByTestId('addon-settings-no-game')).toHaveTextContent(
      'Select a game first to configure per-game add-on settings.'
    );
    unmount();

    // Now mount full AddonsManagerModal with gameKey to verify end-to-end Detail + Settings + Header controls
    render(
      <LibraryStateProvider store={store}>
        <OverlayProvider>
          <AddonsManagerModal
            isOpen
            gameKey="game-unity-1"
            initialTab="game"
            onClose={vi.fn()}
            electronAPI={api}
          />
        </OverlayProvider>
      </LibraryStateProvider>
    );

    const row = await screen.findByTestId('game-addon-row-addon-alpha');
    fireEvent.click(within(row).getByText('Alpha Translator'));
    const detailView = screen.getByTestId('addons-detail-tab-view');

    // Header Pin & Auto Update IPC payloads
    const pinBtn = within(detailView).getByRole('button', {
      name: 'Pin Alpha Translator to quick menu',
    });
    await act(async () => {
      fireEvent.click(pinBtn);
      await Promise.resolve();
    });
    expect(api.setAddonPinned).toHaveBeenCalledWith('addon-alpha', true);

    const autoUpdateCheckbox = within(detailView).getByRole('checkbox', {
      name: 'Auto-update Alpha Translator',
    });
    await act(async () => {
      fireEvent.click(autoUpdateCheckbox);
      await Promise.resolve();
    });
    expect(api.setAddonAutoUpdate).toHaveBeenCalledWith('addon-alpha', false);

    // Header Update button: aria-disabled focus retention + quantitative 0-100% progress
    const updateBtn = within(detailView).getByRole('button', { name: 'Update' });
    updateBtn.focus();
    fireEvent.click(updateBtn);
    expect(updateBtn).toHaveAttribute('aria-disabled', 'true');
    expect((updateBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(updateBtn);
    fireEvent.click(updateBtn);
    expect(api.installAddon).toHaveBeenCalledTimes(1);

    act(() => {
      progressCb?.({
        addonId: 'addon-alpha',
        version: '1.2.0',
        status: 'downloading',
        downloadedBytes: 750,
        totalBytes: 1000,
        percent: 75,
      });
    });
    const progressBar = within(detailView).getByRole('progressbar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '75');
    expect(within(detailView).getByText('75%')).toBeInTheDocument();
    const detailHeader = detailView.querySelector('.addons-detail-header');
    expect(detailHeader).not.toBeNull();
    expect(detailHeader?.contains(progressBar)).toBe(false);
    expect(
      Boolean(
        progressBar.compareDocumentPosition(detailHeader as Node) &
          Node.DOCUMENT_POSITION_FOLLOWING
      )
    ).toBe(true);

    await act(async () => {
      installDeferred.resolve(makeInstalled({ id: 'addon-alpha', version: '1.2.0' }));
      await Promise.resolve();
    });

    // Switch to Settings sub-tab
    fireEvent.click(within(detailView).getByRole('tab', { name: 'Settings' }));
    const langSelect = within(detailView).getByLabelText('Target Language') as HTMLSelectElement;
    const tagInput = within(detailView).getByLabelText('Custom Tag') as HTMLInputElement;

    // IME guard on text input: Enter/Escape while composing must not submit/dismiss
    fireEvent.compositionStart(tagInput);
    fireEvent.keyDown(tagInput, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(tagInput, { key: 'Escape', keyCode: 229 });
    expect(api.setGameAddonConfig).not.toHaveBeenCalled();
    fireEvent.compositionEnd(tagInput);

    // Edit Form -> switch to Raw JSON -> verify sync
    fireEvent.change(langSelect, { target: { value: 'ja' } });
    fireEvent.change(tagInput, { target: { value: 'vn-tag' } });

    const rawJsonToggle = within(detailView).getByRole('button', { name: 'Raw JSON' });
    fireEvent.click(rawJsonToggle);
    const jsonTextarea = within(detailView).getByTestId(
      'addon-settings-raw-json-input'
    ) as HTMLTextAreaElement;
    expect(JSON.parse(jsonTextarea.value)).toEqual(
      expect.objectContaining({ targetLang: 'ja', customTag: 'vn-tag' })
    );

    // Invalid JSON, __proto__, constructor, prototype, 1e309/Infinity, schema-violating value must be rejected
    // without invoking persistence IPC and without evicting focus to document.body
    const saveBtn = within(detailView).getByRole('button', { name: 'Save Settings' });
    const invalidPayloads = [
      '{not-json',
      '[]',
      '{"__proto__": "polluted"}',
      '{"constructor": "bad"}',
      '{"prototype": "bad"}',
      '{"timeoutMs": 1e309}',
      '{"targetLang": "invalid-option"}',
      '{"enableCache": "not-a-bool"}',
    ];
    for (const badJson of invalidPayloads) {
      fireEvent.change(jsonTextarea, { target: { value: badJson } });
      saveBtn.focus();
      fireEvent.click(saveBtn);
      expect(within(detailView).getByTestId('addon-settings-validation-error')).toBeInTheDocument();
      expect(api.setGameAddonConfig).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(saveBtn);
    }

    // Valid Raw JSON edit -> sync back to Form -> verify Form reflects Raw JSON edit
    fireEvent.change(jsonTextarea, {
      target: {
        value: JSON.stringify({
          targetLang: 'zh',
          timeoutMs: 5000,
          enableCache: false,
          customTag: 'from-json',
        }),
      },
    });
    fireEvent.click(rawJsonToggle);
    expect((within(detailView).getByLabelText('Target Language') as HTMLSelectElement).value).toBe('zh');
    expect((within(detailView).getByLabelText('Custom Tag') as HTMLInputElement).value).toBe('from-json');

    // Save Settings retains aria-disabled focus while pending and preserves existing.enabled === true
    saveBtn.focus();
    fireEvent.click(saveBtn);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(saveBtn);
    fireEvent.click(saveBtn);
    expect(api.setGameAddonConfig).toHaveBeenCalledTimes(1);
    expect(api.setGameAddonConfig).toHaveBeenCalledWith('game-unity-1', {
      addonId: 'addon-alpha',
      enabled: true,
      settings: {
        targetLang: 'zh',
        timeoutMs: 5000,
        enableCache: false,
        customTag: 'from-json',
      },
    });

    await act(async () => {
      saveDeferred.resolve([
        {
          addonId: 'addon-alpha',
          enabled: true,
          settings: {
            targetLang: 'zh',
            timeoutMs: 5000,
            enableCache: false,
            customTag: 'from-json',
          },
        },
      ]);
      await Promise.resolve();
    });
    expect(saveBtn).toHaveAttribute('aria-disabled', 'false');
  });

  it('remounts AddonCredentialsSection cleanly on addonId switch (clearing drafts) and discards late status promises from prior addonId', async () => {
    const statusA = createDeferred<{
      persistenceMode: 'os-keychain' | 'session-memory';
      configured: Record<string, boolean>;
    }>();
    const statusB = createDeferred<{
      persistenceMode: 'os-keychain' | 'session-memory';
      configured: Record<string, boolean>;
    }>();

    const getAddonCredentialsStatus = vi.fn((id: string) =>
      id === 'addon-a' ? statusA.promise : statusB.promise
    );

    const manifestA = makeManifest({
      id: 'addon-a',
      name: 'Addon A',
      credentialsSchema: [{ key: 'apiKey', label: 'API Key', required: true }],
    });
    const manifestB = makeManifest({
      id: 'addon-b',
      name: 'Addon B',
      credentialsSchema: [{ key: 'apiKey', label: 'API Key', required: true }],
    });

    const api: Partial<ElectronAPI> = {
      getAddonDoc: vi.fn(async () => null),
      getAddonCredentialsStatus,
    };

    const { rerender } = render(
      <AddonDetailView
        addonId="addon-a"
        initialSubTab="settings"
        catalogManifest={manifestA}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    // Resolve A first so we can type a draft password for A, then re-verify with another pending fetch or switch
    await act(async () => {
      statusA.resolve({
        persistenceMode: 'session-memory',
        configured: { apiKey: true },
      });
      await Promise.resolve();
    });

    const inputA = screen.getByTestId('addon-credential-input-apiKey') as HTMLInputElement;
    fireEvent.change(inputA, { target: { value: 'draft-for-a' } });
    expect(inputA.value).toBe('draft-for-a');

    // Now test late-resolving promise for addon-a2 when switching to addon-b
    const lateStatusA2 = createDeferred<{
      persistenceMode: 'os-keychain' | 'session-memory';
      configured: Record<string, boolean>;
    }>();
    getAddonCredentialsStatus.mockImplementation((id: string) =>
      id === 'addon-a2' ? lateStatusA2.promise : statusB.promise
    );

    rerender(
      <AddonDetailView
        addonId="addon-a2"
        initialSubTab="settings"
        catalogManifest={makeManifest({
          id: 'addon-a2',
          name: 'Addon A2',
          credentialsSchema: [{ key: 'apiKey', label: 'API Key', required: true }],
        })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    // Immediately switch to addon-b before addon-a2 resolves
    rerender(
      <AddonDetailView
        addonId="addon-b"
        initialSubTab="settings"
        catalogManifest={manifestB}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    await act(async () => {
      statusB.resolve({
        persistenceMode: 'os-keychain',
        configured: { apiKey: false },
      });
      await Promise.resolve();
    });

    // Draft password was cleared by key={addonId} remount
    const inputB = screen.getByTestId('addon-credential-input-apiKey') as HTMLInputElement;
    expect(inputB.value).toBe('');
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );

    // Late resolution of addon-a2 must NOT overwrite addon-b state
    await act(async () => {
      lateStatusA2.resolve({
        persistenceMode: 'session-memory',
        configured: { apiKey: true },
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );
    expect(screen.getByTestId('addon-credentials-persistence-badge')).toHaveTextContent(
      'OS Keychain'
    );
  });

  it('loads and renders License sub-tab via getAddonDoc("license") and shows empty state when absent', async () => {
    const getAddonDoc = vi.fn(
      async (_addonId: string, docType: string): Promise<string | null> =>
        docType === 'license' ? 'MIT License\n\nPermission is hereby granted.' : '# Readme'
    );
    const api: Pick<ElectronAPI, 'getAddonDoc' | 'openExternalUrl'> = {
      getAddonDoc,
      openExternalUrl: vi.fn(async () => ({ ok: true })),
    };

    const { rerender } = render(
      <AddonDetailView
        addonId="addon-alpha"
        catalogManifest={makeManifest()}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    const licenseTab = screen.getByRole('tab', { name: 'License' });
    await act(async () => {
      fireEvent.click(licenseTab);
      await Promise.resolve();
    });

    expect(getAddonDoc).toHaveBeenCalledWith('addon-alpha', 'license');
    const licensePane = screen.getByTestId('addon-doc-license');
    expect(licensePane).toHaveTextContent('MIT License');
    expect(licensePane).toHaveTextContent('Permission is hereby granted.');

    getAddonDoc.mockResolvedValueOnce(null);
    rerender(
      <AddonDetailView
        addonId="addon-beta"
        catalogManifest={makeManifest({ id: 'addon-beta', name: 'Beta' })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('addon-doc-license')).toHaveTextContent(
      'No license available for this add-on.'
    );
  });

  it('renders externalExecutable binding section with 260-char truncation + title, aria-disabled pending guard, and Clear -> Browse focus handoff', async () => {
    const api: Pick<ElectronAPI, 'getAddonDoc' | 'openExternalUrl'> = {
      getAddonDoc: vi.fn(async () => '# Readme'),
      openExternalUrl: vi.fn(async () => ({ ok: true })),
    };

    const extManifest = makeManifest({
      id: 'luna-ext',
      name: 'LunaTranslator',
      strategy: 'companion',
      externalExecutable: {
        label: 'LunaTranslator Executable',
        description: 'Select your local LunaTranslator.exe binary.',
        allowedFileNames: ['LunaTranslator.exe'],
        required: true,
      },
    });

    // 1. Standard manifest without externalExecutable does not render section
    const { rerender } = render(
      <AddonDetailView
        addonId="addon-alpha"
        installedRecord={makeInstalled({ id: 'addon-alpha' })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onSaveSettings={vi.fn(async () => true)}
      />
    );
    expect(screen.queryByTestId('addon-external-exe-section')).not.toBeInTheDocument();

    // 2. Installed add-on with required externalExecutable unbound shows warning badge
    const onPick = vi.fn(async (_addonId: string) => true);
    const onClear = vi.fn(async (_addonId: string) => true);
    rerender(
      <AddonDetailView
        addonId="luna-ext"
        installedRecord={makeInstalled({ id: 'luna-ext', manifest: extManifest })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onPickExternalExecutable={onPick}
        onClearExternalExecutable={onClear}
        onSaveSettings={vi.fn(async () => true)}
      />
    );
    const section = screen.getByTestId('addon-external-exe-section');
    expect(section).toHaveTextContent('LunaTranslator Executable');
    expect(section).toHaveTextContent('Select your local LunaTranslator.exe binary.');
    const missingBadge = screen.getByTestId('addon-external-exe-missing');
    expect(missingBadge).toHaveClass('addons-badge', 'is-warning');
    expect(missingBadge).toHaveTextContent('Not configured');
    expect(screen.queryByTestId('addon-external-exe-clear')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('addon-external-exe-browse'));
    expect(onPick).toHaveBeenCalledWith('luna-ext');

    // 3. 260-char unbroken path renders with .addons-external-exe-path and title attribute + aria-disabled when pending
    const longPath = `C:/Tools/${'VeryLongUnbrokenDirectorySegment'.repeat(8)}/LunaTranslator.exe`;
    expect(longPath.length).toBeGreaterThanOrEqual(260);

    rerender(
      <AddonDetailView
        addonId="luna-ext"
        installedRecord={makeInstalled({
          id: 'luna-ext',
          manifest: extManifest,
          externalExecutablePath: longPath,
        })}
        appVersion="2.10.0"
        pendingAction="externalExe"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onPickExternalExecutable={onPick}
        onClearExternalExecutable={onClear}
        onSaveSettings={vi.fn(async () => true)}
      />
    );
    const pathEl = screen.getByTestId('addon-external-exe-path');
    expect(pathEl).toHaveClass('addons-external-exe-path');
    expect(pathEl).toHaveAttribute('title', longPath);
    const browseBtn = screen.getByTestId('addon-external-exe-browse');
    const clearBtn = screen.getByTestId('addon-external-exe-clear');
    expect(browseBtn).toHaveAttribute('aria-disabled', 'true');
    expect(browseBtn).not.toBeDisabled();
    expect(clearBtn).toHaveAttribute('aria-disabled', 'true');
    expect(clearBtn).not.toBeDisabled();

    // Pending state blocks clicks
    fireEvent.click(browseBtn);
    fireEvent.click(clearBtn);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onClear).not.toHaveBeenCalled();

    // 4. Clear -> Browse focus handoff when Clear succeeds and unmounts
    rerender(
      <AddonDetailView
        addonId="luna-ext"
        installedRecord={makeInstalled({
          id: 'luna-ext',
          manifest: extManifest,
          externalExecutablePath: longPath,
        })}
        appVersion="2.10.0"
        electronAPI={api}
        strings={STRINGS}
        onInstall={vi.fn(async () => null)}
        onUninstall={vi.fn(async () => true)}
        onTogglePin={vi.fn(async () => true)}
        onToggleAutoUpdate={vi.fn(async () => true)}
        onPickExternalExecutable={onPick}
        onClearExternalExecutable={async (id) => {
          await onClear(id);
          rerender(
            <AddonDetailView
              addonId="luna-ext"
              installedRecord={makeInstalled({ id: 'luna-ext', manifest: extManifest })}
              appVersion="2.10.0"
              electronAPI={api}
              strings={STRINGS}
              onInstall={vi.fn(async () => null)}
              onUninstall={vi.fn(async () => true)}
              onTogglePin={vi.fn(async () => true)}
              onToggleAutoUpdate={vi.fn(async () => true)}
              onPickExternalExecutable={onPick}
              onClearExternalExecutable={onClear}
              onSaveSettings={vi.fn(async () => true)}
            />
          );
          return true;
        }}
        onSaveSettings={vi.fn(async () => true)}
      />
    );

    const activeClearBtn = screen.getByTestId('addon-external-exe-clear');
    activeClearBtn.focus();
    expect(document.activeElement).toBe(activeClearBtn);

    await act(async () => {
      fireEvent.click(activeClearBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onClear).toHaveBeenCalledWith('luna-ext');
    expect(screen.queryByTestId('addon-external-exe-clear')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId('addon-external-exe-browse'));
  });
});
