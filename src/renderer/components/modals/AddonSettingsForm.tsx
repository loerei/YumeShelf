import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AddonConfigField } from '@yumeshelf/addons';
import type { LocaleStrings } from '../../i18n/locale-strings';

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeSettingKey(key: string): boolean {
  const trimmed = key.trim();
  return (
    trimmed.length > 0 &&
    !FORBIDDEN_RECORD_KEYS.has(key) &&
    !FORBIDDEN_RECORD_KEYS.has(trimmed)
  );
}

export type AddonSettingsMap = Record<string, string | number | boolean>;

export interface AddonSettingsFormProps {
  readonly addonId: string;
  readonly gameKey?: string;
  readonly isGameRunning?: boolean;
  readonly configSchema?: readonly AddonConfigField[];
  readonly initialSettings?: Readonly<Record<string, string | number | boolean>>;
  readonly strings: LocaleStrings;
  readonly onSaveSettings: (settings: AddonSettingsMap) => Promise<boolean>;
}

function formatTemplate(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce(
    (acc, [key, value]) => acc.replaceAll(`{${key}}`, value),
    template
  );
}

function buildInitialValues(
  schema: readonly AddonConfigField[] | undefined,
  initialSettings: Readonly<Record<string, string | number | boolean>> | undefined
): AddonSettingsMap {
  const result: AddonSettingsMap = {};
  if (schema) {
    for (const field of schema) {
      if (!isSafeSettingKey(field.key)) continue;
      if (field.default !== undefined) {
        result[field.key] = field.default;
      } else if (field.type === 'boolean') {
        result[field.key] = false;
      } else if (field.type === 'number') {
        result[field.key] = 0;
      } else if (field.type === 'select') {
        result[field.key] = field.options?.[0] ?? '';
      } else {
        result[field.key] = '';
      }
    }
  }
  if (initialSettings) {
    for (const [k, v] of Object.entries(initialSettings)) {
      if (!isSafeSettingKey(k)) continue;
      if (
        typeof v === 'string' ||
        typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isFinite(v))
      ) {
        result[k] = v;
      }
    }
  }
  return result;
}

export function validateRawSettingsJson(
  rawText: string,
  schema: readonly AddonConfigField[] | undefined,
  strings: LocaleStrings
): { readonly ok: true; readonly settings: AddonSettingsMap } | { readonly ok: false; readonly error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: strings.addons_settings_error_invalid_json };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: strings.addons_settings_error_plain_object };
  }

  const schemaByKey = new Map<string, AddonConfigField>();
  if (schema) {
    for (const field of schema) {
      schemaByKey.set(field.key, field);
    }
  }

  const record = parsed as Record<string, unknown>;
  const clean: AddonSettingsMap = {};

  for (const key of Object.getOwnPropertyNames(record)) {
    if (!isSafeSettingKey(key)) {
      return {
        ok: false,
        error: formatTemplate(strings.addons_settings_error_unsafe_key, { key }),
      };
    }

    const value = record[key];
    const isValidPrimitive =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!isValidPrimitive) {
      return {
        ok: false,
        error: formatTemplate(strings.addons_settings_error_invalid_value, { key }),
      };
    }

    const field = schemaByKey.get(key);
    if (field) {
      if (field.type === 'boolean' && typeof value !== 'boolean') {
        return {
          ok: false,
          error: formatTemplate(strings.addons_settings_error_invalid_value, { key }),
        };
      }
      if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
        return {
          ok: false,
          error: formatTemplate(strings.addons_settings_error_invalid_value, { key }),
        };
      }
      if (field.type === 'string' && typeof value !== 'string') {
        return {
          ok: false,
          error: formatTemplate(strings.addons_settings_error_invalid_value, { key }),
        };
      }
      if (
        field.type === 'select' &&
        (typeof value !== 'string' || (field.options && !field.options.includes(value)))
      ) {
        return {
          ok: false,
          error: formatTemplate(strings.addons_settings_error_invalid_value, { key }),
        };
      }
    }

    clean[key] = value;
  }

  return { ok: true, settings: clean };
}

