export const PRICING_FILES = [
  'index.html',
  'plans.json',
  'compare.html',
  'faq.html',
  'enterprise.html',
  'styles/pricing.css',
  'scripts/toggle.js',
  'img/team.svg',
  'i18n/de.json',
  'i18n/fr.json',
  'sitemap.xml',
];

/**
 * Builds a pricing change list with two edits, new pages and an old plan removed.
 * @param {string[]} paths - Files under pricing/
 * @returns {{path:string,action:string}[]} The changes in fixture order
 */
export const pricingChanges = paths => [
  ...paths.map((path, index) => ({
    path: `pricing/${path}`,
    action: index < 2 ? 'modify' : 'add',
  })),
  { path: 'pricing/plans-2026.json', action: 'delete' },
];
