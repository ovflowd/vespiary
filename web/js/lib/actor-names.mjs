import { actorJob, actorText } from './actors.mjs';
import { useJobTitles } from './job-titles.mjs';
import { usePeople } from './people.mjs';

/**
 * Names actors where only text fits, such as in a tooltip: a person by name,
 * a job by its title. Elsewhere use `UserLink`.
 *
 * @param {(string | null | undefined)[]} actors - e.g. `token:job j_1`
 * @returns {(actor: string | null | undefined) => string} The words for one
 */
export const useActorText = actors => {
  const titles = useJobTitles(actors.map(actorJob));
  const people = usePeople(actors.some(actor => actor?.startsWith('person:')));

  return actor =>
    people?.get(actor?.replace(/^person:/, '') ?? '')?.name ??
    actorText(actor, id => titles.get(id));
};
