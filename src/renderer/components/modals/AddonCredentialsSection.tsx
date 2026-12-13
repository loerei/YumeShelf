import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AddonCredentialField } from '@yumeshelf/addons';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type { AddonCredentialsStatusIpcResult, ElectronAPI } from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';

export interface AddonCredentialsSectionProps {
  readonly addonId: string;
  readonly credentialsSchema: readonly AddonCredentialField[];
  readonly electronAPI?: Partial<ElectronAPI>;
  readonly strings: LocaleStrings;
}

type CredentialsFetchState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly error: string }
  | { readonly status: 'ready'; readonly data: AddonCredentialsStatusIpcResult };

type FieldPendingMode = 'saving' | 'clearing';

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

export function AddonCredentialsSection({
  addonId,
  credentialsSchema,
  electronAPI,
  strings,
}: AddonCredentialsSectionProps): React.ReactElement | null {
  const api: Partial<ElectronAPI> | undefined =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);

  const [fetchState, setFetchState] = useState<CredentialsFetchState>({ status: 'loading' });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pendingByField, setPendingByField] = useState<Record<string, FieldPendingMode>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const fetchSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const isComposingRef = useRef(false);
  const pendingByFieldRef = useRef<Record<string, FieldPendingMode>>({});
  pendingByFieldRef.current = pendingByField;
  const draftsRef = useRef<Record<string, string>>({});
  draftsRef.current = drafts;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
    };
  }, []);

  const executeStatusFetch = useCallback(
    async (isCancelled?: () => boolean) => {
      const reqId = ++fetchSeqRef.current;

      if (!api?.getAddonCredentialsStatus) {
        setFetchState({
          status: 'ready',
          data: { persistenceMode: 'os-keychain', configured: {} },
        });
        return;
      }

      setFetchState({ status: 'loading' });

      try {
        const result = await api.getAddonCredentialsStatus(addonId);
        if (isCancelled?.() || !mountedRef.current || reqId !== fetchSeqRef.current) return;
        setFetchState({
          status: 'ready',
          data: {
            persistenceMode:
              result?.persistenceMode === 'session-memory' ? 'session-memory' : 'os-keychain',
            configured: { ...(result?.configured ?? {}) },
          },
        });
      } catch (err) {
        if (isCancelled?.() || !mountedRef.current || reqId !== fetchSeqRef.current) return;
        const safeError = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
        setFetchState({
          status: 'error',
          error: safeError || strings.addons_credentials_load_error,
        });
      }
    },
    [addonId, api, strings.addons_credentials_load_error]
  );

  useEffect(() => {
    let cancelled = false;
    void executeStatusFetch(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [executeStatusFetch]);

  const handleRetry = () => {
    void executeStatusFetch();
  };

  const handleSaveField = async (key: string) => {
    if (pendingByFieldRef.current[key]) return;
    const rawValue = draftsRef.current[key] ?? '';
    if (rawValue.trim().length === 0) {
      setFieldErrors((prev) => ({
        ...prev,
        [key]: strings.addons_credentials_empty_value_error,
      }));
      return;
    }
    if (!api?.setAddonCredential) return;

    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setPendingByField((prev) => ({ ...prev, [key]: 'saving' }));

    try {
      await api.setAddonCredential(addonId, key, rawValue);
      if (!mountedRef.current) return;
      setDrafts((prev) => ({ ...prev, [key]: '' }));
      setFetchState((prev) => {
        if (prev.status !== 'ready') return prev;
        return {
          status: 'ready',
          data: {
            ...prev.data,
            configured: {
              ...prev.data.configured,
              [key]: true,
            },
          },
        };
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const safeError = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
      setFieldErrors((prev) => ({
        ...prev,
        [key]: formatTemplate(strings.addons_credentials_save_error, {
          error: safeError || 'Unknown error',
        }),
      }));
    } finally {
      if (mountedRef.current) {
        setPendingByField((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const handleClearField = async (key: string, isConfigured: boolean) => {
    if (pendingByFieldRef.current[key] || !isConfigured) return;
    if (!api?.deleteAddonCredential) return;

    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setPendingByField((prev) => ({ ...prev, [key]: 'clearing' }));

    try {
      await api.deleteAddonCredential(addonId, key);
      if (!mountedRef.current) return;
      setFetchState((prev) => {
        if (prev.status !== 'ready') return prev;
        return {
          status: 'ready',
          data: {
            ...prev.data,
            configured: {
              ...prev.data.configured,
              [key]: false,
            },
          },
        };
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const safeError = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
      setFieldErrors((prev) => ({
        ...prev,
        [key]: formatTemplate(strings.addons_credentials_clear_error, {
          error: safeError || 'Unknown error',
        }),
      }));
    } finally {
      if (mountedRef.current) {
        setPendingByField((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, key: string) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSaveField(key);
    }
  };

  if (credentialsSchema.length === 0) {
    return null;
  }

  return (
    <section className="addons-credentials-section" data-testid="addon-credentials-section">
      <div className="addons-credentials-header">
        <h3 className="addons-credentials-heading">{strings.addons_credentials_heading}</h3>
        {fetchState.status === 'ready' && (
          <span
            className={`addons-badge ${
              fetchState.data.persistenceMode === 'session-memory' ? 'is-warning' : ''
            }`}
            data-testid="addon-credentials-persistence-badge"
          >
            {fetchState.data.persistenceMode === 'session-memory'
              ? strings.addons_credentials_persistence_session
              : strings.addons_credentials_persistence_keychain}
          </span>
        )}
      </div>

      {fetchState.status === 'loading' && (
        <div
          className="addons-empty-state"
          role="status"
          data-testid="addon-credentials-loading"
        >
          {strings.addons_credentials_loading}
        </div>
      )}

      {fetchState.status === 'error' && (
        <div
          className="addons-banner is-error"
          role="alert"
          data-testid="addon-credentials-error"
        >
          <span>{fetchState.error}</span>
          <button
            type="button"
            className="addons-btn"
            data-testid="addon-credentials-retry-btn"
            onClick={handleRetry}
          >
            {strings.addons_retry}
          </button>
        </div>
      )}

      {fetchState.status === 'ready' && (
        <div className="addons-credentials-list" data-testid="addon-credentials-list">
          {credentialsSchema.map((field) => {
            const isConfigured = Boolean(fetchState.data.configured[field.key]);
            const pendingMode = pendingByField[field.key];
            const isFieldPending = Boolean(pendingMode);
            const draftValue = drafts[field.key] ?? '';
            const fieldError = fieldErrors[field.key];
            const inputId = `addon-credential-${addonId}-${field.key}`;

            return (
              <div
                key={field.key}
                className="addons-form-field addons-credential-row"
                data-testid={`addon-credential-field-${field.key}`}
              >
                <div className="addons-form-label-row">
                  <label htmlFor={inputId} className="addons-form-label">
                    {field.label}
                  </label>
                  <div className="addons-credential-badges">
                    {field.required && (
                      <span className="addons-badge">
                        {strings.addons_credentials_required_badge}
                      </span>
                    )}
                    <span
                      className={`addons-badge ${isConfigured ? 'is-update' : ''}`}
                      data-testid={`addon-credential-status-${field.key}`}
                    >
                      {isConfigured
                        ? strings.addons_credentials_configured
                        : strings.addons_credentials_not_configured}
                    </span>
                  </div>
                </div>

                {field.description && (
                  <span className="addons-row-notice">{field.description}</span>
                )}

                <div className="addons-credential-controls">
                  <input
                    id={inputId}
                    type="password"
                    autoComplete="new-password"
                    className="addons-form-input"
                    data-testid={`addon-credential-input-${field.key}`}
                    placeholder={
                      isConfigured
                        ? strings.addons_credentials_placeholder_configured
                        : strings.addons_credentials_placeholder
                    }
                    value={draftValue}
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      setDrafts((prev) => ({ ...prev, [field.key]: nextValue }));
                      if (fieldError) {
                        setFieldErrors((prev) => {
                          const next = { ...prev };
                          delete next[field.key];
                          return next;
                        });
                      }
                    }}
                    onCompositionStart={() => {
                      isComposingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      isComposingRef.current = false;
                    }}
                    onKeyDown={(e) => handleInputKeyDown(e, field.key)}
                  />

                  <button
                    type="button"
                    className="addons-btn is-primary"
                    data-testid={`addon-credential-save-${field.key}`}
                    aria-disabled={isFieldPending}
                    onClick={() => {
                      if (isFieldPending) return;
                      void handleSaveField(field.key);
                    }}
                  >
                    {pendingMode === 'saving'
                      ? strings.addons_credentials_saving
                      : strings.addons_credentials_save}
                  </button>

                  <button
                    type="button"
                    className="addons-btn is-danger"
                    data-testid={`addon-credential-clear-${field.key}`}
                    aria-disabled={isFieldPending || !isConfigured}
                    onClick={() => {
                      if (isFieldPending || !isConfigured) return;
                      void handleClearField(field.key, isConfigured);
                    }}
                  >
                    {pendingMode === 'clearing'
                      ? strings.addons_credentials_clearing
                      : strings.addons_credentials_clear}
                  </button>
                </div>

                {fieldError && (
                  <div
                    className="addons-banner is-error"
                    role="alert"
                    data-testid={`addon-credential-error-${field.key}`}
                  >
                    <span>{fieldError}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
