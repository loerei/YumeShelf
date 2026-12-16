import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AddonActionInputField, AddonActionSpec, AddonCredentialField } from '@yumeshelf/addons';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type { ElectronAPI } from '../../../shared/types/ipc';
import { useLocaleStrings } from '../../i18n/locale-strings';
import { Modal } from './Modal';

export interface AddonTaskInputModalProps {
  readonly isOpen: boolean;
  readonly gameKey: string;
  readonly gameName: string;
  readonly addonId: string;
  readonly addonName: string;
  readonly action: AddonActionSpec;
  readonly credentialsSchema?: readonly AddonCredentialField[];
  readonly fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  readonly electronAPI?: Partial<ElectronAPI>;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly onClose: () => void;
  readonly onOpenCredentialSettings: (addonId: string) => void;
}

type FormFieldValue = string | boolean;

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

function buildInitialFormValues(
  schema: readonly AddonActionInputField[] | undefined
): Record<string, FormFieldValue> {
  const result: Record<string, FormFieldValue> = {};
  if (!schema) return result;
  for (const field of schema) {
    if (field.type === 'boolean') {
      result[field.key] = typeof field.default === 'boolean' ? field.default : false;
    } else if (field.type === 'number') {
      result[field.key] =
        typeof field.default === 'number' && Number.isFinite(field.default)
          ? String(field.default)
          : '';
    } else if (field.type === 'select') {
      result[field.key] =
        typeof field.default === 'string' ? field.default : (field.options?.[0] ?? '');
    } else {
      result[field.key] = typeof field.default === 'string' ? field.default : '';
    }
  }
  return result;
}

function extractAddonErrorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  for (const known of [
    'CREDENTIAL_MISSING',
    'TASK_GAME_ACTIVE_CONFLICT',
    'TASK_QUEUE_FULL',
    'TASK_INVALID_INPUT',
  ]) {
    if (msg.includes(known)) return known;
  }
  return null;
}

