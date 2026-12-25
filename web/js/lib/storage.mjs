/**
 * Reads a browser preference when storage is available.
 * @param {string} key - Preference key
 * @returns {string|null} Stored preference
 */
export const readPreference = key => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

/**
 * Saves or clears a browser preference when storage is available.
 * @param {string} key - Preference key
 * @param {string|null} value - Value to store, or null to clear it
 */
export const writePreference = (key, value) => {
  try {
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    // The current session can still use the preference.
  }
};
