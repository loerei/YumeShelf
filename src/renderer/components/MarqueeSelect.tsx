import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

export interface MarqueeSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
}

export interface MarqueeSelectProps<T extends string = string> {
  id?: string;
  ariaLabel?: string;
  value: T;
  options: readonly MarqueeSelectOption<T>[];
  disabled?: boolean;
  className?: string;
  onChange: (nextValue: T) => void;
}

const MARQUEE_GAP_PX = 28;
const MARQUEE_SPEED_PX_PER_SEC = 45;

export function MarqueeSelect<T extends string = string>({
  id,
  ariaLabel,
  value,
  options,
  disabled = false,
  className,
  onChange,
}: MarqueeSelectProps<T>): React.JSX.Element {
  const generatedId = useId();
  const triggerId = id ?? `marquee-select-${generatedId}`;
  const listboxId = `${triggerId}-listbox`;

  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [durationSec, setDurationSec] = useState(4);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const viewportRef = useRef<HTMLSpanElement | null>(null);
  const trackRef = useRef<HTMLSpanElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : options[0];
  const selectedLabel = selectedOption?.label ?? '';

  const recomputeOverflow = () => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    const measure = measureRef.current;
    if (!viewport || !track || !measure || viewport.clientWidth <= 0) {
      setIsOverflowing(false);
      return;
    }
    const rectWidth = measure.getBoundingClientRect().width;
    const blockScrollWidth = track.scrollWidth;
    const contentWidth = rectWidth > 0 ? rectWidth : blockScrollWidth;
    const overflowPx = contentWidth - viewport.clientWidth;
    if (overflowPx > 2) {
      setIsOverflowing(true);
      const travelPx = contentWidth + MARQUEE_GAP_PX;
      setDurationSec(Math.max(3, Number((travelPx / MARQUEE_SPEED_PX_PER_SEC).toFixed(2))));
    } else {
      setIsOverflowing(false);
    }
  };

  useLayoutEffect(() => {
    recomputeOverflow();
  }, [selectedLabel]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      recomputeOverflow();
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [selectedLabel]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [isOpen]);

  const openMenu = (viaKeyboard = false) => {
    if (disabled || options.length === 0) return;
    setActiveIndex(viaKeyboard ? (selectedIndex >= 0 ? selectedIndex : 0) : -1);
    setIsOpen(true);
  };

  const commitOption = (option: MarqueeSelectOption<T>) => {
    setIsOpen(false);
    setActiveIndex(-1);
    if (option.value !== value) {
      onChange(option.value);
    }
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || options.length === 0) return;
    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
        setActiveIndex(-1);
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        openMenu(true);
      } else {
        setActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % options.length));
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        openMenu(true);
      } else {
        setActiveIndex((prev) =>
          prev < 0 ? options.length - 1 : (prev - 1 + options.length) % options.length
        );
      }
      return;
    }
    if (e.key === 'Home' && isOpen) {
      e.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (e.key === 'End' && isOpen) {
      e.preventDefault();
      setActiveIndex(options.length - 1);
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!isOpen) {
        openMenu(true);
      } else {
        const idx = activeIndex >= 0 ? Math.min(activeIndex, options.length - 1) : (selectedIndex >= 0 ? selectedIndex : 0);
        const chosen = options[idx];
        if (chosen) commitOption(chosen);
      }
    }
  };

  const marqueeStyle = isOverflowing
    ? ({ '--marquee-duration': `${durationSec}s` } as React.CSSProperties)
    : undefined;

  return (
    <div
      ref={containerRef}
      className={`marquee-select${isOpen ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
    >
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        data-value={value}
        disabled={disabled}
        className={`marquee-select-trigger${isOverflowing ? ' is-overflowing' : ''}`}
        onMouseEnter={() => {
          if (!isOverflowing) recomputeOverflow();
        }}
        onClick={() => (isOpen ? setIsOpen(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        <span ref={viewportRef} className="marquee-select-viewport">
          <span ref={trackRef} className="marquee-select-track" style={marqueeStyle}>
            <span ref={measureRef} className="marquee-select-text">
              {selectedLabel}
            </span>
            {isOverflowing && (
              <span className="marquee-select-text marquee-select-duplicate" aria-hidden="true">
                {selectedLabel}
              </span>
            )}
          </span>
        </span>
      </button>

      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className="marquee-select-dropdown"
          onMouseLeave={() => setActiveIndex(-1)}
        >
          {options.map((option, index) => {
            const isSelected = option.value === value;
            const isActive = index === activeIndex;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-value={option.value}
                className={`marquee-select-option${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseLeave={() => setActiveIndex(-1)}
                onClick={() => commitOption(option)}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
