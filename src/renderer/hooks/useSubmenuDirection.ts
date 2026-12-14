import type React from 'react';
import { useLayoutEffect, useState } from 'react';

const VIEWPORT_EDGE_MARGIN_PX = 8;
const FALLBACK_SUBMENU_WIDTH_PX = 170;

export function shouldSubmenuOpenLeft(
  triggerRect: Pick<DOMRect, 'left' | 'right'>,
  submenuWidth: number,
  viewportWidth: number,
  preferLeft = false
): boolean {
  const effectiveWidth = submenuWidth > 0 ? submenuWidth : FALLBACK_SUBMENU_WIDTH_PX;
  const spaceRight = viewportWidth - triggerRect.right - VIEWPORT_EDGE_MARGIN_PX;
  const spaceLeft = triggerRect.left - VIEWPORT_EDGE_MARGIN_PX;

  if (preferLeft) {
    return spaceLeft >= effectiveWidth || spaceLeft >= spaceRight;
  }

  return spaceRight < effectiveWidth && spaceLeft > spaceRight;
}

/**
 * Determines whether a `.dropdown-submenu` should flip to the left (`.open-left`)
 * to avoid clipping past the right edge of the viewport.
 */
export function useSubmenuDirection(
  isOpen: boolean,
  triggerRef: React.RefObject<HTMLElement | null>,
  submenuRef: React.RefObject<HTMLElement | null>,
  preferLeft = false
): boolean {
  const [openLeft, setOpenLeft] = useState(preferLeft);

  useLayoutEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;

    const updateDirection = () => {
      const triggerEl = triggerRef.current;
      const submenuEl = submenuRef.current;
      if (!triggerEl) return;

      const triggerRect = triggerEl.getBoundingClientRect();
      const submenuRectWidth = submenuEl?.getBoundingClientRect().width ?? 0;
      const submenuWidth = submenuRectWidth || submenuEl?.offsetWidth || FALLBACK_SUBMENU_WIDTH_PX;
      const nextOpenLeft = shouldSubmenuOpenLeft(
        triggerRect,
        submenuWidth,
        window.innerWidth,
        preferLeft
      );
      setOpenLeft(nextOpenLeft);
    };

    updateDirection();
    window.addEventListener('resize', updateDirection);
    return () => {
      window.removeEventListener('resize', updateDirection);
    };
  }, [isOpen, triggerRef, submenuRef, preferLeft]);

  return openLeft;
}
