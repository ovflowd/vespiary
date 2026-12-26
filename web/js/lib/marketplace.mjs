import { bytes } from './format.mjs';
/**
 * @typedef {object} Listing
 * @property {string} [node]
 * @property {string} [badge] - What there is to do about it
 * @property {string[]} [lines] - One line each, below the name
 * @property {string} [path]
 * @property {string} [kindLabel]
 * @property {string} [license]
 * @property {string} [destination]
 * @property {'builtIn' | 'listed'} [mark] - Whether it is part of Vespiary or of its catalogue
 * @property {string} id
 * @property {string} name
 * @property {string} icon
 * @property {string} category
 * @property {string} [description]
 * @property {string[]} tags
 * @property {string} meta
 * @property {number | null} count
 * @property {number} [downloads]
 * @property {number} recent
 * @property {{id:string,tags?:string[],sizeBytes:number,fits:boolean,installed:boolean}[]} [sizes]
 */

/**
 * @param {string[]} tags - Family capabilities
 * @param {{id:string,tags?:string[]}} variant - Download
 * @returns {string[]} Capabilities for this download
 */
export const variantTags = (tags, variant) =>
  variant.tags ??
  (['gemma3:270m', 'gemma3:1b'].includes(variant.id)
    ? tags.filter(tag => tag !== 'vision')
    : tags);

/**
 * Match size, node and installation on the same variant.
 * @param {NonNullable<Listing['sizes']>[number]} size - One download
 * @param {URLSearchParams} query - Browse filters
 * @returns {boolean} Whether the variant qualifies
 */
const matchesSize = (size, query) => {
  let group = 'large';
  if (size.sizeBytes < 4e9) {
    group = 'small';
  } else if (size.sizeBytes < 16e9) {
    group = 'medium';
  }
  return (
    (!query.get('size') || query.get('size') === group) &&
    (!query.get('fit') || size.fits) &&
    (query.get('state') !== 'installed' || size.installed)
  );
};

/**
 * Search all terms and rank by activity or the smallest eligible download.
 * @param {Listing[]} items - Catalogue entries
 * @param {URLSearchParams} query - Browse filters
 * @returns {Listing[]} Matching entries
 */
export const browse = (items, query) => {
  const words = (query.get('q') ?? '').toLowerCase().trim().split(/\s+/);
  const sort = query.get('sort') || 'popular';
  const state = query.get('state');
  const tag = query.get('tag');
  const category = query.get('category');
  const matches = items.flatMap(item => {
    if (category && item.category !== category) {
      return [];
    }
    if (state === 'available' && item.count !== 0) {
      return [];
    }
    if (state === 'installed' && !item.sizes && !item.count) {
      return [];
    }
    /**
     * @param {string[]} tags - Capabilities
     * @param {string} id - Variant name
     * @returns {boolean} Whether all terms match
     */
    const matchesText = (tags, id) => {
      const family = [
        item.id,
        item.name,
        item.description,
        item.category,
        item.meta,
      ];
      const text = [...family, ...tags, id].join(' ').toLowerCase();
      return (
        (!tag || tags.includes(tag)) && words.every(word => text.includes(word))
      );
    };
    if (!item.sizes) {
      return matchesText(item.tags, '') ? [{ item, minimum: Infinity }] : [];
    }
    const sizes = item.sizes.filter(
      size =>
        matchesSize(size, query) &&
        matchesText(variantTags(item.tags, size), size.id)
    );
    return sizes.length
      ? [
          {
            item: { ...item, sizes },
            minimum: Math.min(...sizes.map(size => size.sizeBytes)),
          },
        ]
      : [];
  });
  return rank(matches, sort);
};
/** @param {{item:Listing,minimum:number}[]} matches - Eligible items
 * @param {string} sort - Ranking
 * @returns {Listing[]} Catalog listings ordered by the selected sort.
 */
