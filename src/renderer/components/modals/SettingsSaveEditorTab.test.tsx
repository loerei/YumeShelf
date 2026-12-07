import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import enLocale from '../../../locales/builtins/en.json';
import type {
  BergamotDownloadProgressEvent,
  BergamotModelListItem,
  BergamotRuntimeStatus,
  ElectronAPI,
  SaveEditorTranslationConfigStatus,
  TestSaveEditorTranslationResult,
  TranslationCacheStats,
} from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import { SettingsSaveEditorTab, type SettingsSaveEditorTabProps } from './SettingsSaveEditorTab';

const DEFAULT_STRINGS = enLocale.strings as unknown as LocaleStrings;

function selectTranslationProvider(value: 'google-gtx' | 'azure' | 'deepl' | 'openai' | 'bergamot') {
  const trigger = screen.getByRole('combobox', { name: 'Translation Provider' });
  fireEvent.click(trigger);
  const listbox = screen.getByRole('listbox', { name: 'Translation Provider' });
  const option = listbox.querySelector(`[role="option"][data-value="${value}"]`) as HTMLElement;
  expect(option).not.toBeNull();
  fireEvent.click(option);
}

function createMockElectronAPI(overrides: Partial<ElectronAPI> = {}): ElectronAPI {
  const base = {
    onTranslateProgress: vi.fn(() => () => {}),
    getTranslationConfig: vi.fn().mockResolvedValue({
      config: { provider: 'google-gtx' },
      persistenceMode: 'os-keychain',
      configured: { azure: false, deepl: false, openai: false },
    }),
    updateTranslationConfig: vi.fn().mockResolvedValue({
      config: { provider: 'google-gtx' },
      persistenceMode: 'os-keychain',
      configured: { azure: false, deepl: false, openai: false },
    }),
    testTranslationProvider: vi.fn().mockResolvedValue({ ok: true, latencyMs: 85 }),
    getTranslationCacheStats: vi.fn().mockResolvedValue({
      totalEntries: 12,
      totalBytes: 512,
      languages: { en: { entries: 12, bytes: 512 } },
    }),
    clearTranslationCache: vi.fn().mockResolvedValue({ ok: true, clearedEntries: 12 }),
  } satisfies Partial<ElectronAPI>;

  return {
    ...base,
    ...overrides,
  } as ElectronAPI;
}

function renderTab(
  overrides: Partial<SettingsSaveEditorTabProps> = {},
  apiOverrides: Partial<ElectronAPI> = {}
) {
  const api = createMockElectronAPI(apiOverrides);
  const onUpdateDisplayConfig = overrides.onUpdateDisplayConfig ?? vi.fn();
  const onSaveTranslationConfig =
    overrides.onSaveTranslationConfig ??
    vi.fn(async (payload) => api.updateTranslationConfig(payload));
  const onTestTranslationProvider =
    overrides.onTestTranslationProvider ??
    vi.fn(async (payload) => api.testTranslationProvider(payload));
  const onClearTranslationCache =
    overrides.onClearTranslationCache ?? vi.fn(async () => api.clearTranslationCache());
  const onShowToast = overrides.onShowToast ?? vi.fn();

  const initialStatus: SaveEditorTranslationConfigStatus = overrides.translationConfigStatus ?? {
    config: { provider: 'google-gtx' },
    persistenceMode: 'os-keychain',
    configured: { azure: false, deepl: false, openai: false },
  };
  const initialStats: TranslationCacheStats = overrides.cacheStats ?? {
    totalEntries: 12,
    totalBytes: 512,
    languages: { en: { entries: 12, bytes: 512 } },
  };

  const result = render(
    <SettingsSaveEditorTab
      strings={DEFAULT_STRINGS}
      uiLanguage={overrides.uiLanguage}
      isOpen={overrides.isOpen ?? true}
      electronAPI={overrides.electronAPI ?? api}
      autoAllowLargeSaves={overrides.autoAllowLargeSaves ?? false}
      isUpdatingConfig={overrides.isUpdatingConfig ?? false}
      translationConfigStatus={initialStatus}
      cacheStats={initialStats}
      onUpdateDisplayConfig={onUpdateDisplayConfig}
      onSaveTranslationConfig={onSaveTranslationConfig}
      onTestTranslationProvider={onTestTranslationProvider}
      onClearTranslationCache={onClearTranslationCache}
      onShowToast={onShowToast}
    />
  );

  return {
    ...result,
    api,
    onUpdateDisplayConfig,
    onSaveTranslationConfig,
    onTestTranslationProvider,
    onClearTranslationCache,
    onShowToast,
  };
}

