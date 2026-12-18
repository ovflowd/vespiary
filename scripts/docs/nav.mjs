/**
 * The docs' navigation, read from `docs/README.md`: each `## Section`
 * heading with the pages its list links to. The index on GitHub and the
 * site's sidebar are the same list.
 */

/**
 * @typedef {object} NavSection
 * @property {string} title - The section heading
 * @property {{ title: string, href: string }[]} items - Its links, as written
 */

/**
 * Reads the sections and their top-level links from the index.
 *
 * @param {string} index - The text of `docs/README.md`
 * @returns {NavSection[]} The sections, in order
 */
export const navOf = index => {
  /** @type {NavSection[]} */
  const sections = [];

  for (const line of index.split('\n')) {
    const heading = /^## (.+)$/.exec(line);

    if (heading) {
      sections.push({ title: heading[1] ?? '', items: [] });
      continue;
    }

    const item = /^- \[([^\]]+)\]\(([^)\s]+)\)/.exec(line);
    const section = sections.at(-1);

    if (item && section) {
      section.items.push({ title: item[1] ?? '', href: item[2] ?? '' });
    }
  }

  return sections;
};
