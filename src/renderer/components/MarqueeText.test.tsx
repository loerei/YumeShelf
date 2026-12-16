import React, { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { MarqueeText, type MarqueeTextHandle } from './MarqueeText';

function mockRectWidth(textWidth: number): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const width = this.classList.contains('marquee-text') ? textWidth : 150;
      return {
        width,
        height: 20,
        top: 0,
        left: 0,
        right: width,
        bottom: 20,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
  );
}

describe('MarqueeText', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('activates overflow class, duplicate span, and duration when text exceeds viewport', () => {
    mockRectWidth(260);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(150);
    const onOverflowChange = vi.fn();

    const { container } = render(
      <MarqueeText text="Background Runner (Chromium / NW.js)" onOverflowChange={onOverflowChange} />
    );

    const viewport = container.querySelector('.marquee-viewport') as HTMLElement;
    const track = container.querySelector('.marquee-track') as HTMLElement;
    expect(viewport.classList.contains('is-overflowing')).toBe(true);
    expect(container.querySelector('.marquee-duplicate')).not.toBeNull();
    expect(track.style.getPropertyValue('--marquee-duration')).toBe('6.4s');
    expect(onOverflowChange).toHaveBeenCalledWith(true);
  });

  it('does not activate marquee when text fits within viewport', () => {
    mockRectWidth(90);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(150);
    const onOverflowChange = vi.fn();

    const { container } = render(
      <MarqueeText text="Short Label" onOverflowChange={onOverflowChange} />
    );

    const viewport = container.querySelector('.marquee-viewport') as HTMLElement;
    expect(viewport.classList.contains('is-overflowing')).toBe(false);
    expect(container.querySelector('.marquee-duplicate')).toBeNull();
    expect(onOverflowChange).toHaveBeenCalledWith(false);
  });

  it('recomputes overflow via ref handle when container becomes visible (0px -> visible)', () => {
    mockRectWidth(260);
    let currentClientWidth = 0;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(
      () => currentClientWidth
    );
    const ref = createRef<MarqueeTextHandle>();

    const { container } = render(
      <MarqueeText ref={ref} text="XUnity.AutoTranslator Wrapper" />
    );

    const viewport = container.querySelector('.marquee-viewport') as HTMLElement;
    expect(viewport.classList.contains('is-overflowing')).toBe(false);

    currentClientWidth = 180;
    act(() => {
      ref.current?.recompute();
    });

    expect(viewport.classList.contains('is-overflowing')).toBe(true);
    expect(container.querySelector('.marquee-duplicate')).not.toBeNull();
  });
});
