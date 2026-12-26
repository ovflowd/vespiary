import { useEffect } from 'preact/hooks';

/** @import { RefObject } from 'preact' */

/**
 * Watches an enabled target until its first intersection.
 * @param {RefObject<Element | null>} ref - The target
 * @param {boolean} enabled - Whether to observe the target
 * @param {(visible: boolean) => void} setVisible - Records the first intersection
 * @param {string} [rootMargin] - How far from the viewport to activate
 */
export const useFirstIntersection = (ref, enabled, setVisible, rootMargin) => {
  useEffect(() => {
    if (
      !enabled ||
      !ref.current ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return undefined;
    }

    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      rootMargin === undefined ? undefined : { rootMargin }
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref, enabled, setVisible, rootMargin]);
};
