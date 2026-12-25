import { useEffect, useState } from 'preact/hooks';

export { useDraft, useDraftSubmit } from './use-draft.mjs';
export { pollLoop, useDebounced, usePoll, useTick } from './use-poll.mjs';
export { followLive, useResource } from './use-resource.mjs';
export { newSubmitState, useSubmit } from './use-submit.mjs';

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
    /** Follows the window. */
    const change = () => setMatches(list.matches);
    change();
    list.addEventListener('change', change);

    return () => list.removeEventListener('change', change);
  }, [query]);

  return matches;
};
