import { conflict, VespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';
import { pushCause } from '#web/lib/push-outcome.mjs';

import { OWN_GIT } from './constants.mjs';

/**
 * What a failed Git says to people, to chat and to the orchestrator.
 *
 * Git quotes a name without escaping it, and after such a name come sentences
 * of Git's own that tell a reader to remove a file or to run a command. A job
 * chooses names: of a branch, of a file in its checkout. So a message carries
 * Git's first `fatal:` or `error:` line, or its first line if it has neither,
 * and nothing else of Git's. What Vespiary itself knows
 * about a failure follows in its own words, which never give a command to run.
 * The whole text stays on the error, for the log and for the code that tells
 * one failure from another.
 */

/** The longest first line a message carries. */
const LINE_MAX = 500;

/**
 * Failures Vespiary knows, by what Git wrote anywhere in its answer, and what
 * it says about each. The first two are next steps. The others repeat a cause
 * that Git may name on another line, in the words the code looks for that
 * reads only the message.
 *
 * @type {[RegExp, (said: string) => string][]}
 */
const NEXT = [
  [
    /\.lock': File exists|Another git process seems to be running|cannot lock ref/i,
    () =>
      `A lock file of an earlier Git run is in the way. Check that no job and no Git of yours works in that repository, then see ${OWN_GIT} before anything there is removed.`,
  ],
  [
    /dubious ownership/i,
    () =>
      `Git does not trust the owner of that folder and did nothing there. Find out who owns it and why before any setting is changed: ${OWN_GIT}.`,
  ],
];

/** How Git and the programs it starts name a full disk. */
const FULL_WORDS =
  /no space left on device|disk quota exceeded|out of diskspace|database or disk is full/i;

/**
 * These also say what Vespiary and SSH wrote around Git's own lines. No sentence
 * here has a word that would sort a push another way than the answer does.
 *
 * @type {[RegExp, (said: string) => string][]}
 */
const CAUSES = [
  [
    /host key verification failed/i,
    () =>
      'SSH did not accept the key of the Git host: host key verification failed.',
  ],
  [
    /permission denied \(publickey/i,
    () => 'The Git host took no SSH key: permission denied (publickey).',
  ],
  [
    /Filters run in the sandbox of Git/,
    () =>
      'An external filter failed in the sandbox of Git, which shows only programs in /usr.',
  ],
  [
    /^warning: not in Git's sandbox, /m,
    () => 'Some of your CA settings were not given to Git in its sandbox.',
  ],
  [
    FULL_WORDS,
    said => `The disk is full: ${FULL_WORDS.exec(said)?.[0].toLowerCase()}.`,
  ],
  [
    /could not resolve host|timed out|connection reset|hung up|connection refused|failed to connect/i,
    said => `The Git host could not be reached: ${reach(said)}.`,
  ],
  [
    /failed to write commit object/i,
    said =>
      /sign[\s\S]*failed to write commit object/i.test(said)
        ? `The commit could not be signed (${signer(said)}): Git failed to write commit object.`
        : 'Git failed to write commit object.',
  ],
];

/** Vespiary's words for a cause that `pushCause` found on a later line. */
const SORTS_AS = {
  certificate: 'The certificate of the Git host is not trusted.',
  login: 'The Git host refused the authentication.',
  network: 'The Git host did not answer.',
  moved: 'Push refused: non-fast-forward.',
  rejected: 'Push refused.',
  local: '',
};

/** How a host stays away, in the words the queue looks for. */
const REACH = [
  'could not resolve host',
  'connection timed out',
  'timed out',
  'connection reset',
  'hung up',
  'connection refused',
  'failed to connect',
];

/** What a signer says, in the words the queue looks for. */
const SIGNER = [
  'signer holds another key',
  'no private key found',
  'no signing key',
  'gpg failed to sign',
  'failed to sign the data',
];

/**
 * @param {string[]} words - Fixed words, the most exact first
 * @param {string} said - What Git wrote
 * @param {string} other - What to say if none is in it
 * @returns {string} The first of them that Git wrote
 */
const named = (words, said, other) =>
  words.find(word => said.toLowerCase().includes(word)) ?? other;

/**
 * @param {string} said - What Git wrote
 * @returns {string} A connection failure label suitable for the job result.
 */
const reach = said => named(REACH, said, 'no answer');

/**
 * @param {string} said - What Git wrote
 * @returns {string} A signing failure label suitable for the job result.
 */
const signer = said => named(SIGNER, said, 'the signer failed');

/**
 * The line of Git's answer that says what failed: the first `fatal:` or
 * `error:` one. An answer without such a line gives its first one that is no
 * hint.
 *
 * @param {string} said - What Git wrote, secrets removed
 * @returns {string} One line, cut if it is very long
 */
export const firstGitLine = said => {
  const lines = said.split(/\r?\n/).map(line => line.trim());
  const first =
    lines.find(line => /^(?:fatal|error):/.test(line)) ??
    lines.find(line => line && !line.startsWith('hint:'));
  return cutText(first ?? '', LINE_MAX);
};

/**
 * @param {string} line - Git's line
 * @param {string[]} notes - Vespiary's sentences about the failure
 * @returns {string} One text of both
 */
const withNotes = (line, notes) => {
  const ended = notes.length ? line.replace(/[:.]*$/, '.') : line;
  return [ended, ...notes].filter(Boolean).join(' ');
};

/** The commands that talk to a remote without being a transport of a push. */
const REMOTE = new Set(['clone', 'fetch', 'pull']);

/**
 * What a message carries of a failed Git: its first line, and what Vespiary
 * knows about the failure.
 *
 * @param {string} said - What Git wrote, secrets removed
 * @param {string} [command] - The command of Git that failed
 * @returns {string} That line, then Vespiary's own sentences
 */
export const shownGit = (said, command = '') => {
  const line = firstGitLine(said);
  const notes = [
    ...NEXT.filter(([pattern]) => pattern.test(said)),
    ...CAUSES.filter(([pattern]) => pattern.test(said) && !pattern.test(line)),
  ].map(([, note]) => note(said));
  // What became of a push is read from its message, so the message of a
  // command with a remote has to sort as all that Git wrote does.
  const cause = REMOTE.has(command) ? pushCause(said) : 'other';
  if (cause !== 'other' && pushCause(withNotes(line, notes)) !== cause) {
    notes.push(SORTS_AS[cause]);
  }
  return withNotes(line, notes);
};

/** A Git that failed. Its message is for people, `said` is all Git wrote. */
export class GitFailure extends VespiaryError {
  /**
   * @param {string} message - What a person reads
   * @param {string} said - The whole answer of Git, secrets removed
   */
  constructor(message, said) {
    super('E_INTERNAL', message);
    /** The whole answer of Git, for the log and for telling failures apart. */
    this.said = said;
  }

  /**
   * The code that sorts failures by their text reads all that Git wrote. No
   * message to a person is made this way.
   *
   * @returns {string} The message and Git's whole answer
   */
  toString() {
    return `${this.name}: ${this.message}\n${this.said}`;
  }
}

/**
 * A step that a failed Git command stops.
 *
 * @param {string} what - What could not be done
 * @param {string} stderr - What Git wrote
 * @returns {VespiaryError} The conflict to throw, which keeps all of it
 */
export const gitConflict = (what, stderr) => {
  const said = scrubText(stderr.trim(), Infinity);
  const message = `${what}: ${shownGit(said)}`;
  return conflict(message, undefined, new GitFailure(message, said));
};

/**
 * All that Git wrote for a failure, also if another error wraps it. The code
 * that sorts failures reads this with the message. No message is made of it.
 *
 * @param {unknown} error - Anything thrown
 * @returns {string} Git's whole answer, or nothing if no Git failed
 */
const gitSaid = error => {
  /** @type {string[]} */
  const all = [];
  let at = error;
  for (let depth = 0; at instanceof Error && depth < 8; depth++) {
    if (at instanceof GitFailure) {
      all.push(at.said);
    }
    at = at.cause;
  }
  return all.join('\n');
};

/**
 * What the code reads to sort a failure: its message as before, and after it
 * all that Git wrote.
 *
 * @param {unknown} error - Anything thrown
 * @returns {string} The text to match on
 */
export const sortingText = error => {
  const message = error instanceof Error ? error.message : String(error);
  const said = gitSaid(error);
  return said ? `${message}\n${said}` : message;
};
