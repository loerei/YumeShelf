import React, { useEffect, useMemo, useRef, useState } from 'react';

interface LanguageAliasMeta {
  readonly code: string;
  readonly englishName: string;
  readonly nativeName: string;
  readonly aliases: readonly string[];
}

const BERGAMOT_LANGUAGE_META: Readonly<Record<string, LanguageAliasMeta>> = {
  en: {
    code: 'en',
    englishName: 'English',
    nativeName: 'English',
    aliases: ['en', 'english'],
  },
  ja: {
    code: 'ja',
    englishName: 'Japanese',
    nativeName: '日本語',
    aliases: ['ja', 'jp', 'japanese', '日本語', 'nihongo'],
  },
  zh: {
    code: 'zh',
    englishName: 'Chinese',
    nativeName: '中文',
    aliases: ['zh', 'cn', 'chinese', '中文', '汉语', '漢語', 'mandarin'],
  },
  vi: {
    code: 'vi',
    englishName: 'Vietnamese',
    nativeName: 'Tiếng Việt',
    aliases: ['vi', 'vn', 'vietnamese', 'tiếng việt', 'tieng viet'],
  },
  ko: {
    code: 'ko',
    englishName: 'Korean',
    nativeName: '한국어',
    aliases: ['ko', 'kr', 'korean', '한국어', 'hangul'],
  },
  de: {
    code: 'de',
    englishName: 'German',
    nativeName: 'Deutsch',
    aliases: ['de', 'german', 'deutsch'],
  },
  fr: {
    code: 'fr',
    englishName: 'French',
    nativeName: 'Français',
    aliases: ['fr', 'french', 'français', 'francais'],
  },
  es: {
    code: 'es',
    englishName: 'Spanish',
    nativeName: 'Español',
    aliases: ['es', 'spanish', 'español', 'espanol'],
  },
  ru: {
    code: 'ru',
    englishName: 'Russian',
    nativeName: 'Русский',
    aliases: ['ru', 'russian', 'русский', 'russkiy'],
  },
  pt: {
    code: 'pt',
    englishName: 'Portuguese',
    nativeName: 'Português',
    aliases: ['pt', 'br', 'portuguese', 'português', 'portugues'],
  },
};

function normalizeSearchToken(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

export function getBergamotLanguageMeta(code: string): LanguageAliasMeta {
  const normalized = code.toLowerCase();
  const known = BERGAMOT_LANGUAGE_META[normalized];
  if (known) return known;
  return {
    code: normalized,
    englishName: normalized.toUpperCase(),
    nativeName: normalized.toUpperCase(),
    aliases: [normalized],
  };
}

export function matchesBergamotLanguageQuery(code: string, rawQuery: string): boolean {
  const needle = normalizeSearchToken(rawQuery);
  if (!needle) return true;
  const meta = getBergamotLanguageMeta(code);
  return meta.aliases.some((alias) => normalizeSearchToken(alias).includes(needle));
}

export interface BergamotLanguageComboboxProps {
  id: string;
  ariaLabel: string;
  value: string;
  options: readonly string[];
  disabled?: boolean;
  align?: 'left' | 'right';
  onChange: (nextCode: string) => void;
}

export function BergamotLanguageCombobox({
  id,
  ariaLabel,
  value,
  options,
  disabled = false,
  align = 'left',
  onChange,
}: BergamotLanguageComboboxProps): React.JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const [inputText, setInputText] = useState(() => value.toUpperCase());
  const [hasTyped, setHasTyped] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setInputText(value.toUpperCase());
      setHasTyped(false);
      setActiveIndex(-1);
    }
  }, [value, isOpen]);

  const filteredOptions = useMemo(() => {
    if (!hasTyped) return options;
    return options.filter((code) => matchesBergamotLanguageQuery(code, inputText));
  }, [options, hasTyped, inputText]);

  useEffect(() => {
    if (activeIndex >= filteredOptions.length) {
      setActiveIndex(-1);
    }
  }, [activeIndex, filteredOptions.length]);

  const listboxId = `${id}-listbox`;

  const commitSelection = (code: string) => {
    onChange(code);
    setInputText(code.toUpperCase());
    setHasTyped(false);
    setIsOpen(false);
  };

  const closeAndRevert = () => {
    setIsOpen(false);
    setInputText(value.toUpperCase());
    setHasTyped(false);
  };

  const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
    if (disabled) return;
    setIsOpen(true);
    setHasTyped(false);
    setActiveIndex(-1);
    e.currentTarget.select();
  };

  const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const nextTarget = e.relatedTarget as Node | null;
    if (nextTarget && containerRef.current?.contains(nextTarget)) {
      return;
    }
    closeAndRevert();
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setInputText(e.target.value);
    setHasTyped(true);
    setIsOpen(true);
    setActiveIndex(-1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeAndRevert();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      if (!isOpen) {
        setIsOpen(true);
        return;
      }
      if (filteredOptions.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % filteredOptions.length));
      }
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      if (!isOpen) {
        setIsOpen(true);
        return;
      }
      if (filteredOptions.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) =>
          prev < 0 ? filteredOptions.length - 1 : (prev - 1 + filteredOptions.length) % filteredOptions.length
        );
      }
      return;
    }
    if (e.key === 'Enter' && isOpen) {
      if (filteredOptions.length > 0) {
        e.preventDefault();
        const chosen =
          filteredOptions[activeIndex >= 0 ? Math.min(activeIndex, filteredOptions.length - 1) : 0];
        commitSelection(chosen);
      }
    }
  };

  return (
    <div ref={containerRef} className="bergamot-lang-combobox">
      <input
        id={id}
        type="text"
        role="combobox"
        className="settings-save-editor-input bergamot-lang-input"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        aria-controls={listboxId}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={inputText}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
      />
      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className={`bergamot-lang-dropdown${align === 'right' ? ' align-right' : ''}`}
        >
          {filteredOptions.length > 0 ? (
            <div className="bergamot-lang-grid" onMouseLeave={() => setActiveIndex(-1)}>
              {filteredOptions.map((code, index) => {
                const meta = getBergamotLanguageMeta(code);
                const isSelected = code === value;
                const isActive = index === activeIndex;
                const title =
                  meta.englishName === meta.nativeName
                    ? meta.englishName
                    : `${meta.englishName} (${meta.nativeName})`;
                return (
                  <button
                    key={code}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    title={title}
                    className={`bergamot-lang-pill${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseLeave={() => setActiveIndex(-1)}
                    onClick={() => commitSelection(code)}
                  >
                    {code.toUpperCase()}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="bergamot-lang-empty">No matches</div>
          )}
        </div>
      )}
    </div>
  );
}