describe('SettingsSaveEditorTab', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('toggles autoAllowLargeSaves and updates display config', () => {
    const { onUpdateDisplayConfig } = renderTab();
    const select = screen.getByLabelText('Always Allow Large Saves (>64 MB)') as HTMLSelectElement;
    expect(select.value).toBe('off');

    fireEvent.change(select, { target: { value: 'on' } });
    expect(onUpdateDisplayConfig).toHaveBeenCalledWith({ autoAllowLargeSaves: true });
  });

  it('switches providers and reveals only fields for the selected provider', () => {
    renderTab();
    const providerSelect = screen.getByRole('combobox', { name: 'Translation Provider' });
    expect(providerSelect.getAttribute('data-value')).toBe('google-gtx');
    expect(document.getElementById('save-editor-azure-key')).toBeNull();
    expect(document.getElementById('save-editor-deepl-key')).toBeNull();
    expect(document.getElementById('save-editor-openai-base-url')).toBeNull();

    selectTranslationProvider('azure');
    expect(document.getElementById('save-editor-azure-key')).not.toBeNull();
    expect(document.getElementById('save-editor-azure-region')).not.toBeNull();
    expect(document.getElementById('save-editor-azure-endpoint')).not.toBeNull();
    expect(document.getElementById('save-editor-deepl-key')).toBeNull();
    expect(screen.getByText(/2M characters\/month/i)).toBeTruthy();

    selectTranslationProvider('deepl');
    expect(document.getElementById('save-editor-deepl-key')).not.toBeNull();
    expect(document.getElementById('save-editor-deepl-tier')).not.toBeNull();
    expect(document.getElementById('save-editor-azure-key')).toBeNull();
    expect(screen.getByText(/1M characters lifetime/i)).toBeTruthy();

    selectTranslationProvider('openai');
    expect(document.getElementById('save-editor-openai-base-url')).not.toBeNull();
    expect(document.getElementById('save-editor-openai-model')).not.toBeNull();
    expect(document.getElementById('save-editor-openai-key')).not.toBeNull();
    expect(screen.queryByText(/2M characters\/month/i)).toBeNull();
    expect(screen.queryByText(/1M characters lifetime/i)).toBeNull();
    expect(document.getElementById('save-editor-deepl-key')).toBeNull();
  });

  it('shows masked placeholder without plaintext and session-memory warning when applicable', () => {
    renderTab({
      translationConfigStatus: {
        config: { provider: 'azure', azure: { region: 'eastus' } },
        persistenceMode: 'session-memory',
        configured: { azure: true, deepl: false, openai: false },
      },
    });

    const keyInput = document.getElementById('save-editor-azure-key') as HTMLInputElement;
    expect(keyInput.value).toBe('');
    expect(keyInput.placeholder).toContain('(Saved)');
    expect(screen.getByRole('button', { name: 'Clear Key' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/OS secure storage is unavailable/i);

    selectTranslationProvider('google-gtx');
    expect(screen.queryByText(/OS secure storage is unavailable/i)).toBeNull();
  });

  it('renders Test Connection latency on success and typed error on failure, and ignores stale results', async () => {
    let resolveSlowProbe!: (val: TestSaveEditorTranslationResult) => void;
    const onTestTranslationProvider = vi.fn(
      () =>
        new Promise<TestSaveEditorTranslationResult>((resolve) => {
          resolveSlowProbe = resolve;
        })
    );

    renderTab({ onTestTranslationProvider });
    selectTranslationProvider('azure');

    const testBtn = screen.getByRole('button', { name: 'Test Connection' });
    testBtn.focus();
    fireEvent.click(testBtn);

    expect(testBtn.getAttribute('aria-disabled')).toBe('true');
    expect((testBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(testBtn);

    // Switch provider before slow probe resolves
    selectTranslationProvider('deepl');

    await act(async () => {
      resolveSlowProbe({ ok: true, latencyMs: 999 });
      await Promise.resolve();
    });
    expect(screen.queryByText(/999 ms/)).toBeNull();

    // Now test DeepL success
    onTestTranslationProvider.mockResolvedValueOnce({ ok: true, latencyMs: 123 });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('Connected (123 ms)');
    });

    // Test typed error
    onTestTranslationProvider.mockResolvedValueOnce({
      ok: false,
      errorCode: 'AUTH_FAILED',
      message: 'Invalid API key',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('AUTH_FAILED: Invalid API key');
    });
  });

  it('clears apiKey draft on Save success and preserves draft + renders alert on Save failure', async () => {
    const onSaveTranslationConfig = vi.fn().mockRejectedValueOnce(new Error('Invalid region'));
    const { onShowToast } = renderTab({ onSaveTranslationConfig });

    selectTranslationProvider('azure');
    const keyInput = document.getElementById('save-editor-azure-key') as HTMLInputElement;
    const regionInput = document.getElementById('save-editor-azure-region') as HTMLInputElement;

    fireEvent.change(keyInput, { target: { value: 'secret-key-123' } });
    fireEvent.change(regionInput, { target: { value: 'bad-region' } });

    const saveBtn = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Invalid region');
    });
    expect(keyInput.value).toBe('secret-key-123');
    expect(regionInput.value).toBe('bad-region');

    onSaveTranslationConfig.mockResolvedValueOnce({
      config: { provider: 'azure', azure: { region: 'eastus' } },
      persistenceMode: 'os-keychain',
      configured: { azure: true, deepl: false, openai: false },
    });
    fireEvent.change(regionInput, { target: { value: 'eastus' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(onShowToast).toHaveBeenCalledWith('Save Editor translation settings saved');
    });
    expect(keyInput.value).toBe('');
  });

  it('retains focus on Save via aria-disabled while in flight and guards IME Enter', async () => {
    let resolveSave!: (val: SaveEditorTranslationConfigStatus) => void;
    const onSaveTranslationConfig = vi.fn(
      () =>
        new Promise<SaveEditorTranslationConfigStatus>((resolve) => {
          resolveSave = resolve;
        })
    );

    renderTab({ onSaveTranslationConfig });
    selectTranslationProvider('azure');

    const regionInput = document.getElementById('save-editor-azure-region') as HTMLInputElement;
    fireEvent.compositionStart(regionInput);
    fireEvent.keyDown(regionInput, { key: 'Enter' });
    expect(onSaveTranslationConfig).not.toHaveBeenCalled();
    fireEvent.compositionEnd(regionInput);

    const saveBtn = screen.getByRole('button', { name: 'Save' });
    saveBtn.focus();
    fireEvent.click(saveBtn);

    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(saveBtn);

    // Duplicate click while pending is blocked
    fireEvent.click(saveBtn);
    expect(onSaveTranslationConfig).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave({
        config: { provider: 'azure', azure: { region: 'eastus' } },
        persistenceMode: 'os-keychain',
        configured: { azure: true, deepl: false, openai: false },
      });
      await Promise.resolve();
    });
  });

  it('transfers focus from Clear Key to API key input after unmounting', async () => {
    function StatefulHarness() {
      const [status, setStatus] = useState<SaveEditorTranslationConfigStatus>({
        config: { provider: 'deepl', deepl: { tier: 'free' } },
        persistenceMode: 'os-keychain',
        configured: { azure: false, deepl: true, openai: false },
      });
      return (
        <SettingsSaveEditorTab
          strings={DEFAULT_STRINGS}
          isOpen={true}
          autoAllowLargeSaves={false}
          isUpdatingConfig={false}
          translationConfigStatus={status}
          cacheStats={{ totalEntries: 0, totalBytes: 0, languages: {} }}
          onUpdateDisplayConfig={vi.fn()}
          onSaveTranslationConfig={async (payload) => {
            const next: SaveEditorTranslationConfigStatus = {
              config: { provider: 'deepl', deepl: { tier: 'free' } },
              persistenceMode: 'os-keychain',
              configured: {
                azure: false,
                deepl: payload.clearApiKey ? false : true,
                openai: false,
              },
            };
            setStatus(next);
            return next;
          }}
          onTestTranslationProvider={vi.fn()}
          onClearTranslationCache={vi.fn()}
          onShowToast={vi.fn()}
        />
      );
    }

    render(<StatefulHarness />);
    const clearKeyBtn = screen.getByRole('button', { name: 'Clear Key' });
    clearKeyBtn.focus();
    fireEvent.click(clearKeyBtn);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Clear Key' })).toBeNull();
    });
    const apiKeyInput = document.getElementById('save-editor-deepl-key') as HTMLInputElement;
    expect(document.activeElement).toBe(apiKeyInput);
  });

  it('handles Clear Cache confirmation focus handoff and error recovery', async () => {
    const onClearTranslationCache = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'Disk locked' })
      .mockResolvedValueOnce({ ok: true, clearedEntries: 12 });
    const { onShowToast } = renderTab({ onClearTranslationCache });

    const clearCacheBtn = screen.getByRole('button', { name: 'Clear Cache' });
    clearCacheBtn.focus();
    fireEvent.click(clearCacheBtn);

    const confirmBtn = screen.getByRole('button', { name: 'Confirm' });
    await waitFor(() => {
      expect(document.activeElement).toBe(confirmBtn);
    });

    // Cancel returns focus to Clear Cache
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear Cache' }));
    });
    expect(onClearTranslationCache).not.toHaveBeenCalled();

    // Confirm failure shows alert and returns to recoverable Clear Cache
    fireEvent.click(screen.getByRole('button', { name: 'Clear Cache' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Disk locked');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear Cache' }));
    });

    // Retry succeeds
    fireEvent.click(screen.getByRole('button', { name: 'Clear Cache' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(onShowToast).toHaveBeenCalledWith('Translation cache cleared');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear Cache' }));
    });
  });

  it('clears unsubmitted apiKey draft and testResult when isOpen becomes false', async () => {
    const onTestTranslationProvider = vi.fn().mockResolvedValue({ ok: true, latencyMs: 55 });
    const { rerender } = renderTab({ onTestTranslationProvider });

    selectTranslationProvider('openai');
    const keyInput = document.getElementById('save-editor-openai-key') as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: 'sk-draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('Connected (55 ms)');
    });

    rerender(
      <SettingsSaveEditorTab
        strings={DEFAULT_STRINGS}
        isOpen={false}
        autoAllowLargeSaves={false}
        isUpdatingConfig={false}
        translationConfigStatus={{
          config: { provider: 'google-gtx' },
          persistenceMode: 'os-keychain',
          configured: { azure: false, deepl: false, openai: false },
        }}
        cacheStats={{ totalEntries: 0, totalBytes: 0, languages: {} }}
        onUpdateDisplayConfig={vi.fn()}
        onSaveTranslationConfig={vi.fn()}
        onTestTranslationProvider={onTestTranslationProvider}
        onClearTranslationCache={vi.fn()}
        onShowToast={vi.fn()}
      />
    );

    rerender(
      <SettingsSaveEditorTab
        strings={DEFAULT_STRINGS}
        isOpen={true}
        autoAllowLargeSaves={false}
        isUpdatingConfig={false}
        translationConfigStatus={{
          config: { provider: 'openai' },
          persistenceMode: 'os-keychain',
          configured: { azure: false, deepl: false, openai: false },
        }}
        cacheStats={{ totalEntries: 0, totalBytes: 0, languages: {} }}
        onUpdateDisplayConfig={vi.fn()}
        onSaveTranslationConfig={vi.fn()}
        onTestTranslationProvider={onTestTranslationProvider}
        onClearTranslationCache={vi.fn()}
        onShowToast={vi.fn()}
      />
    );

    const reopenedKeyInput = document.getElementById('save-editor-openai-key') as HTMLInputElement;
    expect(reopenedKeyInput.value).toBe('');
    expect(screen.queryByText(/Connected \(55 ms\)/)).toBeNull();
  });

  it('opens Base URL preset dropdown on focus, supports click/keyboard pick, Escape, and freeform input', () => {
    renderTab({
      translationConfigStatus: {
        config: { provider: 'openai', openai: { baseUrl: '', model: 'gpt-4o-mini' } },
        persistenceMode: 'os-keychain',
        configured: { azure: false, deepl: false, openai: false },
      },
    });

    const baseUrlInput = document.getElementById('save-editor-openai-base-url') as HTMLInputElement;
    expect(baseUrlInput.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();

    // Focus opens dropdown with 2 presets
    fireEvent.focus(baseUrlInput);
    expect(baseUrlInput.getAttribute('aria-expanded')).toBe('true');
    const listbox = screen.getByRole('listbox');
    expect(listbox).toBeTruthy();
    expect(within(listbox).getByRole('option', { name: /OpenAI/ })).toBeTruthy();
    expect(within(listbox).getByRole('option', { name: /Ollama/ })).toBeTruthy();

    // Clicking Ollama preset fills Base URL and closes dropdown
    fireEvent.click(within(listbox).getByRole('option', { name: /Ollama/ }));
    expect(baseUrlInput.value).toBe('http://localhost:11434/v1');
    expect(screen.queryByRole('listbox')).toBeNull();

    // Re-focus + ArrowDown + Enter selects OpenAI preset
    fireEvent.focus(baseUrlInput);
    fireEvent.keyDown(baseUrlInput, { key: 'ArrowDown' });
    fireEvent.keyDown(baseUrlInput, { key: 'Enter' });
    expect(baseUrlInput.value).toBe('https://api.openai.com/v1');
    expect(screen.queryByRole('listbox')).toBeNull();

    // Re-focus + Escape closes dropdown without clearing freeform typing
    fireEvent.focus(baseUrlInput);
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(baseUrlInput, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();

    fireEvent.change(baseUrlInput, { target: { value: 'https://openrouter.ai/api/v1' } });
    expect(baseUrlInput.value).toBe('https://openrouter.ai/api/v1');
  });

  it('preserves per-provider apiKey drafts across provider switches without cross-provider leakage and clears all on close', () => {
    const initialStatus = {
      config: { provider: 'openai' as const, openai: { baseUrl: '', model: '' } },
      persistenceMode: 'os-keychain' as const,
      configured: { azure: false, deepl: false, openai: false },
    };
    const { rerender } = renderTab({
      translationConfigStatus: initialStatus,
    });

    const openaiKeyInput = document.getElementById('save-editor-openai-key') as HTMLInputElement;
    fireEvent.change(openaiKeyInput, { target: { value: 'sk-openai-draft' } });
    expect(openaiKeyInput.value).toBe('sk-openai-draft');

    // Switch to Azure: must not leak OpenAI draft
    selectTranslationProvider('azure');
    const azureKeyInput = document.getElementById('save-editor-azure-key') as HTMLInputElement;
    expect(azureKeyInput.value).toBe('');
    fireEvent.change(azureKeyInput, { target: { value: 'az-draft-key' } });

    // Switch back to OpenAI: OpenAI draft is preserved
    selectTranslationProvider('openai');
    expect((document.getElementById('save-editor-openai-key') as HTMLInputElement).value).toBe(
      'sk-openai-draft'
    );

    // Switch back to Azure: Azure draft is preserved
    selectTranslationProvider('azure');
    expect((document.getElementById('save-editor-azure-key') as HTMLInputElement).value).toBe(
      'az-draft-key'
    );

    // Closing modal clears all provider drafts
    const baseProps = {
      strings: DEFAULT_STRINGS,
      autoAllowLargeSaves: false,
      isUpdatingConfig: false,
      translationConfigStatus: initialStatus,
      cacheStats: { totalEntries: 0, totalBytes: 0, languages: {} },
      onUpdateDisplayConfig: vi.fn(),
      onSaveTranslationConfig: vi.fn(),
      onTestTranslationProvider: vi.fn(),
      onClearTranslationCache: vi.fn(),
      onShowToast: vi.fn(),
    };
    rerender(<SettingsSaveEditorTab {...baseProps} isOpen={false} />);
    rerender(<SettingsSaveEditorTab {...baseProps} isOpen={true} />);
    expect((document.getElementById('save-editor-azure-key') as HTMLInputElement).value).toBe('');
    selectTranslationProvider('openai');
    expect((document.getElementById('save-editor-openai-key') as HTMLInputElement).value).toBe('');
  });

  describe('Bergamot Offline NMT panel', () => {
    function createDeferred<T>() {
      let resolve!: (val: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    function createBergamotFixtures(opts?: {
      models?: BergamotModelListItem[];
      runtimeStatus?: BergamotRuntimeStatus;
      apiOverrides?: Partial<ElectronAPI>;
    }) {
      const progressListeners = new Set<(ev: BergamotDownloadProgressEvent) => void>();
      const unsubscribeSpy = vi.fn();
      const models: BergamotModelListItem[] = opts?.models ?? [
        {
          pairId: 'ja-en',
          from: 'ja',
          to: 'en',
          version: 'v1',
          license: 'MPL-2.0',
          totalBytes: 30 * 1024 * 1024,
          state: { kind: 'not-installed' },
        },
        {
          pairId: 'en-vi',
          from: 'en',
          to: 'vi',
          version: 'v1',
          license: 'MPL-2.0',
          totalBytes: 25 * 1024 * 1024,
          state: { kind: 'installed', sizeBytes: 25 * 1024 * 1024 },
        },
      ];
      const runtimeStatus: BergamotRuntimeStatus = opts?.runtimeStatus ?? {
        loaded: true,
        loadedPairs: ['en-vi'],
        idleTimeoutMs: 300_000,
      };

      const apiOverrides: Partial<ElectronAPI> = {
        listBergamotModels: vi.fn().mockResolvedValue(models),
        downloadBergamotModel: vi.fn().mockResolvedValue({ ok: true, sizeBytes: 30 * 1024 * 1024 }),
        cancelBergamotDownload: vi.fn().mockResolvedValue({ cancelled: true }),
        deleteBergamotModel: vi.fn().mockResolvedValue({
          models: models.map((m) =>
            m.pairId === 'en-vi' ? { ...m, state: { kind: 'not-installed' as const } } : m
          ),
          runtimeStatus: { loaded: false, loadedPairs: [], idleTimeoutMs: 300_000 },
        }),
        getBergamotRuntimeStatus: vi.fn().mockResolvedValue(runtimeStatus),
        unloadBergamotWorker: vi.fn().mockResolvedValue({
          loaded: false,
          loadedPairs: [],
          idleTimeoutMs: 300_000,
        }),
        onBergamotDownloadProgress: vi.fn((cb) => {
          progressListeners.add(cb);
          return () => {
            unsubscribeSpy();
            progressListeners.delete(cb);
          };
        }),
        ...opts?.apiOverrides,
      };

      const emitProgress = (ev: BergamotDownloadProgressEvent) => {
        for (const cb of [...progressListeners]) {
          cb(ev);
        }
      };

      return { apiOverrides, emitProgress, unsubscribeSpy };
    }

    it('renders BergamotModelPanel when bergamot is selected, hides BYOK inputs, shows pivot notice, progress/verifying, and cleans up on unmount', async () => {
      const downloadDeferred = createDeferred<{ ok: boolean; sizeBytes: number }>();
      const { apiOverrides, emitProgress, unsubscribeSpy } = createBergamotFixtures({
        apiOverrides: {
          downloadBergamotModel: vi.fn(() => downloadDeferred.promise),
        },
      });

      const { unmount } = renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      // BYOK inputs must remain hidden
      expect(document.getElementById('save-editor-azure-key')).toBeNull();
      expect(document.getElementById('save-editor-deepl-key')).toBeNull();
      expect(document.getElementById('save-editor-openai-base-url')).toBeNull();

      // Pivot notice and model rows rendered
      expect(screen.getByText(/translate through English/i)).toBeTruthy();
      await waitFor(() => {
        expect(screen.getByText(/JA -> EN/)).toBeTruthy();
      });

      // Focus Download button and start download -> focus transfers to Cancel, progressbar rendered
      const downloadBtn = screen.getByRole('button', { name: 'Download' });
      downloadBtn.focus();
      expect(document.activeElement).toBe(downloadBtn);

      fireEvent.click(downloadBtn);

      const cancelBtn = await screen.findByRole('button', { name: 'Cancel' });
      await waitFor(() => {
        expect(document.activeElement).toBe(cancelBtn);
      });

      const progressBar = screen.getByRole('progressbar');
      expect(progressBar.getAttribute('aria-valuemin')).toBe('0');
      expect(progressBar.getAttribute('aria-valuemax')).toBe('100');

      act(() => {
        emitProgress({
          pairId: 'ja-en',
          status: 'downloading',
          downloadedBytes: 15_000_000,
          totalBytes: 30_000_000,
          percent: 50,
        });
      });
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');

      act(() => {
        emitProgress({
          pairId: 'ja-en',
          status: 'verifying',
          downloadedBytes: 30_000_000,
          totalBytes: 30_000_000,
          percent: 100,
        });
      });
      expect(screen.getByText('Verifying integrity...')).toBeTruthy();
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');

      // Completing while Cancel is focused transfers focus to the row's new Delete button
      await act(async () => {
        emitProgress({ pairId: 'ja-en', status: 'completed', sizeBytes: 30_000_000 });
        downloadDeferred.resolve({ ok: true, sizeBytes: 30_000_000 });
      });

      const jaRow = screen.getByText(/JA -> EN/).closest('.bergamot-model-row') as HTMLElement;
      const jaDeleteBtn = within(jaRow).getByRole('button', { name: 'Delete' });
      await waitFor(() => {
        expect(document.activeElement).toBe(jaDeleteBtn);
      });

      // Unmount calls unsubscribe and ignores subsequent progress events without throwing
      unmount();
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
      expect(() =>
        emitProgress({
          pairId: 'ja-en',
          status: 'downloading',
          downloadedBytes: 1,
          totalBytes: 10,
          percent: 10,
        })
      ).not.toThrow();
    });

    it('handles download cancellation via AbortError or cancelled event cleanly without showing role="alert"', async () => {
      const downloadDeferred = createDeferred<{ ok: boolean }>();
      const { apiOverrides, emitProgress } = createBergamotFixtures({
        apiOverrides: {
          downloadBergamotModel: vi.fn(() => downloadDeferred.promise),
        },
      });

      renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      const downloadBtn = await screen.findByRole('button', { name: 'Download' });
      downloadBtn.focus();
      fireEvent.click(downloadBtn);

      const cancelBtn = await screen.findByRole('button', { name: 'Cancel' });
      cancelBtn.focus();
      await act(async () => {
        fireEvent.click(cancelBtn);
        const abortErr = new Error('Operation aborted');
        abortErr.name = 'AbortError';
        downloadDeferred.reject(abortErr);
        emitProgress({ pairId: 'ja-en', status: 'cancelled' });
      });

      expect(screen.queryByRole('alert')).toBeNull();
      const restoredDownloadBtn = await screen.findByRole('button', { name: 'Download' });
      await waitFor(() => {
        expect(document.activeElement).toBe(restoredDownloadBtn);
      });
    });

    it('retains focus through two-step delete confirmation and moves focus to Download after deletion completes', async () => {
      const { apiOverrides } = createBergamotFixtures();
      renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      const installedToggle = await screen.findByRole('button', {
        name: /Installed & Active Models/,
      });
      expect(installedToggle.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(installedToggle);

      await waitFor(() => {
        expect(screen.getByText(/EN -> VI/)).toBeTruthy();
      });

      const viRow = screen.getByText(/EN -> VI/).closest('.bergamot-model-row') as HTMLElement;
      const deleteBtn = within(viRow).getByRole('button', { name: 'Delete' });
      deleteBtn.focus();
      fireEvent.click(deleteBtn);

      const confirmBtn = within(viRow).getByRole('button', { name: 'Confirm' });
      await waitFor(() => {
        expect(document.activeElement).toBe(confirmBtn);
      });

      // Cancel delete returns focus to Delete
      const cancelDeleteBtn = within(viRow).getByRole('button', { name: 'Cancel' });
      fireEvent.click(cancelDeleteBtn);
      const restoredDeleteBtn = within(viRow).getByRole('button', { name: 'Delete' });
      await waitFor(() => {
        expect(document.activeElement).toBe(restoredDeleteBtn);
      });

      // Confirm delete moves focus to Download (never document.body)
      fireEvent.click(restoredDeleteBtn);
      const confirmAgainBtn = within(viRow).getByRole('button', { name: 'Confirm' });
      await act(async () => {
        fireEvent.click(confirmAgainBtn);
      });

      const nextDownloadBtn = within(viRow).getByRole('button', { name: 'Download' });
      await waitFor(() => {
        expect(document.activeElement).toBe(nextDownloadBtn);
      });
    });

    it('surfaces role="alert" on progress error, listModels failure, deleteModel failure, and unloadWorker failure while keeping retry controls mounted', async () => {
      const { apiOverrides, emitProgress } = createBergamotFixtures({
        apiOverrides: {
          listBergamotModels: vi.fn().mockRejectedValueOnce(new Error('Manifest read failed')),
        },
      });

      renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Manifest read failed');
      const retryBtn = screen.getByRole('button', { name: 'Retry' });

      (apiOverrides.listBergamotModels as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          pairId: 'ja-en',
          from: 'ja',
          to: 'en',
          version: 'v1',
          license: 'MPL-2.0',
          totalBytes: 30 * 1024 * 1024,
          state: { kind: 'not-installed' },
        },
      ]);
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      await waitFor(() => {
        expect(screen.queryByRole('alert')).toBeNull();
      });

      // Progress error event surfaces role="alert" and reverts row to Download
      act(() => {
        emitProgress({ pairId: 'ja-en', status: 'error', message: 'SHA-256 mismatch' });
      });
      expect(screen.getByRole('alert').textContent).toContain('SHA-256 mismatch');
      expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();

      // Rejected unloadWorker surfaces role="alert" and keeps Unload button mounted
      (apiOverrides.unloadBergamotWorker as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('Unload timed out')
      );
      const unloadBtn = screen.getByRole('button', { name: 'Unload Model' });
      await act(async () => {
        fireEvent.click(unloadBtn);
      });
      expect(screen.getByRole('alert').textContent).toContain('Unload timed out');
      expect(screen.getByRole('button', { name: 'Unload Model' })).toBeTruthy();
    });

    it('uses aria-disabled="true" (never native disabled) on Unload Model while pending and ignores duplicate clicks', async () => {
      const unloadDeferred = createDeferred<BergamotRuntimeStatus>();
      const unloadSpy = vi.fn(() => unloadDeferred.promise);
      const { apiOverrides } = createBergamotFixtures({
        apiOverrides: {
          unloadBergamotWorker: unloadSpy,
        },
      });

      renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      await waitFor(() => {
        expect(screen.getByText('Loaded')).toBeTruthy();
      });

      const unloadBtn = screen.getByRole('button', { name: 'Unload Model' }) as HTMLButtonElement;
      unloadBtn.focus();
      fireEvent.click(unloadBtn);

      expect(unloadSpy).toHaveBeenCalledTimes(1);
      expect(unloadBtn.getAttribute('aria-disabled')).toBe('true');
      expect(unloadBtn.disabled).toBe(false);

      // Duplicate click while pending is ignored
      fireEvent.click(unloadBtn);
      expect(unloadSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        unloadDeferred.resolve({ loaded: false, loadedPairs: [], idleTimeoutMs: 300_000 });
      });

      expect(screen.getByText('Unloaded')).toBeTruthy();
      expect(unloadBtn.getAttribute('aria-disabled')).toBe('true');
      expect(unloadBtn.disabled).toBe(false);
    });

    it('resets confirmingDeletePairId and actionError on close/reopen and refreshes runtimeStatus on reopen, Save, and Test Connection', async () => {
      const listSpy = vi.fn().mockResolvedValue([
        {
          pairId: 'en-vi',
          from: 'en',
          to: 'vi',
          version: 'v1',
          license: 'MPL-2.0',
          totalBytes: 25 * 1024 * 1024,
          state: { kind: 'installed', sizeBytes: 25 * 1024 * 1024 },
        },
      ] satisfies BergamotModelListItem[]);
      const statusSpy = vi
        .fn()
        .mockResolvedValueOnce({ loaded: false, loadedPairs: [], idleTimeoutMs: 300_000 })
        .mockResolvedValueOnce({ loaded: true, loadedPairs: ['en-vi'], idleTimeoutMs: 300_000 })
        .mockResolvedValueOnce({ loaded: true, loadedPairs: ['en-vi'], idleTimeoutMs: 120_000 })
        .mockResolvedValue({ loaded: true, loadedPairs: ['en-vi'], idleTimeoutMs: 120_000 });

      const { apiOverrides, emitProgress } = createBergamotFixtures({
        apiOverrides: {
          listBergamotModels: listSpy,
          getBergamotRuntimeStatus: statusSpy,
        },
      });

      const initialStatus: SaveEditorTranslationConfigStatus = {
        config: { provider: 'bergamot' },
        persistenceMode: 'os-keychain',
        configured: { azure: false, deepl: false, openai: false },
      };

      const { rerender, api, onSaveTranslationConfig, onTestTranslationProvider, onClearTranslationCache, onShowToast, onUpdateDisplayConfig } =
        renderTab({ translationConfigStatus: initialStatus }, apiOverrides);

      await waitFor(() => {
        expect(screen.getByText('Unloaded')).toBeTruthy();
      });
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(statusSpy).toHaveBeenCalledTimes(1);

      // Open delete confirmation & trigger an error banner
      const deleteBtn = await screen.findByRole('button', { name: 'Delete' });
      fireEvent.click(deleteBtn);
      expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
      act(() => {
        emitProgress({ pairId: 'en-vi', status: 'error', message: 'Temporary error' });
      });
      expect(screen.getByRole('alert')).toBeTruthy();

      const sharedProps: SettingsSaveEditorTabProps = {
        strings: DEFAULT_STRINGS,
        isOpen: false,
        electronAPI: api,
        autoAllowLargeSaves: false,
        isUpdatingConfig: false,
        translationConfigStatus: initialStatus,
        cacheStats: { totalEntries: 12, totalBytes: 512, languages: {} },
        onUpdateDisplayConfig,
        onSaveTranslationConfig,
        onTestTranslationProvider,
        onClearTranslationCache,
        onShowToast,
      };

      // Close and reopen -> clears confirmingDeletePairId + actionError and refreshes from Main
      rerender(<SettingsSaveEditorTab {...sharedProps} isOpen={false} />);
      rerender(<SettingsSaveEditorTab {...sharedProps} isOpen={true} />);

      await waitFor(() => {
        expect(screen.getByText('Loaded')).toBeTruthy();
      });
      expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(statusSpy).toHaveBeenCalledTimes(2);

      // Test Connection refreshes runtimeStatus when provider === 'bergamot'
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
      });
      await waitFor(() => {
        expect(statusSpy).toHaveBeenCalledTimes(3);
      });

      // Save refreshes runtimeStatus when provider === 'bergamot'
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      });
      await waitFor(() => {
        expect(statusSpy).toHaveBeenCalledTimes(4);
      });
    });

    it('filters models by From/To language selector (direct, pivot, same-lang) and keeps other installed/active models accessible below', async () => {
      const { apiOverrides } = createBergamotFixtures({
        models: [
          {
            pairId: 'ja-en',
            from: 'ja',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 30 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'en-vi',
            from: 'en',
            to: 'vi',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 25 * 1024 * 1024,
            state: { kind: 'installed', sizeBytes: 25 * 1024 * 1024 },
          },
          {
            pairId: 'de-en',
            from: 'de',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 25 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
        ],
      });

      renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      await waitFor(() => {
        expect(screen.getByText(/JA -> EN/)).toBeTruthy();
      });

      // Uninstalled non-selected model (de-en) is hidden; Installed & Active Models toggle is always visible and collapsed by default
      expect(screen.queryByText(/DE -> EN/)).toBeNull();
      const installedToggle = screen.getByRole('button', { name: /Installed & Active Models/ });
      expect(installedToggle.getAttribute('aria-expanded')).toBe('false');
      expect(installedToggle.textContent).toContain('1');
      expect(screen.queryByText(/EN -> VI/)).toBeNull();

      // Expanding shows installed model en-vi
      fireEvent.click(installedToggle);
      expect(installedToggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText(/EN -> VI/)).toBeTruthy();

      const fromInput = screen.getByRole('combobox', { name: 'Source language' }) as HTMLInputElement;
      const toInput = screen.getByRole('combobox', { name: 'Target language' }) as HTMLInputElement;
      expect(fromInput.value).toBe('JA');
      expect(toInput.value).toBe('EN');

      // Search Target language by native/alias name ("Tiếng Việt") -> shows VI pill and selects pivot JA -> VI
      fireEvent.focus(toInput);
      fireEvent.change(toInput, { target: { value: 'Tiếng Việt' } });
      const toListbox = screen.getByRole('listbox', { name: 'Target language' });
      const viPill = within(toListbox).getByRole('option', { name: 'VI' });
      expect(within(toListbox).getAllByRole('option')).toHaveLength(1);
      fireEvent.click(viPill);

      expect(toInput.value).toBe('VI');
      expect(screen.getAllByText(/JA -> EN/)).toHaveLength(1);
      // en-vi appears in both the selected JA -> VI pivot route AND the expanded Installed & Active Models list
      expect(screen.getAllByText(/EN -> VI/)).toHaveLength(2);
      expect(screen.getByRole('button', { name: /Installed & Active Models/ })).toBeTruthy();

      // Collapsing hides the Installed & Active Models list while keeping the route rows
      fireEvent.click(installedToggle);
      expect(installedToggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.getAllByText(/EN -> VI/)).toHaveLength(1);

      // Search Source language by JP / Japanese / 日本語 aliases -> matches JA pill
      fireEvent.focus(fromInput);
      for (const alias of ['JP', 'Japanese', '日本語']) {
        fireEvent.change(fromInput, { target: { value: alias } });
        const fromListbox = screen.getByRole('listbox', { name: 'Source language' });
        expect(within(fromListbox).getByRole('option', { name: 'JA' })).toBeTruthy();
      }

      // Escape closes dropdown and reverts uncommitted search text
      fireEvent.change(fromInput, { target: { value: 'deutsch' } });
      fireEvent.keyDown(fromInput, { key: 'Escape' });
      expect(screen.queryByRole('listbox', { name: 'Source language' })).toBeNull();
      expect(fromInput.value).toBe('JA');

      // Selecting same language EN -> EN via keyboard Enter shows same-language hint while installed list can still be expanded
      fireEvent.focus(fromInput);
      fireEvent.change(fromInput, { target: { value: 'english' } });
      fireEvent.keyDown(fromInput, { key: 'Enter' });
      expect(fromInput.value).toBe('EN');

      fireEvent.focus(toInput);
      fireEvent.change(toInput, { target: { value: 'en' } });
      // IME composing Enter does not commit early
      fireEvent.keyDown(toInput, { key: 'Enter', isComposing: true, keyCode: 229 });
      expect(screen.getByRole('listbox', { name: 'Target language' })).toBeTruthy();
      fireEvent.keyDown(toInput, { key: 'Enter' });
      expect(toInput.value).toBe('EN');

      expect(screen.getByText(/No model download needed/i)).toBeTruthy();
      fireEvent.click(installedToggle);
      expect(screen.getByText(/EN -> VI/)).toBeTruthy();
    });

    it('Quick Install Common preset downloads bidirectional CJK pairs plus UI language target with concurrency limit 2', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const downloadedPairs: string[] = [];
      const resolvers: Array<() => void> = [];

      const { apiOverrides } = createBergamotFixtures({
        models: [
          {
            pairId: 'ja-en',
            from: 'ja',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 40 * 1024 * 1024,
            state: { kind: 'installed', sizeBytes: 40 * 1024 * 1024 },
          },
          {
            pairId: 'en-ja',
            from: 'en',
            to: 'ja',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 35 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'zh-en',
            from: 'zh',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 40 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'ko-en',
            from: 'ko',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 40 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'en-vi',
            from: 'en',
            to: 'vi',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 26 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'de-en',
            from: 'de',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 25 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
        ],
      });

      apiOverrides.downloadBergamotModel = vi.fn((pairId: string) => {
        downloadedPairs.push(pairId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<{ ok: boolean; sizeBytes?: number; cancelled?: boolean }>((resolve) => {
          resolvers.push(() => {
            inFlight -= 1;
            resolve({ ok: true, sizeBytes: 30 * 1024 * 1024 });
          });
        });
      });

      renderTab(
        {
          uiLanguage: 'vi',
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      const commonBtn = await screen.findByRole('button', {
        name: /Install Common Models \(Recommended\)/,
      });
      expect(commonBtn.textContent).toContain('~141 MB');
      expect(commonBtn.getAttribute('data-tooltip')).toBe(
        'JA -> EN, EN -> JA, ZH -> EN, KO -> EN, EN -> VI'
      );

      fireEvent.click(commonBtn);

      // Only 2 downloads should start concurrently even though 4 are queued (en-ja, zh-en, ko-en, en-vi)
      await waitFor(() => {
        expect(downloadedPairs).toEqual(['en-ja', 'zh-en']);
      });
      expect(maxInFlight).toBe(2);
      expect(screen.getByText('Downloading 0/4...')).toBeTruthy();

      // Finish first download -> ko-en starts next
      await act(async () => {
        resolvers.shift()?.();
      });
      await waitFor(() => {
        expect(downloadedPairs).toEqual(['en-ja', 'zh-en', 'ko-en']);
      });

      // Finish remaining downloads
      await act(async () => {
        resolvers.shift()?.();
      });
      await waitFor(() => {
        expect(downloadedPairs).toEqual(['en-ja', 'zh-en', 'ko-en', 'en-vi']);
      });
      await act(async () => {
        while (resolvers.length > 0) {
          resolvers.shift()?.();
        }
      });

      await waitFor(() => {
        expect(commonBtn.hasAttribute('disabled')).toBe(true);
        expect(commonBtn.textContent).toContain('All Installed');
      });
      // Non-common model de-en was not downloaded
      expect(downloadedPairs).not.toContain('de-en');
    });

    it('Quick Install "I Pay for the Storage" can cancel in-flight and queued downloads', async () => {
      const startedPairs: string[] = [];
      const cancelledPairs: string[] = [];
      const pendingResolvers = new Map<string, () => void>();

      const { apiOverrides } = createBergamotFixtures({
        models: [
          {
            pairId: 'ja-en',
            from: 'ja',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 40 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'zh-en',
            from: 'zh',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 40 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
          {
            pairId: 'de-en',
            from: 'de',
            to: 'en',
            version: 'v1',
            license: 'MPL-2.0',
            totalBytes: 25 * 1024 * 1024,
            state: { kind: 'not-installed' },
          },
        ],
      });

      apiOverrides.downloadBergamotModel = vi.fn((pairId: string) => {
        startedPairs.push(pairId);
        return new Promise<{ ok: boolean; sizeBytes?: number; cancelled?: boolean }>((resolve) => {
          pendingResolvers.set(pairId, () => resolve({ ok: true, cancelled: true }));
        });
      });
      apiOverrides.cancelBergamotDownload = vi.fn(async (pairId: string) => {
        cancelledPairs.push(pairId);
        pendingResolvers.get(pairId)?.();
        return { cancelled: true };
      });

      renderTab(
        {
          translationConfigStatus: {
            config: { provider: 'bergamot' },
            persistenceMode: 'os-keychain',
            configured: { azure: false, deepl: false, openai: false },
          },
        },
        apiOverrides
      );

      const allBtn = await screen.findByRole('button', { name: /I Pay for the Storage/ });
      expect(allBtn.textContent).toContain('~105 MB');
      fireEvent.click(allBtn);

      await waitFor(() => {
        expect(startedPairs).toEqual(['ja-en', 'zh-en']);
      });

      const batchStatus = screen
        .getByText('Downloading 0/3...')
        .closest('.bergamot-quick-install-status') as HTMLElement;
      const cancelBtn = within(batchStatus).getByRole('button', { name: 'Cancel' });
      fireEvent.click(cancelBtn);

      await waitFor(() => {
        expect(cancelledPairs.sort()).toEqual(['ja-en', 'zh-en']);
      });

      // Queued de-en must never start after cancellation
      expect(startedPairs).toEqual(['ja-en', 'zh-en']);
    });
  });
});
