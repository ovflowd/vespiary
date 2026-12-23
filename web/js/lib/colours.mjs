import { useEffect, useState } from 'preact/hooks';

/**
 * Tells when the colours on screen change, by the person's choice or with the
 * system, for what is drawn once instead of styled.
 *
 * @param {() => void} redraw - Draws in the new colours
 * @returns {() => void} Stops watching
 */
export const onColoursChange = redraw => {
  const media = matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', redraw);
  const observer = new MutationObserver(redraw);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });

  return () => {
    media.removeEventListener('change', redraw);
    observer.disconnect();
  };
};

/** @returns {number} How often the colours changed since the first render */
export const useColours = () => {
  const [changes, setChanges] = useState(0);
  useEffect(() => onColoursChange(() => setChanges(count => count + 1)), []);

  return changes;
};
