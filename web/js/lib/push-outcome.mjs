/**
 * What became of a job's branch when it did not reach the Git host: where the
 * work is, why, and what to do. The daemon writes the sentence with this, and
 * the dashboard, the CLI and chat read it back the same way.
 */

/** @typedef {'certificate'|'login'|'network'|'moved'|'rejected'|'local'|'other'} PushCause */
/**
 * @typedef {object} PushOutcome
 * @property {PushCause} cause - Kind of reason
 * @property {string} label - The cause in a few words, empty when unknown
 * @property {string|null} node - Node that holds the work, when the text says
 * @property {string} reason - Why the push did not happen
 * @property {string} next - What to do about it, empty when unknown
 */

/** @typedef {{ pushError?: string | null, pushSkipped?: string | null }} PushFields */

/** Where the docs are for a reader outside the repository. */
export const DOCS_BASE = 'https://github.com/ovflowd/vespiary/blob/main/';

/** The page a certificate failure points to. */
export const TLS_DOCS = 'docs/git-hosts.md';

/** @type {Record<PushCause,string>} */
export const PUSH_CAUSES = {
  certificate: 'certificate not trusted',
  login: 'login refused',
  network: 'Git host not reached',
  moved: 'branch moved on the Git host',
  rejected: 'push refused',
  local: 'project keeps branches local',
  other: '',
};

/** How Git's transport names a failure, which says more than its details.
 * @type {[RegExp, PushCause][]} */
