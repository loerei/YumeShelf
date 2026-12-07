import React, { useEffect, useRef, useState } from 'react';
import type { TranslationErrorCode, TranslationProviderId } from '@yumeshelf/translator/types';
import type {
  ElectronAPI,
  SaveEditorTranslationConfigStatus,
  TestSaveEditorTranslationPayload,
  TestSaveEditorTranslationResult,
  TranslationCacheStats,
  UpdateSaveEditorTranslationConfigPayload,
} from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import { BergamotModelPanel } from './BergamotModelPanel';
import { SettingInfoTooltip } from './SettingInfoTooltip';
import { MarqueeSelect, type MarqueeSelectOption } from '../MarqueeSelect';
import { useBergamotModels, type UseBergamotModelsResult } from './useBergamotModels';

export interface SettingsSaveEditorTabProps {
  strings: LocaleStrings;
  uiLanguage?: string;
  isOpen: boolean;
  electronAPI?: ElectronAPI;
  bergamot?: UseBergamotModelsResult;
  autoAllowLargeSaves: boolean;
  isUpdatingConfig: boolean;
  translationConfigStatus: SaveEditorTranslationConfigStatus | null;
  cacheStats: TranslationCacheStats | null;
  onUpdateDisplayConfig: (updates: { autoAllowLargeSaves?: boolean }) => void;
  onSaveTranslationConfig: (
    payload: UpdateSaveEditorTranslationConfigPayload
  ) => Promise<SaveEditorTranslationConfigStatus>;
  onTestTranslationProvider: (
    payload: TestSaveEditorTranslationPayload
  ) => Promise<TestSaveEditorTranslationResult>;
  onClearTranslationCache: () => Promise<{ ok: boolean; clearedEntries?: number; error?: string }>;
  onShowToast: (message: string) => void;
}

type SaveStatus = 'idle' | 'submitting' | 'success' | 'error';
type ByokProviderId = 'azure' | 'deepl' | 'openai';

const isByokProviderId = (p: TranslationProviderId): p is ByokProviderId =>
  p === 'azure' || p === 'deepl' || p === 'openai';

const EMPTY_API_KEY_DRAFTS: Record<ByokProviderId, string> = {
  azure: '',
  deepl: '',
  openai: '',
};

type TestResultState =
  | { ok: true; latencyMs: number }
  | { ok: false; errorCode?: TranslationErrorCode; message: string }
  | null;

const OPENAI_BASE_URL_PRESETS = [
  { label: 'OpenAI', url: 'https://api.openai.com/v1' },
  { label: 'Ollama', url: 'http://localhost:11434/v1' },
] as const;

