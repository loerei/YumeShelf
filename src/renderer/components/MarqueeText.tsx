import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

export const MARQUEE_GAP_PX = 28;
export const MARQUEE_SPEED_PX_PER_SEC = 45;
const MARQUEE_OVERFLOW_THRESHOLD_PX = 2;
const MARQUEE_MIN_DURATION_SEC = 3;

export interface MarqueeTextHandle {
  recompute: () => void;
}

export interface MarqueeTextProps {
  readonly text: string;
  readonly viewportClassName?: string;
  readonly trackClassName?: string;
  readonly textClassName?: string;
  readonly duplicateClassName?: string;
  readonly onOverflowChange?: (isOverflowing: boolean) => void;
}

export const MarqueeText = forwardRef<MarqueeTextHandle, MarqueeTextProps>(
  function MarqueeText(
    {
      text,
      viewportClassName,
      trackClassName,
      textClassName,
      duplicateClassName,
      onOverflowChange,
    },
    ref
  ): React.ReactElement {
    const [isOverflowing, setIsOverflowing] = useState(false);
    const [durationSec, setDurationSec] = useState(4);

    const viewportRef = useRef<HTMLSpanElement | null>(null);
    const trackRef = useRef<HTMLSpanElement | null>(null);
    const measureRef = useRef<HTMLSpanElement | null>(null);
    const onOverflowChangeRef = useRef(onOverflowChange);
    onOverflowChangeRef.current = onOverflowChange;

    const recompute = useCallback(() => {
      const viewport = viewportRef.current;
      const track = trackRef.current;
      const measure = measureRef.current;
      if (!viewport || !track || !measure || viewport.clientWidth <= 0) {
        setIsOverflowing(false);
        onOverflowChangeRef.current?.(false);
        return;
      }
      const rectWidth = measure.getBoundingClientRect().width;
      const blockScrollWidth = track.scrollWidth;
      const contentWidth = rectWidth > 0 ? rectWidth : blockScrollWidth;
      const overflowPx = contentWidth - viewport.clientWidth;
      if (overflowPx > MARQUEE_OVERFLOW_THRESHOLD_PX) {
        setIsOverflowing(true);
        onOverflowChangeRef.current?.(true);
        const travelPx = contentWidth + MARQUEE_GAP_PX;
        setDurationSec(
          Math.max(
            MARQUEE_MIN_DURATION_SEC,
            Number((travelPx / MARQUEE_SPEED_PX_PER_SEC).toFixed(2))
          )
        );
      } else {
        setIsOverflowing(false);
        onOverflowChangeRef.current?.(false);
      }
    }, []);

    useImperativeHandle(ref, () => ({ recompute }), [recompute]);

    useLayoutEffect(() => {
      recompute();
    }, [text, recompute]);

    useEffect(() => {
      const viewport = viewportRef.current;
      if (!viewport || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        recompute();
      });
      observer.observe(viewport);
      return () => observer.disconnect();
    }, [text, recompute]);

    const marqueeStyle = isOverflowing
      ? ({ '--marquee-duration': `${durationSec}s` } as React.CSSProperties)
      : undefined;

    const resolvedViewportClass = [
      'marquee-viewport',
      viewportClassName,
      isOverflowing ? 'is-overflowing' : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    const resolvedTrackClass = ['marquee-track', trackClassName].filter(Boolean).join(' ');
    const resolvedTextClass = ['marquee-text', textClassName].filter(Boolean).join(' ');
    const resolvedDuplicateClass = [
      'marquee-text',
      'marquee-duplicate',
      textClassName,
      duplicateClassName,
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <span
        ref={viewportRef}
        className={resolvedViewportClass}
        onMouseEnter={() => {
          if (!isOverflowing) recompute();
        }}
      >
        <span ref={trackRef} className={resolvedTrackClass} style={marqueeStyle}>
          <span ref={measureRef} className={resolvedTextClass}>
            {text}
          </span>
          {isOverflowing && (
            <span className={resolvedDuplicateClass} aria-hidden="true">
              {text}
            </span>
          )}
        </span>
      </span>
    );
  }
);
