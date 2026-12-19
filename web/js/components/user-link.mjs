import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location } from '../lib/router.mjs';
import { useRecords } from './pagination.mjs';

/** Show one linked author without restricting the directory in setup.
 * @param {{data?:any,loading:boolean}} people - Directory resource
 */
export const usePeopleList = people => {
  const selected =
    location.value.path === '/people' && location.value.query.get('person');
  const all = /** @type {any[]} */ (people.data?.people ?? []);
  const rows = selected ? all.filter(p => p.id === selected) : all;
  const back = selected
    ? html`<a href=${href('/people')}>All people</a>`
    : null;
  return { ...useRecords(rows, '', people.loading), empty: !rows.length, back };
};

/** Link resolved people only for owners who can open the directory.
 * @param {{person?:{id:string,name:string},fallback:string}} props - Visible identity and historical author
 */
export const UserLink = ({ person, fallback }) =>
  person && isAdmin()
    ? html`<a href=${href(`/people?person=${encodeURIComponent(person.id)}`)}
        >${person.name}</a
      >`
    : (person?.name ?? fallback);