export function SettingsSaveEditorTab({
  strings,
  uiLanguage,
  isOpen,
  electronAPI,
  bergamot,
  autoAllowLargeSaves,
  isUpdatingConfig,
  translationConfigStatus,
  cacheStats,
  onUpdateDisplayConfig,
  onSaveTranslationConfig,
  onTestTranslationProvider,
  onClearTranslationCache,
  onShowToast,
}: SettingsSaveEditorTabProps): React.JSX.Element {
  const internalBergamotModels = useBergamotModels({
    electronAPI,
    isOpen: bergamot ? false : isOpen,
  });
  const bergamotModels = bergamot ?? internalBergamotModels;
  const [provider, setProvider] = useState<TranslationProviderId>(
    translationConfigStatus?.config.provider ?? 'google-gtx'
  );
  const [azureRegion, setAzureRegion] = useState(
    translationConfigStatus?.config.azure?.region ?? ''
  );
  const [azureEndpoint, setAzureEndpoint] = useState(
    translationConfigStatus?.config.azure?.endpoint ?? ''
  );
  const [deeplTier, setDeeplTier] = useState<'auto' | 'free' | 'pro'>(
    translationConfigStatus?.config.deepl?.tier ?? 'auto'
  );
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState(
    translationConfigStatus?.config.openai?.baseUrl ?? ''
  );
  const [openaiModel, setOpenaiModel] = useState(
    translationConfigStatus?.config.openai?.model ?? ''
  );
  const [apiKeyDrafts, setApiKeyDrafts] =
    useState<Record<ByokProviderId, string>>(EMPTY_API_KEY_DRAFTS);
  const apiKey = !isByokProviderId(provider) ? '' : apiKeyDrafts[provider];
  const setCurrentApiKey = (nextValue: string) => {
    if (!isByokProviderId(provider)) return;
    setApiKeyDrafts((prev) => ({ ...prev, [provider]: nextValue }));
  };
  const [baseUrlMenuOpen, setBaseUrlMenuOpen] = useState(false);
  const [baseUrlActiveIdx, setBaseUrlActiveIdx] = useState(-1);

  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResultState>(null);

  const [confirmingClearCache, setConfirmingClearCache] = useState(false);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [clearCacheError, setClearCacheError] = useState<string | null>(null);

  const isSaving = saveStatus === 'submitting';
  const testSeqRef = useRef(0);
  const isComposingRef = useRef(false);

  const clearCacheBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmClearCacheBtnRef = useRef<HTMLButtonElement | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);

  // Sync non-secret config fields when hydrated from Main
  useEffect(() => {
    if (!translationConfigStatus) return;
    const cfg = translationConfigStatus.config;
    setProvider(cfg.provider);
    setAzureRegion(cfg.azure?.region ?? '');
    setAzureEndpoint(cfg.azure?.endpoint ?? '');
    setDeeplTier(cfg.deepl?.tier ?? 'auto');
    setOpenaiBaseUrl(cfg.openai?.baseUrl ?? '');
    setOpenaiModel(cfg.openai?.model ?? '');
  }, [translationConfigStatus]);

  // Clear unsubmitted apiKey draft and transient test/error state when modal closes
  useEffect(() => {
    if (!isOpen) {
      testSeqRef.current += 1;
      setApiKeyDrafts(EMPTY_API_KEY_DRAFTS);
      setBaseUrlMenuOpen(false);
      setBaseUrlActiveIdx(-1);
      setTestResult(null);
      setIsTesting(false);
      setSaveStatus('idle');
      setSaveError(null);
      setConfirmingClearCache(false);
      setClearCacheError(null);
    }
  }, [isOpen]);

  const isByokProvider = isByokProviderId(provider);
  const isKeyConfigured =
    isByokProvider && Boolean(translationConfigStatus?.configured?.[provider]);
  const showSessionMemoryWarning =
    isByokProvider && translationConfigStatus?.persistenceMode === 'session-memory';

  const buildPayload = (includeClearKey = false): UpdateSaveEditorTranslationConfigPayload => {
    const trimmedKey = apiKey.trim();
    return {
      provider,
      ...(provider === 'azure'
        ? {
            azure: {
              region: azureRegion.trim(),
              ...(azureEndpoint.trim() ? { endpoint: azureEndpoint.trim() } : {}),
            },
          }
        : {}),
      ...(provider === 'deepl'
        ? {
            deepl: {
              tier: deeplTier,
            },
          }
        : {}),
      ...(provider === 'openai'
        ? {
            openai: {
              baseUrl: openaiBaseUrl.trim(),
              model: openaiModel.trim(),
            },
          }
        : {}),
      ...(trimmedKey.length > 0 && !includeClearKey ? { apiKey: trimmedKey } : {}),
      ...(includeClearKey ? { clearApiKey: true } : {}),
    };
  };

  const handleProviderChange = (nextProvider: TranslationProviderId) => {
    testSeqRef.current += 1;
    setProvider(nextProvider);
    setBaseUrlMenuOpen(false);
    setBaseUrlActiveIdx(-1);
    setTestResult(null);
    setIsTesting(false);
    setSaveStatus('idle');
    setSaveError(null);
  };

  const handleSave = async () => {
    if (isSaving) return;
    setSaveStatus('submitting');
    setSaveError(null);
    try {
      await onSaveTranslationConfig(buildPayload(false));
      setSaveStatus('success');
      setCurrentApiKey('');
      onShowToast(
        strings.setting_save_editor_saved_toast || 'Save Editor translation settings saved'
      );
      if (provider === 'bergamot' && isOpen) {
        void bergamotModels.refresh();
      }
    } catch (err) {
      setSaveStatus('error');
      setSaveError(
        err instanceof Error && err.message
          ? err.message
          : strings.setting_save_editor_save_error || 'Failed to save translation settings.'
      );
    }
  };

  const handleClearKey = async () => {
    if (isSaving) return;
    setSaveStatus('submitting');
    setSaveError(null);
    try {
      await onSaveTranslationConfig(buildPayload(true));
      setSaveStatus('success');
      setCurrentApiKey('');
      onShowToast(strings.setting_save_editor_key_cleared_toast || 'API key cleared');
      queueMicrotask(() => apiKeyInputRef.current?.focus());
    } catch (err) {
      setSaveStatus('error');
      setSaveError(
        err instanceof Error && err.message
          ? err.message
          : strings.setting_save_editor_save_error || 'Failed to clear API key.'
      );
    }
  };

  const handleTestConnection = async () => {
    if (isTesting) return;
    const seq = ++testSeqRef.current;
    setIsTesting(true);
    setTestResult(null);
    try {
      const result = await onTestTranslationProvider(buildPayload(false));
      if (testSeqRef.current !== seq) return;
      setTestResult(result);
    } catch (err) {
      if (testSeqRef.current !== seq) return;
      setTestResult({
        ok: false,
        message:
          err instanceof Error && err.message
            ? err.message
            : strings.setting_save_editor_test_failed || 'Connection test failed.',
      });
    } finally {
      if (testSeqRef.current === seq) {
        setIsTesting(false);
        if (provider === 'bergamot') {
          void bergamotModels.refresh();
        }
      }
    }
  };

  const handleByokInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) {
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSave();
    }
  };

  const handleOpenClearConfirm = () => {
    setConfirmingClearCache(true);
    setClearCacheError(null);
    queueMicrotask(() => confirmClearCacheBtnRef.current?.focus());
  };

  const handleCancelClearConfirm = () => {
    if (isClearingCache) return;
    setConfirmingClearCache(false);
    queueMicrotask(() => clearCacheBtnRef.current?.focus());
  };

  const handleConfirmClearCache = async () => {
    if (isClearingCache) return;
    setIsClearingCache(true);
    setClearCacheError(null);
    try {
      const res = await onClearTranslationCache();
      if (res && res.ok) {
        setConfirmingClearCache(false);
        onShowToast(
          strings.setting_save_editor_cache_cleared_toast || 'Translation cache cleared'
        );
        queueMicrotask(() => clearCacheBtnRef.current?.focus());
      } else {
        setConfirmingClearCache(false);
        setClearCacheError(
          res?.error ||
            strings.setting_save_editor_cache_clear_error ||
            'Failed to clear translation cache.'
        );
        queueMicrotask(() => clearCacheBtnRef.current?.focus());
      }
    } catch (err) {
      setConfirmingClearCache(false);
      setClearCacheError(
        err instanceof Error && err.message
          ? err.message
          : strings.setting_save_editor_cache_clear_error || 'Failed to clear translation cache.'
      );
      queueMicrotask(() => clearCacheBtnRef.current?.focus());
    } finally {
      setIsClearingCache(false);
    }
  };

  const keyPlaceholder = isKeyConfigured
    ? strings.setting_save_editor_key_configured_placeholder || '•••••••••••••••• (Saved)'
    : provider === 'azure'
      ? strings.setting_save_editor_azure_key_placeholder || 'Enter subscription key'
      : provider === 'deepl'
        ? strings.setting_save_editor_deepl_key_placeholder || 'Enter DeepL API key'
        : strings.setting_save_editor_openai_key_placeholder || 'Optional for local servers';

  const cachedEntriesCount = cacheStats?.totalEntries ?? 0;

  const providerOptions: readonly MarqueeSelectOption<TranslationProviderId>[] = [
    {
      value: 'google-gtx',
      label:
        strings.setting_save_editor_provider_google || 'Default (Google Translate - Free)',
    },
    {
      value: 'azure',
      label: strings.setting_save_editor_provider_azure || 'Azure Translator (BYOK)',
    },
    {
      value: 'deepl',
      label: strings.setting_save_editor_provider_deepl || 'DeepL (BYOK)',
    },
    {
      value: 'openai',
      label:
        strings.setting_save_editor_provider_openai || 'OpenAI-Compatible (BYOK / Local LLM)',
    },
    {
      value: 'bergamot',
      label:
        strings.setting_save_editor_provider_bergamot || 'Recommended: Offline MT (Bergamot)',
    },
  ];

  return (
    <div
      id="settings-panel-save-editor"
      role="tabpanel"
      aria-labelledby="settings-tab-save-editor"
      className="settings-tab-panel"
    >
      <div className="setting-item">
        <div className="setting-label-with-info">
          <label htmlFor="auto-allow-large-saves-select">
            {strings.setting_auto_allow_large_saves_label ||
              'Always Allow Large Saves (>64 MB)'}
          </label>
          <SettingInfoTooltip
            text={
              strings.setting_auto_allow_large_saves_info ||
              'Very large save files can take longer to open and use more memory while editing.'
            }
          />
        </div>
        <div className="setting-control-zone">
          <select
            id="auto-allow-large-saves-select"
            value={autoAllowLargeSaves ? 'on' : 'off'}
            aria-disabled={isUpdatingConfig}
            style={isUpdatingConfig ? { pointerEvents: 'none', opacity: 0.6 } : undefined}
            onChange={(e) =>
              onUpdateDisplayConfig({
                autoAllowLargeSaves: e.target.value === 'on',
              })
            }
          >
            <option value="off">{strings.option_off || 'Off'}</option>
            <option value="on">{strings.option_on || 'On'}</option>
          </select>
        </div>
      </div>

      <div className="setting-item">
        <div className="setting-label-with-info">
          <label htmlFor="save-editor-translation-provider-select">
            {strings.setting_save_editor_provider_label || 'Translation Provider'}
          </label>
          <SettingInfoTooltip
            text={
              strings.setting_save_editor_provider_info ||
              'Choose the translation service used for Save Editor field labels. Bergamot (Recommended): free offline local models, no API key or rate limits. Azure: 2M chars/month free (card required). DeepL: 1M chars lifetime free (no card required).'
            }
          />
        </div>
        <div className="setting-control-zone">
          <MarqueeSelect
            id="save-editor-translation-provider-select"
            ariaLabel={strings.setting_save_editor_provider_label || 'Translation Provider'}
            value={provider}
            options={providerOptions}
            onChange={(next) => handleProviderChange(next)}
          />
        </div>
      </div>

      {provider === 'bergamot' && (
        <BergamotModelPanel
          strings={strings}
          uiLanguage={uiLanguage}
          isOpen={isOpen}
          models={bergamotModels.models}
          downloadProgressByPair={bergamotModels.downloadProgressByPair}
          runtimeStatus={bergamotModels.runtimeStatus}
          isLoading={bergamotModels.isLoading}
          loadError={bergamotModels.loadError}
          actionError={bergamotModels.actionError}
          pendingActionByPair={bergamotModels.pendingActionByPair}
          isUnloading={bergamotModels.isUnloading}
          onRefresh={bergamotModels.refresh}
          onDownloadModel={bergamotModels.downloadModel}
          onCancelDownload={bergamotModels.cancelDownload}
          onDeleteModel={bergamotModels.deleteModel}
          onUnloadWorker={bergamotModels.unloadWorker}
        />
      )}

      {(provider === 'azure' || provider === 'deepl') && (
        <p className="settings-save-editor-provider-hint">
          {provider === 'azure'
            ? strings.setting_save_editor_provider_azure_hint ||
              'Free tier: 2M characters/month (card required).'
            : strings.setting_save_editor_provider_deepl_hint ||
              'Free tier: 1M characters lifetime (no card required).'}
        </p>
      )}

      {showSessionMemoryWarning && (
        <div className="settings-save-editor-banner" role="status">
          {strings.setting_save_editor_session_memory_warning ||
            'OS secure storage is unavailable. Entered API keys are kept in memory for this session only and will not be saved to disk.'}
        </div>
      )}

      {provider === 'azure' && (
        <>
          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-azure-key">
              {strings.setting_save_editor_azure_key_label || 'Subscription Key'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row">
              <input
                ref={apiKeyInputRef}
                id="save-editor-azure-key"
                type="password"
                className="settings-save-editor-input"
                value={apiKey}
                placeholder={keyPlaceholder}
                autoComplete="off"
                onChange={(e) => setCurrentApiKey(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleByokInputKeyDown}
              />
              {isKeyConfigured && (
                <button
                  type="button"
                  className="secondary-btn"
                  aria-disabled={isSaving}
                  onClick={() => void handleClearKey()}
                >
                  {strings.setting_save_editor_clear_key || 'Clear Key'}
                </button>
              )}
            </div>
          </div>

          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-azure-region">
              {strings.setting_save_editor_azure_region_label || 'Region'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row">
              <input
                id="save-editor-azure-region"
                type="text"
                className="settings-save-editor-input"
                value={azureRegion}
                placeholder={
                  strings.setting_save_editor_azure_region_placeholder || 'e.g. eastus or global'
                }
                onChange={(e) => setAzureRegion(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleByokInputKeyDown}
              />
            </div>
          </div>

          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-azure-endpoint">
              {strings.setting_save_editor_azure_endpoint_label || 'Custom Endpoint (Optional)'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row">
              <input
                id="save-editor-azure-endpoint"
                type="text"
                className="settings-save-editor-input"
                value={azureEndpoint}
                placeholder="https://..."
                onChange={(e) => setAzureEndpoint(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleByokInputKeyDown}
              />
            </div>
          </div>
        </>
      )}

      {provider === 'deepl' && (
        <>
          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-deepl-key">
              {strings.setting_save_editor_deepl_key_label || 'API Key'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row">
              <input
                ref={apiKeyInputRef}
                id="save-editor-deepl-key"
                type="password"
                className="settings-save-editor-input"
                value={apiKey}
                placeholder={keyPlaceholder}
                autoComplete="off"
                onChange={(e) => setCurrentApiKey(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleByokInputKeyDown}
              />
              {isKeyConfigured && (
                <button
                  type="button"
                  className="secondary-btn"
                  aria-disabled={isSaving}
                  onClick={() => void handleClearKey()}
                >
                  {strings.setting_save_editor_clear_key || 'Clear Key'}
                </button>
              )}
            </div>
          </div>

          <div className="setting-item">
            <label htmlFor="save-editor-deepl-tier">
              {strings.setting_save_editor_deepl_tier_label || 'API Tier'}
            </label>
            <div className="setting-control-zone">
              <select
                id="save-editor-deepl-tier"
                value={deeplTier}
                onChange={(e) => setDeeplTier(e.target.value as 'auto' | 'free' | 'pro')}
              >
                <option value="auto">
                  {strings.setting_save_editor_deepl_tier_auto || 'Auto-detect (:fx)'}
                </option>
                <option value="free">
                  {strings.setting_save_editor_deepl_tier_free || 'Free'}
                </option>
                <option value="pro">
                  {strings.setting_save_editor_deepl_tier_pro || 'Pro'}
                </option>
              </select>
            </div>
          </div>
        </>
      )}

      {provider === 'openai' && (
        <>
          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-openai-base-url">
              {strings.setting_save_editor_openai_base_url_label || 'Base URL'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row settings-save-editor-combobox">
              <input
                id="save-editor-openai-base-url"
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={baseUrlMenuOpen}
                aria-controls="save-editor-openai-base-url-listbox"
                aria-activedescendant={
                  baseUrlMenuOpen && baseUrlActiveIdx >= 0
                    ? `save-editor-openai-base-url-option-${baseUrlActiveIdx}`
                    : undefined
                }
                className="settings-save-editor-input"
                value={openaiBaseUrl}
                placeholder={
                  strings.setting_save_editor_openai_base_url_placeholder ||
                  'https://api.openai.com/v1 or http://localhost:11434/v1'
                }
                onFocus={() => {
                  setBaseUrlMenuOpen(true);
                  setBaseUrlActiveIdx(-1);
                }}
                onBlur={() => {
                  setBaseUrlMenuOpen(false);
                  setBaseUrlActiveIdx(-1);
                }}
                onChange={(e) => setOpenaiBaseUrl(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (isComposingRef.current || e.nativeEvent.isComposing) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setBaseUrlMenuOpen(true);
                    setBaseUrlActiveIdx((prev) => (prev + 1) % OPENAI_BASE_URL_PRESETS.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setBaseUrlMenuOpen(true);
                    setBaseUrlActiveIdx((prev) =>
                      prev <= 0 ? OPENAI_BASE_URL_PRESETS.length - 1 : prev - 1
                    );
                    return;
                  }
                  if (e.key === 'Escape' && baseUrlMenuOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    setBaseUrlMenuOpen(false);
                    setBaseUrlActiveIdx(-1);
                    return;
                  }
                  if (e.key === 'Enter' && baseUrlMenuOpen && baseUrlActiveIdx >= 0) {
                    e.preventDefault();
                    setOpenaiBaseUrl(OPENAI_BASE_URL_PRESETS[baseUrlActiveIdx].url);
                    setBaseUrlMenuOpen(false);
                    setBaseUrlActiveIdx(-1);
                    return;
                  }
                  handleByokInputKeyDown(e);
                }}
              />
              {baseUrlMenuOpen && (
                <div
                  id="save-editor-openai-base-url-listbox"
                  role="listbox"
                  className="settings-save-editor-combobox-list"
                >
                  {OPENAI_BASE_URL_PRESETS.map((preset, idx) => (
                    <button
                      key={preset.url}
                      id={`save-editor-openai-base-url-option-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={openaiBaseUrl.trim() === preset.url}
                      className={`settings-save-editor-combobox-option${
                        baseUrlActiveIdx === idx ? ' is-active' : ''
                      }`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setOpenaiBaseUrl(preset.url);
                        setBaseUrlMenuOpen(false);
                        setBaseUrlActiveIdx(-1);
                      }}
                    >
                      <span className="settings-save-editor-combobox-label">{preset.label}</span>
                      <span className="settings-save-editor-combobox-url">{preset.url}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-openai-model">
              {strings.setting_save_editor_openai_model_label || 'Model'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row">
              <input
                id="save-editor-openai-model"
                type="text"
                className="settings-save-editor-input"
                value={openaiModel}
                placeholder={
                  strings.setting_save_editor_openai_model_placeholder || 'e.g. gpt-4o-mini'
                }
                onChange={(e) => setOpenaiModel(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleByokInputKeyDown}
              />
            </div>
          </div>

          <div className="setting-item setting-item-field">
            <label htmlFor="save-editor-openai-key">
              {strings.setting_save_editor_openai_key_label || 'API Key (Optional)'}
            </label>
            <div className="setting-control-zone settings-save-editor-input-row">
              <input
                ref={apiKeyInputRef}
                id="save-editor-openai-key"
                type="password"
                className="settings-save-editor-input"
                value={apiKey}
                placeholder={keyPlaceholder}
                autoComplete="off"
                onChange={(e) => setCurrentApiKey(e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleByokInputKeyDown}
              />
              {isKeyConfigured && (
                <button
                  type="button"
                  className="secondary-btn"
                  aria-disabled={isSaving}
                  onClick={() => void handleClearKey()}
                >
                  {strings.setting_save_editor_clear_key || 'Clear Key'}
                </button>
              )}
            </div>
          </div>
        </>
      )}

      <div className="setting-item">
        <span className="setting-label">
          {strings.setting_save_editor_actions_label || 'Provider Actions'}
        </span>
        <div className="setting-control-zone settings-save-editor-actions">
          <button
            type="button"
            className="primary-btn"
            aria-disabled={isSaving}
            onClick={() => void handleSave()}
          >
            {isSaving
              ? strings.setting_save_editor_saving || 'Saving...'
              : strings.setting_save_editor_save || 'Save'}
          </button>
          <button
            type="button"
            className="secondary-btn"
            aria-disabled={isTesting}
            onClick={() => void handleTestConnection()}
          >
            {isTesting
              ? strings.setting_save_editor_testing || 'Testing...'
              : strings.setting_save_editor_test_connection || 'Test Connection'}
          </button>
        </div>
      </div>

      {saveStatus === 'error' && saveError && (
        <div className="settings-save-editor-feedback" role="alert">
          {saveError}
        </div>
      )}

      {testResult && (
        <div
          className="settings-save-editor-feedback"
          role={testResult.ok ? 'status' : 'alert'}
        >
          {testResult.ok
            ? (
                strings.setting_save_editor_test_success || 'Connected ({latency} ms)'
              ).replace('{latency}', String(testResult.latencyMs))
            : testResult.errorCode
              ? `${testResult.errorCode}: ${testResult.message}`
              : testResult.message}
        </div>
      )}

      <div className="setting-item">
        <div className="setting-label-with-info">
          <span className="setting-label">
            {strings.setting_save_editor_cache_label || 'Translation Cache'}
          </span>
          <span className="settings-save-editor-cache-count">
            {(
              strings.setting_save_editor_cache_entries || '{count} cached entries'
            ).replace('{count}', String(cachedEntriesCount))}
          </span>
        </div>
        <div className="setting-control-zone settings-save-editor-actions">
          {!confirmingClearCache ? (
            <button
              ref={clearCacheBtnRef}
              type="button"
              className="secondary-btn"
              onClick={handleOpenClearConfirm}
            >
              {strings.setting_save_editor_clear_cache || 'Clear Cache'}
            </button>
          ) : (
            <>
              <button
                ref={confirmClearCacheBtnRef}
                type="button"
                className="secondary-btn danger-btn"
                aria-disabled={isClearingCache}
                onClick={() => void handleConfirmClearCache()}
              >
                {isClearingCache
                  ? strings.setting_save_editor_clearing_cache || 'Clearing...'
                  : strings.setting_save_editor_confirm || 'Confirm'}
              </button>
              <button
                type="button"
                className="secondary-btn"
                aria-disabled={isClearingCache}
                onClick={handleCancelClearConfirm}
              >
                {strings.setting_save_editor_cancel || 'Cancel'}
              </button>
            </>
          )}
        </div>
      </div>

      {clearCacheError && (
        <div className="settings-save-editor-feedback" role="alert">
          {clearCacheError}
        </div>
      )}
    </div>
  );
}
