import { DECISION_KIND } from './constants.mjs';

/**
 * What Vespiary says about looking at a landing on the Git host. The dashboard,
 * the CLI and chat share the words, and print them apart from any other text.
 */

/** @typedef {{ host: string, url: string }} LandingChange The host's name and its page with everything a landing adds */
/** @typedef {{ base?: string, head?: string }} Commits The target's commit and the one that replaces it */

export const CHANGE_ADVICE =
  'Look at it there before you approve. Large changes are cut there. If the page is missing, do not approve.';
export const NO_CHANGE_PAGE = 'Vespiary has no link to this change.';
export const COMPARE_ADVICE =
  'To check it before you approve, fetch the repository into a clone of your own and run this there';

/**
 * The page the merge queue attached to its own landing decision. No other
 * approval has one, whatever its details say.
 *
 * @param {{ kind: string, detail?: any }} approval - Any approval
 * @returns {LandingChange | null | undefined} The page, null when no host shows
 * the change, or undefined when the approval lands nothing
 */
export const changeOf = ({ kind, detail }) =>
  kind === DECISION_KIND ? detail?.landing?.change : undefined;

/**
 * The two commits of a landing, as the merge queue recorded them.
 *
 * @param {{ kind: string, detail?: any }} approval - Any approval
 * @returns {Commits | undefined} None for an approval that lands nothing
 */
export const commitsOf = ({ kind, detail }) =>
  kind === DECISION_KIND ? detail?.landing?.commits : undefined;

/**
 * How to see a change that no Git host shows.
 *
 * @param {Commits | undefined} commits - From {@link commitsOf}
 * @returns {string | null} The command, or null without both commits
 */
export const compareCommand = ({ base, head } = {}) =>
  base && head ? `git diff ${base.slice(0, 12)} ${head.slice(0, 12)}` : null;

/** Whose words the text of a landing is, where the queue did not write it. */
export const FROM_ORCHESTRATOR = 'From the orchestrator';

/**
 * Whether the words of a landing may be the orchestrator's: they are shown as
 * plain text, so that no link in them can pass for the one of Vespiary. One
 * from before the queue noted who worded it counts too.
 *
 * @param {{ kind: string, detail?: any }} approval - Any approval
 * @returns {boolean} False for the queue's own words and for other approvals
 */
export const isQuoted = ({ kind, detail }) =>
  kind === DECISION_KIND &&
  Boolean(detail?.landing) &&
  detail.landing.quoted !== false;

/**
 * Names the link to a change.
 *
 * @param {Pick<LandingChange, 'host'>} change - The change
 * @returns {string} e.g. `See the change on GitHub`
 */
export const seeChange = ({ host }) => `See the change on ${host}`;

/**
 * The lines about a change where text cannot carry a link: the address is
 * written out.
 *
 * @param {{ kind: string, state?: string, detail?: any }} approval - Any
 * approval. Once decided, nobody has to look at the change any more
 * @returns {string[]} The lines, none for an approval that lands nothing
 */
export const changeLines = approval => {
  const change = changeOf(approval);
  const decided = approval.state !== 'pending';
  if (change === undefined || (decided && !change)) {
    return [];
  }
  if (!change) {
    const command = compareCommand(commitsOf(approval));
    return command
      ? [NO_CHANGE_PAGE, `${COMPARE_ADVICE}: ${command}`]
      : [NO_CHANGE_PAGE];
  }

  const link = `${seeChange(change)}: ${change.url}`;

  return decided ? [link] : [link, CHANGE_ADVICE];
};
