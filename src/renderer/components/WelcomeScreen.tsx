import React, { useEffect, useRef, useState } from 'react';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';
import type { ElectronAPI } from '../../shared/types/ipc';
import {
  dispatchLanguageChanged,
  fetchLanguageState,
  getStoredLanguage,
  sortLanguageOptions,
  useLocaleStrings,
  type LanguageStatePayload,
} from '../i18n/locale-strings';
import type { UiStorageAdapter } from '../state/ui-runtime-state';

export interface WelcomeScreenProps {
  readonly electronAPI?: ElectronAPI;
  readonly storage?: UiStorageAdapter;
  readonly onSetupSuccess?: () => Promise<void> | void;
}

export function WelcomeScreen({
  electronAPI,
  storage,
  onSetupSuccess,
}: WelcomeScreenProps): React.ReactElement {
  const api = electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
  const resolvedStorage =
    storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
  const strings = useLocaleStrings(resolvedStorage, api ?? null);

  const [pendingMode, setPendingMode] = useState<'default' | 'custom' | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [languageState, setLanguageState] = useState<LanguageStatePayload | null>(null);
  const [currentLang, setCurrentLang] = useState<string>(() => getStoredLanguage(resolvedStorage));
  const [animPhase, setAnimPhase] = useState<'idle' | 'dissolve' | 'reassemble'>('idle');
  const chooseFolderBtnRef = useRef<HTMLButtonElement | null>(null);
  const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let active = true;
    void fetchLanguageState(api ?? null, false).then((state) => {
      if (active && state) {
        setLanguageState(state);
      }
    });
    return () => {
      active = false;
      if (animTimerRef.current !== null) {
        clearTimeout(animTimerRef.current);
      }
    };
  }, [api]);

  const languageOptions = sortLanguageOptions(languageState?.builtIn, languageState?.installed);

  const handleSelectLanguage = (code: string) => {
    const normalized = code.trim().toLowerCase();
    if (!normalized || normalized === currentLang) return;

    if (animTimerRef.current !== null) {
      clearTimeout(animTimerRef.current);
    }

    setAnimPhase('dissolve');
    animTimerRef.current = setTimeout(() => {
      try {
        resolvedStorage?.setItem?.('yumeshelf_lang', normalized);
      } catch {
        // Ignore storage write errors in restricted contexts
      }
      setCurrentLang(normalized);
      dispatchLanguageChanged(normalized);
      setAnimPhase('reassemble');
      animTimerRef.current = setTimeout(() => {
        setAnimPhase('idle');
        animTimerRef.current = null;
      }, 500);
    }, 200);
  };

  const handleDismissError = () => {
    setSetupError(null);
    chooseFolderBtnRef.current?.focus();
  };

  const handleSetup = async (mode: 'default' | 'custom') => {
    if (pendingMode !== null) return;
    setPendingMode(mode);
    setSetupError(null);
    try {
      if (!api?.setupLibrary) {
        throw new Error('Library setup API is unavailable in current environment');
      }
      const result = await api.setupLibrary(mode);
      if (result) {
        await onSetupSuccess?.();
      }
    } catch (err) {
      const rawMsg =
        err instanceof Error
          ? err.message
          : 'Failed to initialize library folder. Please verify directory permissions.';
      const sanitizedMsg = sanitizeUserPaths(rawMsg);
      setSetupError(sanitizedMsg);
      console.error(`[WelcomeScreen] Setup library (${mode}) failed:`, {
        mode,
        error: sanitizedMsg,
        stack: err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined,
      });
    } finally {
      setPendingMode(null);
    }
  };

  const isSettingUp = pendingMode !== null;
  const welcomeBoxClass =
    animPhase === 'idle' ? 'welcome-box' : `welcome-box ${animPhase}`;

  const lazyDescPrefix =
    typeof strings.opt_lazy_desc_prefix === 'string' ? strings.opt_lazy_desc_prefix : 'Create';
  const lazyDesc = `${lazyDescPrefix} /YumeShelf/`;

  return (
    <div id="welcome-screen" className="overlay-full" role="region" aria-label={strings.welcome}>
      <div className={welcomeBoxClass}>
        <h1 id="ui-welcome-title">{strings.welcome}</h1>
        <p id="ui-welcome-desc">{strings.welcome_desc}</p>

        {languageOptions.length > 1 && (
          <div className="welcome-lang-picker" id="welcome-lang-picker">
            {languageOptions.map((lang, idx) => (
              <React.Fragment key={lang.code}>
                <button
                  type="button"
                  className={
                    lang.code === currentLang
                      ? 'welcome-lang-link active'
                      : 'welcome-lang-link'
                  }
                  aria-current={lang.code === currentLang ? 'true' : undefined}
                  onClick={() => handleSelectLanguage(lang.code)}
                >
                  {lang.nativeName || lang.englishName || lang.code}
                </button>
                {idx < languageOptions.length - 1 && (
                  <span className="welcome-lang-divider" aria-hidden="true">
                    |
                  </span>
                )}
              </React.Fragment>
            ))}
          </div>
        )}

        {setupError && (
          <div className="welcome-error" role="alert">
            <span>{setupError}</span>
            <button
              type="button"
              className="small-btn"
              onClick={handleDismissError}
              aria-label="Dismiss setup error"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="welcome-options">
          <button
            ref={chooseFolderBtnRef}
            type="button"
            className="welcome-card"
            id="btn-choose-custom"
            aria-disabled={isSettingUp}
            onClick={() => void handleSetup('custom')}
          >
            <div className="welcome-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                <line x1="12" y1="11" x2="12" y2="17" />
                <line x1="9" y1="14" x2="15" y2="14" />
              </svg>
            </div>
            <h3 id="ui-opt-choose">{strings.opt_choose}</h3>
            <p id="ui-opt-choose-desc">{strings.opt_choose_desc}</p>
          </button>

          <button
            type="button"
            className="welcome-card primary"
            id="btn-setup-default"
            aria-disabled={isSettingUp}
            onClick={() => void handleSetup('default')}
          >
            <div className="welcome-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
            </div>
            <h3 id="ui-opt-lazy">{strings.opt_lazy}</h3>
            <p id="ui-opt-lazy-desc">{lazyDesc}</p>
          </button>
        </div>
      </div>
    </div>
  );
}