export function AddonSettingsForm({
  addonId,
  gameKey,
  isGameRunning = false,
  configSchema,
  initialSettings,
  strings,
  onSaveSettings,
}: AddonSettingsFormProps): React.ReactElement {
  const initialValues = useMemo(
    () => buildInitialValues(configSchema, initialSettings),
    [configSchema, initialSettings]
  );

  const [values, setValues] = useState<AddonSettingsMap>(initialValues);
  const [isRawJsonMode, setIsRawJsonMode] = useState(false);
  const [rawJsonText, setRawJsonText] = useState(() => JSON.stringify(initialValues, null, 2));
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const isComposingRef = useRef(false);

  useEffect(() => {
    setValues(initialValues);
    setRawJsonText(JSON.stringify(initialValues, null, 2));
    setValidationError(null);
  }, [addonId, gameKey, initialValues]);

  const isImeComposing = (e: React.KeyboardEvent): boolean =>
    Boolean(e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if ((e.key === 'Enter' || e.key === 'Escape') && isImeComposing(e)) {
      e.preventDefault();
    }
  };

  if (!gameKey) {
    return (
      <div className="addons-empty-state" data-testid="addon-settings-no-game">
        {strings.addons_settings_no_game_context}
      </div>
    );
  }

  const handleToggleRawJson = () => {
    if (!isRawJsonMode) {
      setRawJsonText(JSON.stringify(values, null, 2));
      setValidationError(null);
      setIsRawJsonMode(true);
      return;
    }

    const validated = validateRawSettingsJson(rawJsonText, configSchema, strings);
    if (!validated.ok) {
      setValidationError(validated.error);
      return;
    }
    setValues(validated.settings);
    setValidationError(null);
    setIsRawJsonMode(false);
  };

  const handleFieldChange = (key: string, nextValue: string | number | boolean) => {
    setValues((prev) => {
      const updated = { ...prev, [key]: nextValue };
      setRawJsonText(JSON.stringify(updated, null, 2));
      return updated;
    });
    if (validationError) setValidationError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving || isGameRunning) return;

    let payloadToSave: AddonSettingsMap = values;
    if (isRawJsonMode) {
      const validated = validateRawSettingsJson(rawJsonText, configSchema, strings);
      if (!validated.ok) {
        setValidationError(validated.error);
        return;
      }
      payloadToSave = validated.settings;
      setValues(validated.settings);
    }

    setValidationError(null);
    setIsSaving(true);
    try {
      await onSaveSettings(payloadToSave);
    } finally {
      setIsSaving(false);
    }
  };

  const hasSchema = Boolean(configSchema && configSchema.length > 0);

  return (
    <form
      className="addons-settings-form"
      data-testid="addon-settings-form"
      onSubmit={(e) => void handleSubmit(e)}
      noValidate
    >
      <div className="addons-settings-toolbar">
        <button
          type="button"
          className={`addons-btn ${isRawJsonMode ? 'is-active' : ''}`}
          aria-pressed={isRawJsonMode}
          onClick={handleToggleRawJson}
        >
          {strings.addons_settings_raw_json}
        </button>
      </div>

      {isRawJsonMode ? (
        <div className="addons-form-field">
          <label htmlFor={`addon-raw-json-${addonId}`} className="addons-form-label">
            {strings.addons_settings_raw_json}
          </label>
          <textarea
            id={`addon-raw-json-${addonId}`}
            className="addons-form-textarea addons-settings-json-textarea"
            data-testid="addon-settings-raw-json-input"
            value={rawJsonText}
            onChange={(e) => {
              setRawJsonText(e.target.value);
              if (validationError) setValidationError(null);
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={handleInputKeyDown}
          />
        </div>
      ) : !hasSchema ? (
        <div className="addons-empty-state" data-testid="addon-settings-no-schema">
          {strings.addons_settings_no_schema}
        </div>
      ) : (
        configSchema!.map((field) => {
          const inputId = `addon-setting-${addonId}-${field.key}`;
          const currentVal = values[field.key];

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
                {field.description && <span className="addons-row-notice">{field.description}</span>}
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
                  value={String(currentVal ?? '')}
                  onChange={(e) => handleFieldChange(field.key, e.target.value)}
                >
                  {(field.options ?? []).map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
                {field.description && <span className="addons-row-notice">{field.description}</span>}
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
                  value={typeof currentVal === 'number' ? currentVal : 0}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) {
                      handleFieldChange(field.key, num);
                    }
                  }}
                  onCompositionStart={() => {
                    isComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    isComposingRef.current = false;
                  }}
                  onKeyDown={handleInputKeyDown}
                />
                {field.description && <span className="addons-row-notice">{field.description}</span>}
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
                value={String(currentVal ?? '')}
                onChange={(e) => handleFieldChange(field.key, e.target.value)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onKeyDown={handleInputKeyDown}
              />
              {field.description && <span className="addons-row-notice">{field.description}</span>}
            </div>
          );
        })
      )}

      {validationError && (
        <p className="addons-form-error" role="alert" data-testid="addon-settings-validation-error">
          {validationError}
        </p>
      )}

      {(hasSchema || isRawJsonMode) && (
        <div>
          <button
            type="submit"
            className="addons-btn is-primary"
            aria-disabled={isSaving || isGameRunning}
            onClick={(e) => {
              if (isSaving || isGameRunning) {
                e.preventDefault();
              }
            }}
          >
            {isSaving ? strings.addons_saving : strings.addons_settings_save}
          </button>
        </div>
      )}
    </form>
  );
}
