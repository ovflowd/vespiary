import { toBuffer } from '#store/columns.mjs';
import { memoryKey } from '#web/lib/memory-key.mjs';

/** @import {openText} from './memory-content.mjs' */
/** @import {ServiceDeps} from './types.d.ts' */
/** @import {Row,Store} from '#store/types.d.ts' */
/** @typedef {ReturnType<typeof remember>} Entry */

/** Keep derived text local to this store and this process. A vector write can
 * change the seal even when neither updated_at nor the text revision moves.
 * @type {WeakMap<Store,Map<string,Entry>>}
 */
const indexes = new WeakMap();

/** Match derived fields only after SQL has checked visibility.
 * @param {ServiceDeps} deps - Services
 * @param {Row} row - Current metadata
 * @returns {Entry|undefined} Entry for this seal
 */
export const indexed = ({ store }, row) => {
  const entry = indexes.get(store)?.get(row.id);
  return entry?.seal.equals(toBuffer(row.tag)) ? entry : undefined;
};

/** Index a freshly validated write or an authenticated read. Never cache access,
 * status or a caller's view of a note.
 * @param {ServiceDeps} deps - Store
 * @param {Row} row - Memory id and seal tag
 * @param {ReturnType<typeof openText>['value']} value - Text
 * @param {boolean} needsReview - Result under this daemon's rules
 * @returns {{seal:Buffer,search:string,bodyKey:string,titleKey:string,tags:string[],needsReview:boolean,words:Set<string>}} Derived fields
 */
export const remember = ({ store }, { id, tag }, value, needsReview) => {
  /** @type {Map<string,Entry>} */
  const index = indexes.get(store) ?? new Map();
  indexes.set(store, index);
  const search = `${value.title} ${value.body}`.toLowerCase();
  const entry = {
    seal: toBuffer(tag),
    search,
    titleKey: memoryKey(value.title),
    bodyKey: memoryKey(value.body),
    tags: [...value.tags],
    needsReview,
    words: new Set(
      search.match(/[\p{L}\p{N}]+/gu)?.filter(word => word.length > 2)
    ),
  };
  index.set(id, entry);
  if (index.size > 8192) {
    const oldest = index.keys().next();
    if (!oldest.done) {
      index.delete(oldest.value);
    }
  }
  return entry;
};
