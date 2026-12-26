/**
 * Derives a project name from the last nonempty source segment.
 *
 * @param {string} source - Repository or folder
 * @param {string | RegExp} separator - The source's segment separator
 * @returns {string} A lower-case project name
 */
export const projectNameFrom = (source, separator) => {
  const last =
    source
      .replace(/\.git$/u, '')
      .split(separator)
      .filter(Boolean)
      .at(-1) ?? '';

  return last
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '')
    .slice(0, 63);
};
