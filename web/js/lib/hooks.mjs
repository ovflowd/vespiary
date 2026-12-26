import { useEffect, useState } from 'preact/hooks';

/**
 * Whether a media query holds, as the window changes.
 *
 * @param {string} query - e.g. `(width < 760px)`
 * @returns {boolean} True while it does
 */
export const useMedia = query => {
  const [matches, setMatches] = useState(
    () => typeof matchMedia === 'function' && matchMedia(query).matches
  );

  useEffect(() => {
    const list = matchMedia(query);
    /**
     * Follows the window.
     * @returns {void} No return value.
     */
    const change = () => setMatches(list.matches);
    change();
    list.addEventListener('change', change);

    return () => list.removeEventListener('change', change);
  }, [query]);

  return matches;
};
