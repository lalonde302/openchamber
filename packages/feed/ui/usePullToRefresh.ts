import React from 'react';

/**
 * Pull-to-refresh for a vertical scroller whose first screen starts at the top.
 *
 * The gesture only starts while the scroller sits at the top and no scrollable
 * card content between the finger and the scroller has been scrolled. Pulling
 * down then slides the indicator until the pull is long enough to refresh.
 * Listeners stay passive so native scrolling, momentum and text selection keep
 * working; a gesture that turns into a scroll is abandoned.
 */

const PULL_RESISTANCE = 0.55;
const MAX_PULL = 96;
const REFRESH_THRESHOLD = 64;

interface PullToRefreshOptions {
  onRefresh: () => void;
  /** Slides down by the pull distance and fades in; hidden again on release. */
  indicatorRef?: React.RefObject<HTMLElement | null>;
  enabled?: boolean;
}

export const usePullToRefresh = (
  ref: React.RefObject<HTMLElement | null>,
  options: PullToRefreshOptions,
): void => {
  // Keep callbacks in a ref so changing identities don't re-attach listeners.
  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  const enabled = options.enabled ?? true;

  React.useEffect(() => {
    if (!enabled) return;
    const element = ref.current;
    if (!element) return;
    const indicator = optionsRef.current.indicatorRef?.current ?? null;

    let tracking = false;
    let startY = 0;
    let distance = 0;

    const showIndicator = (next: number) => {
      if (!indicator) return;
      if (next <= 0) {
        indicator.style.translate = '';
        indicator.style.opacity = '';
        return;
      }
      indicator.style.translate = `0 ${next}px`;
      indicator.style.opacity = String(Math.min(1, next / REFRESH_THRESHOLD));
    };

    const reset = () => {
      tracking = false;
      distance = 0;
      showIndicator(0);
    };

    const canStartPull = (target: EventTarget | null): boolean => {
      if (element.scrollTop > 0) return false;
      const view = element.ownerDocument.defaultView;
      if (!view) return false;
      // A card's own content may be scrolled: dragging it down belongs to it.
      for (let node = target instanceof view.Element ? target : null; node && node !== element; node = node.parentElement) {
        if (node.scrollTop > 1) return false;
      }
      return true;
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || !canStartPull(event.target)) {
        tracking = false;
        return;
      }
      tracking = true;
      startY = event.touches[0].clientY;
      distance = 0;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking) return;
      if (event.touches.length !== 1 || element.scrollTop > 0) {
        reset();
        return;
      }
      const dy = event.touches[0].clientY - startY;
      if (dy <= 0) {
        distance = 0;
        showIndicator(0);
        return;
      }
      distance = Math.min(MAX_PULL, dy * PULL_RESISTANCE);
      showIndicator(distance);
    };

    const onTouchEnd = () => {
      if (!tracking) return;
      const shouldRefresh = distance >= REFRESH_THRESHOLD;
      reset();
      if (shouldRefresh) optionsRef.current.onRefresh();
    };

    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchmove', onTouchMove, { passive: true });
    element.addEventListener('touchend', onTouchEnd, { passive: true });
    element.addEventListener('touchcancel', reset, { passive: true });
    return () => {
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      element.removeEventListener('touchend', onTouchEnd);
      element.removeEventListener('touchcancel', reset);
      reset();
    };
  }, [enabled, ref]);
};