const TRANSPORT = [
  [/^certificate not trusted/, 'certificate'],
  [/^(?:authentication failed|permission denied)/, 'login'],
  [/^network error/, 'network'],
  [/^non-fast-forward/, 'moved'],
  // Git gave no reason of the host with a bare "rejected", so no rule is known.
  [/^(?:rejected(?: \(|:)|hook declined)/, 'rejected'],
];

/** What other steps of a push say, such as asking the host for a login.
 * @type {[RegExp, PushCause][]} */
const WORDS = [
  // A broken TLS connection is the network's, not the certificate's.
  [/certificate|self[- ]signed|altnames/i, 'certificate'],
  [
    /credential expired|could not refresh the login|authentication|could not read username|permission denied|\bHTTP 40[13]\b/i,
    'login',
  ],
  [/push refused: non-fast-forward|fetch first/i, 'moved'],
  [
    /did not answer|unable to access|hung up|could not resolve|could not read from remote|timed out|connection|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|no route to host|temporarily unavailable|limits requests|\bHTTP (?:429|5\d\d)\b/i,
    'network',
  ],
  [
    /push refused|push skipped|rejected|declined|protected branch|GH0\d\d/i,
    'rejected',
  ],
];

/**
 * Sorts a failed push by what a person has to do about it.
 *
 * @param {string} reason - Why the push failed, without any advice
 * @returns {PushCause} Its kind
 */
export const pushCause = reason => {
  const transport = /git transport failed: (.*)$/s.exec(reason)?.[1];
  const rules = transport === undefined ? WORDS : TRANSPORT;
  // People and agents name branches, such as `fix/certificate-rotation`.
  const text =
    transport ??
    reason.replaceAll(/branch protection for [\w./-]+/g, 'branch protection');
  return rules.find(([pattern]) => pattern.test(text))?.[1] ?? 'other';
};

/**
 * Both steps go through the daemon. Nobody is sent to run Git in a clone that
 * jobs write. The primary can retrieve the saved commit.
 *
 * @param {boolean} [elsewhere] - Whether a satellite has the commit
 * @returns {string} How the work gets to the host
 */
const again = elsewhere =>
  elsewhere
    ? 'connect the satellite and use Push again on the primary'
    : "use Push again on the job's page (CLI: vespiary jobs push)";

/**
 * The next step for each cause.
 *
 * @param {PushCause} cause - Kind of reason
 * @param {boolean} [elsewhere] - Whether a satellite has the commit
 * @returns {string} One or two sentences, empty for a project that keeps
 * its branches
 */
export const pushNext = (cause, elsewhere) => {
  const push = again(elsewhere);
  switch (cause) {
    case 'certificate':
      return `Add the CA of the Git host to the trust store Git uses on that node (${TLS_DOCS}), then ${push}.`;
    case 'login':
      return `Sign in to the Git host again with an account that may push to this repository, then ${push}.`;
    case 'network':
      return `Once the Git host answers, ${push}.`;
    case 'moved':
      return 'The branch on the Git host has commits this work lacks. Run the job again on the current branch.';
    case 'rejected':
      return `Read the reason and fix the work in a new job. Only if the rule itself is wrong, have whoever set it change it, then ${push}.`;
    case 'local':
      return "Turn on pushing in the project's settings.";
    default:
      return `Fix the cause, then ${push}.`;
  }
};

/**
 * Git explains itself in several lines, some with a full stop.
 *
 * @param {string} reason - Scrubbed failure
 * @returns {string} One sentence
 */
const sentence = reason =>
  reason.trim().replaceAll(/\s+/g, ' ').replace(/\.*$/, '.');

const SAVED = /^The work is saved on node (.+?) but not pushed: (.*)$/s;

/** What releases up to 0.3.0-rc.7 advised for every cause. */
const EARLIER =
  /^(.*?\.) (Sign in to the Git host again if the login stopped working, then (?:retry the push|push the branch from that node)\.)$/s;

/**
 * Says that finished work is safe, why it is not on the Git host and how it
 * gets there.
 *
 * @param {{ node: string, reason: string, elsewhere?: boolean }} saved - The
 * node with the commit, the scrubbed failure, and whether that node is a
 * satellite
 * @returns {string} The note
 */
export const savedText = ({ node, reason, elsewhere }) =>
  `The work is saved on node ${node} but not pushed: ${sentence(reason)} ${pushNext(pushCause(reason), elsewhere)}`;

/**
 * Splits the reason from the advice after it.
 *
 * @param {string} text - What follows "not pushed: "
 * @returns {{ reason: string, next: string, cause: PushCause }} Both parts
 */
const split = text => {
  const rest = text.replace(
    /run the job again: a satellite cannot push saved work later\.$/,
    `${again(true)}.`
  );
  for (const elsewhere of [false, true]) {
    for (const key of Object.keys(PUSH_CAUSES)) {
      const cause = /** @type {PushCause} */ (key);
      const next = pushNext(cause, elsewhere);
      if (cause !== 'local' && rest.endsWith(` ${next}`)) {
        return { reason: rest.slice(0, -next.length - 1), next, cause };
      }
    }
  }
  const earlier = EARLIER.exec(rest);
  const reason = earlier?.[1] ?? rest;
  const cause = pushCause(reason);
  // Their advice sent people to Git on the node, so today's step replaces it.
  const next = earlier
    ? pushNext(cause, earlier[2].includes('from that node'))
    : '';
  return { reason, next, cause };
};

/**
 * Reads what a job says about its branch.
 *
 * @param {PushFields} job - The job, or the outcome of its branch
 * @returns {PushOutcome | null} Why the branch is not on the Git host, or
 * null when it is or was never meant to be
 */
export const readPush = ({ pushError, pushSkipped }) => {
  if (!pushError) {
    return pushSkipped
      ? {
          cause: 'local',
          label: PUSH_CAUSES.local,
          node: null,
          reason: 'This project keeps branches local.',
          next: pushNext('local'),
        }
      : null;
  }
  const saved = SAVED.exec(pushError);
  if (saved) {
    const parts = split(saved[2]);
    return { ...parts, label: PUSH_CAUSES[parts.cause], node: saved[1] };
  }
  // Text of an older release, or of a job that had nothing to save.
  const cause = pushCause(pushError);
  return {
    cause,
    label: PUSH_CAUSES[cause],
    node: null,
    reason: pushError,
    next: '',
  };
};

/**
 * The outcome in one line, for a tooltip, a table or chat.
 *
 * @param {Pick<PushOutcome, 'label' | 'node'>} push - What `readPush` found
 * @returns {string} Where the work is and why, without the next step
 */
export const pushLine = ({ label, node }) =>
  [
    label ? `Not pushed: ${label}` : 'Not pushed',
    node ? `Work saved on node ${node}` : '',
  ]
    .filter(Boolean)
    .join('. ');
