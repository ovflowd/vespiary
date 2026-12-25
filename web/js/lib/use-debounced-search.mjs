import { useEffect, useRef, useState } from 'preact/hooks';

/**
 * What a search input shows, applied once typing pauses. A `value` changed
 * from outside, such as by going back in the history, replaces what is typed.
 *
 * @param {string} value - The search that applies
 * @param {(value: string) => void} onChange - Applies a trimmed search
 * @param {number} delayMs - The pause
 * @returns {{ text: string, setText: (text: string) => void, clear: () => void }}
 * What is typed, its setter, and a clear that applies at once
 */
export const useDebouncedSearch = (value, onChange, delayMs) => {
  const [text, setText] = useState(value);
  const applied = useRef(value);

  useEffect(() => {
    if (value !== applied.current) {
      applied.current = value;
      setText(value);
    }
  }, [value]);

  useEffect(() => {
    const next = text.trim();
    if (next === applied.current) {
      return undefined;
    }

    const timer = setTimeout(() => {
      applied.current = next;
      onChange(next);
    }, delayMs);

    return () => clearTimeout(timer);
  }, [text]);

  /** Empties the search and applies that at once. */
  const clear = () => {
    setText('');
    applied.current = '';
    onChange('');
  };

  return { text, setText, clear };
};