function rank(matches, sort) {
  return matches
    .toSorted((a, b) => {
      if (sort === 'size') {
        return a.minimum - b.minimum;
      }
      if (sort === 'newest') {
        return b.item.recent - a.item.recent;
      }
      if (sort === 'name') {
        return a.item.name.localeCompare(b.item.name, 'en', { numeric: true });
      }
      return (
        (b.item.downloads ?? b.item.count ?? 0) -
        (a.item.downloads ?? a.item.count ?? 0)
      );
    })
    .map(row => row.item);
}

export const detailTabs = [
  { id: 'overview', label: 'Overview' },
  { id: 'files', label: 'Files' },
  { id: 'versions', label: 'Versions / Tags' },
  { id: 'requirements', label: 'Requirements' },
  { id: 'permissions', label: 'Permissions and tools' },
  { id: 'releases', label: 'Release notes' },
  { id: 'history', label: 'Install history' },
];

/** @param {URLSearchParams} query - Detail route
 * @param {typeof detailTabs} [tabs] - Available panels for this item
 * @returns {string} The requested detail tab, defaulting to Overview.
 */
export const detailTab = (query, tabs = detailTabs) =>
  tabs.find(tab => tab.id === query.get('tab'))?.id ?? 'overview';

/**
 * @param {URLSearchParams} query - Preserve pagination and filters when leaving a detail.
 * @returns {URLSearchParams} The query parameters for the updated catalog filters.
 */
export function browseParams(query) {
  const next = new URLSearchParams(query);
  next.delete('tab');
  next.delete('from');
  return next;
}

/** @param {any} variant - Model download
 * @param {any} entry - Node inventory
 * @returns {{ denied: string | null; message: string }} The reason this node is blocked and the placement details shown to the user.
 */
export function nodeRequirements(variant, entry) {
  const fit = variant.fits?.find(
    (/** @type {any} */ row) => row.nodeId === entry.node.id
  );
  const reasons = [];
  if (entry.error) {
    reasons.push('Node unavailable');
  }
  if (!fit) {
    reasons.push(
      `Unsupported architecture (${entry.platformArch ?? 'unknown'})`
    );
  }
  if (fit?.level === 'none') {
    reasons.push(`Insufficient memory: ${fit.text}`);
  }
  // Only the disk with Vespiary's data is measured. Models can be on another.
  const free = entry.freeDiskBytes;
  let disk = null;
  if (!Number.isFinite(free)) {
    disk = 'Disk space unknown';
  } else if (free < variant.sizeBytes) {
    disk = `Low disk space: ${bytes(free)} free on the Vespiary disk, ${bytes(variant.sizeBytes)} needed`;
  }
  return {
    denied: reasons.join(' · ') || null,
    message: [...reasons, fit && fit.level !== 'none' ? fit.text : null, disk]
      .filter(Boolean)
      .join(' · '),
  };
}

/** @typedef {{ nodeId:string, node:string, level:string, text:string }} NodeFit */
const usable = ['gpu', 'partial', 'cpu'];
const fitOrder = [...usable, 'none', 'unsupported', 'unavailable', 'unknown'];

/**
 * Include nodes omitted by the runtime and exclude blocked installs from the count.
 * @param {{fits?:NodeFit[],sizeBytes:number}} variant - Catalogue size
 * @param {any[]} inventory - Node reports
 * @returns {{ fits: NodeFit[]; count: number }} The node fit results and the number of usable nodes.
 */
export function summarizeFits(variant, inventory) {
  const byId = new Map((variant.fits ?? []).map(fit => [fit.nodeId, fit]));
  for (const entry of inventory) {
    const { id, name } = entry.node;
    const fit = byId.get(id);
    const { denied } = nodeRequirements(variant, entry);
    if (denied && fit?.level !== 'none') {
      byId.set(id, {
        nodeId: id,
        node: fit?.node ?? name,
        level: entry.error || fit ? 'unavailable' : 'unsupported',
        text: denied,
      });
    }
  }
  const fits = [...byId.values()].toSorted(
    (a, b) => fitOrder.indexOf(a.level) - fitOrder.indexOf(b.level)
  );
  return { fits, count: fits.filter(fit => usable.includes(fit.level)).length };
}