export function AddonTaskInputModal({
  isOpen,
  gameKey,
  gameName,
  addonId,
  addonName,
  action,
  credentialsSchema,
  fallbackFocusRef,
  electronAPI,
  showToast,
  onClose,
  onOpenCredentialSettings,
}: AddonTaskInputModalProps): React.ReactElement | null {
  const strings = useLocaleStrings();
  const api: Partial<ElectronAPI> | undefined =
    electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);

  const schema = action.inputSchema ?? [];
  const requiredCredentialFields = useMemo(
    () => (credentialsSchema ?? []).filter((f) => f.required),
    [credentialsSchema]
  );

  const [values, setValues] = useState<Record<string, FormFieldValue>>(() =>
    buildInitialFormValues(schema)
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [missingCredentials, setMissingCredentials] = useState<readonly string[]>([]);
  const [hasMissingCredentialsError, setHasMissingCredentialsError] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isComposingRef = useRef(false);
  const isSubmittingRef = useRef(false);
  const mountedRef = useRef(true);
  const credFetchSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      credFetchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setValues(buildInitialFormValues(action.inputSchema));
    setFieldErrors({});
    setSubmitError(null);
    setHasMissingCredentialsError(false);
    setMissingCredentials([]);
  }, [isOpen, addonId, action]);

  useEffect(() => {
    if (!isOpen || requiredCredentialFields.length === 0 || !api?.getAddonCredentialsStatus) {
      setMissingCredentials([]);
      return;
    }

    let cancelled = false;
    const reqId = ++credFetchSeqRef.current;

    void Promise.resolve(api.getAddonCredentialsStatus(addonId))
      .then((status) => {
        if (cancelled || !mountedRef.current || reqId !== credFetchSeqRef.current) return;
        const configured = status?.configured ?? {};
        const missing = requiredCredentialFields
          .filter((field) => !configured[field.key])
          .map((field) => field.label);
        setMissingCredentials(missing);
      })
      .catch(() => {
        if (cancelled || !mountedRef.current || reqId !== credFetchSeqRef.current) return;
        setMissingCredentials([]);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, addonId, requiredCredentialFields, api]);

  const isImeComposing = (e: React.KeyboardEvent): boolean =>
    Boolean(e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isImeComposing(e)) return;
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleFieldChange = (key: string, nextValue: FormFieldValue) => {
    setValues((prev) => ({ ...prev, [key]: nextValue }));
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (submitError) setSubmitError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;

    const nextErrors: Record<string, string> = {};
    const typedInputs: Record<string, string | number | boolean> = {};

    for (const field of schema) {
      const raw = values[field.key];
      if (field.type === 'boolean') {
        typedInputs[field.key] = Boolean(raw);
      } else if (field.type === 'number') {
        const str = typeof raw === 'string' ? raw.trim() : '';
        if (str === '') {
          if (field.required) {
            nextErrors[field.key] = formatTemplate(strings.addons_task_modal_required_error, {
              field: field.label,
            });
          }
        } else {
          const num = Number(str);
          if (!Number.isFinite(num)) {
            nextErrors[field.key] = formatTemplate(strings.addons_task_modal_invalid_number_error, {
              field: field.label,
            });
          } else {
            typedInputs[field.key] = num;
          }
        }
      } else if (field.type === 'select') {
        const str = typeof raw === 'string' ? raw : '';
        if (field.required && str.trim() === '') {
          nextErrors[field.key] = formatTemplate(strings.addons_task_modal_required_error, {
            field: field.label,
          });
        } else if (str !== '') {
          typedInputs[field.key] = str;
        }
      } else {
        const str = typeof raw === 'string' ? raw : '';
        if (field.required && str.trim() === '') {
          nextErrors[field.key] = formatTemplate(strings.addons_task_modal_required_error, {
            field: field.label,
          });
        } else if (str !== '' || field.default !== undefined) {
          typedInputs[field.key] = str;
        }
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    if (!api?.runAddonTask) return;

    setFieldErrors({});
    setSubmitError(null);
    isSubmittingRef.current = true;
    setIsSubmitting(true);

    try {
      await api.runAddonTask({
        gameKey,
        addonId,
        actionId: action.id,
        inputs: typedInputs,
      });
      if (!mountedRef.current) return;
      showToast?.(
        formatTemplate(strings.addons_task_started_toast, {
          action: action.label,
          game: gameName || gameKey,
        })
      );
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = extractAddonErrorCode(err);
      if (code === 'CREDENTIAL_MISSING') {
        setHasMissingCredentialsError(true);
      } else if (code === 'TASK_GAME_ACTIVE_CONFLICT') {
        setSubmitError(strings.addons_task_error_game_active);
      } else if (code === 'TASK_QUEUE_FULL') {
        setSubmitError(strings.addons_task_error_queue_full);
      } else if (code === 'TASK_INVALID_INPUT') {
        setSubmitError(strings.addons_task_error_invalid_input);
      } else {
        const safeErr = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
        setSubmitError(
          formatTemplate(strings.addons_task_error_generic, {
            error: safeErr || 'Unknown error',
          })
        );
      }
    } finally {
      isSubmittingRef.current = false;
      if (mountedRef.current) {
        setIsSubmitting(false);
      }
    }
  };

  const showMissingCredsBanner = missingCredentials.length > 0 || hasMissingCredentialsError;
  const modalTitle = formatTemplate(strings.addons_task_modal_title, {
    addon: addonName,
    action: action.label,
  });

  return (
    <Modal
      modalType="addon-task-input"
      isOpen={isOpen}
      onClose={onClose}
      title={modalTitle}
      panelClassName="addons-task-input-modal-panel"
      fallbackFocusRef={fallbackFocusRef}
    >
      <Modal.Header>{modalTitle}</Modal.Header>
      <form
        className="addons-task-input-form"
        data-testid="addon-task-input-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
      >
        <Modal.Body>
          <p className="addons-row-notice">
            {formatTemplate(strings.addons_task_modal_game_label, {
              game: gameName || gameKey,
            })}
          </p>
          {action.description && <p className="addons-row-notice">{action.description}</p>}

          {showMissingCredsBanner && (
            <div
              className="addons-banner is-error"
              role="alert"
              data-testid="addon-task-missing-credentials-banner"
            >
              <span>
                {missingCredentials.length > 0
                  ? formatTemplate(strings.addons_task_modal_missing_credentials, {
                      fields: missingCredentials.join(', '),
                    })
                  : strings.addons_task_modal_missing_credentials_generic}
              </span>
              <button
                type="button"
                className="addons-btn is-primary"
                data-testid="addon-task-open-credentials-btn"
                onClick={() => onOpenCredentialSettings(addonId)}
              >
                {strings.addons_task_modal_open_settings}
              </button>
            </div>
          )}

          {submitError && (
            <div
              className="addons-banner is-error"
              role="alert"
              data-testid="addon-task-submit-error"
            >
              <span>{submitError}</span>
            </div>
          )}

          <div className="addons-task-input-fields">
            {schema.map((field) => {
              const inputId = `addon-task-input-${addonId}-${action.id}-${field.key}`;
              const currentVal = values[field.key];
              const errorMsg = fieldErrors[field.key];

              if (field.type === 'boolean') {
                return (
                  <div key={field.key} className="addons-form-field">
                    <label className="addons-checkbox-label" htmlFor={inputId}>
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={Boolean(currentVal)}
                        onChange={(e) => handleFieldChange(field.key, e.target.checked)}
                      />
                      <span>{field.label}</span>
                    </label>
                    {field.description && (
                      <span className="addons-row-notice">{field.description}</span>
                    )}
                    {errorMsg && (
                      <p className="addons-form-error" role="alert">
                        {errorMsg}
                      </p>
                    )}
                  </div>
                );
              }

              if (field.type === 'select') {
                return (
                  <div key={field.key} className="addons-form-field">
                    <label htmlFor={inputId} className="addons-form-label">
                      {field.label}
                    </label>
                    <select
                      id={inputId}
                      className="addons-form-input"
                      aria-invalid={Boolean(errorMsg) || undefined}
                      value={typeof currentVal === 'string' ? currentVal : ''}
                      onChange={(e) => handleFieldChange(field.key, e.target.value)}
                    >
                      {(field.options ?? []).map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                    {field.description && (
                      <span className="addons-row-notice">{field.description}</span>
                    )}
                    {errorMsg && (
                      <p
                        className="addons-form-error"
                        role="alert"
                        data-testid={`addon-task-field-error-${field.key}`}
                      >
                        {errorMsg}
                      </p>
                    )}
                  </div>
                );
              }

              if (field.type === 'number') {
                return (
                  <div key={field.key} className="addons-form-field">
                    <label htmlFor={inputId} className="addons-form-label">
                      {field.label}
                    </label>
                    <input
                      id={inputId}
                      type="number"
                      className="addons-form-input"
                      aria-invalid={Boolean(errorMsg) || undefined}
                      value={typeof currentVal === 'string' ? currentVal : ''}
                      onChange={(e) => handleFieldChange(field.key, e.target.value)}
                      onCompositionStart={() => {
                        isComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        isComposingRef.current = false;
                      }}
                      onKeyDown={handleInputKeyDown}
                    />
                    {field.description && (
                      <span className="addons-row-notice">{field.description}</span>
                    )}
                    {errorMsg && (
                      <p
                        className="addons-form-error"
                        role="alert"
                        data-testid={`addon-task-field-error-${field.key}`}
                      >
                        {errorMsg}
                      </p>
                    )}
                  </div>
                );
              }

              return (
                <div key={field.key} className="addons-form-field">
                  <label htmlFor={inputId} className="addons-form-label">
                    {field.label}
                  </label>
                  <input
                    id={inputId}
                    type="text"
                    className="addons-form-input"
                    aria-invalid={Boolean(errorMsg) || undefined}
                    value={typeof currentVal === 'string' ? currentVal : ''}
                    onChange={(e) => handleFieldChange(field.key, e.target.value)}
                    onCompositionStart={() => {
                      isComposingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      isComposingRef.current = false;
                    }}
                    onKeyDown={handleInputKeyDown}
                  />
                  {field.description && (
                    <span className="addons-row-notice">{field.description}</span>
                  )}
                  {errorMsg && (
                    <p
                      className="addons-form-error"
                      role="alert"
                      data-testid={`addon-task-field-error-${field.key}`}
                    >
                      {errorMsg}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </Modal.Body>
        <Modal.Footer>
          <button
            type="button"
            className="secondary-btn"
            onClick={onClose}
          >
            {strings.addons_task_modal_cancel}
          </button>
          <button
            type="submit"
            className="addons-btn is-primary"
            data-testid="addon-task-run-btn"
            aria-disabled={isSubmitting}
            onClick={(e) => {
              if (isSubmitting) {
                e.preventDefault();
              }
            }}
          >
            {isSubmitting ? strings.addons_task_modal_running : strings.addons_task_modal_run}
          </button>
        </Modal.Footer>
      </form>
    </Modal>
  );
}
