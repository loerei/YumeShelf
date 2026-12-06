import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import enLocale from '../../../locales/builtins/en.json';
import type {
  ElectronAPI,
  SaveEditorTranslationConfigStatus,
  TestSaveEditorTranslationResult,
  TranslationCacheStats,
} from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import { SettingsSaveEditorTab, type SettingsSaveEditorTabProps } from './SettingsSaveEditorTab';

const DEFAULT_STRINGS = enLocale.strings as unknown as LocaleStrings;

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
      isOpen={overrides.isOpen ?? true}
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
    const providerSelect = screen.getByLabelText('Translation Provider') as HTMLSelectElement;
    expect(providerSelect.value).toBe('google-gtx');
    expect(document.getElementById('save-editor-azure-key')).toBeNull();
    expect(document.getElementById('save-editor-deepl-key')).toBeNull();
    expect(document.getElementById('save-editor-openai-base-url')).toBeNull();

    fireEvent.change(providerSelect, { target: { value: 'azure' } });
    expect(document.getElementById('save-editor-azure-key')).not.toBeNull();
    expect(document.getElementById('save-editor-azure-region')).not.toBeNull();
    expect(document.getElementById('save-editor-azure-endpoint')).not.toBeNull();
    expect(document.getElementById('save-editor-deepl-key')).toBeNull();
    expect(screen.getByText(/2M characters\/month/i)).toBeTruthy();

    fireEvent.change(providerSelect, { target: { value: 'deepl' } });
    expect(document.getElementById('save-editor-deepl-key')).not.toBeNull();
    expect(document.getElementById('save-editor-deepl-tier')).not.toBeNull();
    expect(document.getElementById('save-editor-azure-key')).toBeNull();
    expect(screen.getByText(/1M characters lifetime/i)).toBeTruthy();

    fireEvent.change(providerSelect, { target: { value: 'openai' } });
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

    fireEvent.change(screen.getByLabelText('Translation Provider'), {
      target: { value: 'google-gtx' },
    });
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
    fireEvent.change(screen.getByLabelText('Translation Provider'), {
      target: { value: 'azure' },
    });

    const testBtn = screen.getByRole('button', { name: 'Test Connection' });
    testBtn.focus();
    fireEvent.click(testBtn);

    expect(testBtn.getAttribute('aria-disabled')).toBe('true');
    expect((testBtn as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(testBtn);

    // Switch provider before slow probe resolves
    fireEvent.change(screen.getByLabelText('Translation Provider'), {
      target: { value: 'deepl' },
    });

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

    fireEvent.change(screen.getByLabelText('Translation Provider'), {
      target: { value: 'azure' },
    });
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
    fireEvent.change(screen.getByLabelText('Translation Provider'), {
      target: { value: 'azure' },
    });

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

    fireEvent.change(screen.getByLabelText('Translation Provider'), {
      target: { value: 'openai' },
    });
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

    const providerSelect = screen.getByLabelText('Translation Provider') as HTMLSelectElement;
    const openaiKeyInput = document.getElementById('save-editor-openai-key') as HTMLInputElement;
    fireEvent.change(openaiKeyInput, { target: { value: 'sk-openai-draft' } });
    expect(openaiKeyInput.value).toBe('sk-openai-draft');

    // Switch to Azure: must not leak OpenAI draft
    fireEvent.change(providerSelect, { target: { value: 'azure' } });
    const azureKeyInput = document.getElementById('save-editor-azure-key') as HTMLInputElement;
    expect(azureKeyInput.value).toBe('');
    fireEvent.change(azureKeyInput, { target: { value: 'az-draft-key' } });

    // Switch back to OpenAI: OpenAI draft is preserved
    fireEvent.change(providerSelect, { target: { value: 'openai' } });
    expect((document.getElementById('save-editor-openai-key') as HTMLInputElement).value).toBe(
      'sk-openai-draft'
    );

    // Switch back to Azure: Azure draft is preserved
    fireEvent.change(providerSelect, { target: { value: 'azure' } });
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
    fireEvent.change(providerSelect, { target: { value: 'openai' } });
    expect((document.getElementById('save-editor-openai-key') as HTMLInputElement).value).toBe('');
  });
});
