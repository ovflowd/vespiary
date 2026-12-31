/**
 * What masking left of an actor in events stored before actors were kept.
 * A colon stays in what an older dashboard or log export shows.
 */
const MASKED = /^(token|passkey)[=:]\s*\[redacted\]$/;

/** An actor recorded by its token's id instead of its label. */
const TOKEN_ID = /^t_[0-9a-hjkmnp-tv-z]{22}$/;

/**
 * Who a token is, by its label: an orchestrator's is `orchestrator` or
 * `orchestrator:<id>`, an agent's `job <id>`, and an MCP client's that signed
 * in with OAuth `oauth:<client name> (<client id>)`.
 *
 * @param {string} label - The token's label
 * @returns {{ name: string, role: string }} e.g. `east`, `orchestrator`
 */
const tokenActor = label => {
  if (label === 'orchestrator') {
    return { name: 'main', role: 'orchestrator' };
  }

  if (label.startsWith('orchestrator:')) {
    return { name: label.slice('orchestrator:'.length), role: 'orchestrator' };
  }

  if (label.startsWith('job ')) {
    return { name: label.slice('job '.length), role: 'agent' };
  }

  if (label.startsWith('oauth:')) {
    const client = label.slice('oauth:'.length);

    return {
      name: /^(.+) \([^()]+\)$/s.exec(client)?.[1] ?? client,
      role: 'MCP client',
    };
  }

  return { name: TOKEN_ID.test(label) ? 'a token' : label, role: 'token' };
};

/** Actors that name themselves with one word. */
const FIXED = new Map([
  ['ci-repair', 'CI repair'],
  ['vespiary', 'Vespiary'],
  ['cli', 'the CLI'],
  ['doctor', 'the doctor'],
  ['janitor', 'the janitor'],
  ['merge-queue', 'the merge queue'],
  ['orchestrator', 'the orchestrator'],
  ['review-autopilot', 'review autopilot'],
  ['seed', 'the config file'],
  ['updates', 'the updater'],
]);

/**
 * Who an actor is, for display. Tokens carry their label (`token:<label>`), a
 * passkey session its passkey's (`passkey:<label>`), and a person deciding in
 * chat is named as is.
 *
 * @param {string | null | undefined} actor - e.g. `token:orchestrator:east`
 * @returns {{ name: string, role: string | null }} e.g. `east`, `orchestrator`
 */
export const actorOf = actor => {
  if (!actor) {
    return { name: 'nobody', role: null };
  }

  const masked = MASKED.exec(actor)?.[1];
  if (masked) {
    return { name: `a ${masked}`, role: masked };
  }

  const [, kind, label = ''] =
    /^(token|passkey|job|person|chat):(\S.*)$/s.exec(actor) ?? [];
  switch (kind) {
    case 'token':
      return tokenActor(label);
    case 'passkey':
      return { name: label, role: 'passkey' };
    case 'job':
      return { name: label, role: 'agent' };
    case 'person':
      return { name: 'a person', role: null };
    case 'chat':
      return { name: label, role: null };
    default:
      return { name: FIXED.get(actor) ?? actor, role: null };
  }
};

/**
 * The job an actor worked for.
 *
 * @param {string | null | undefined} actor - e.g. `token:job j_1`
 * @returns {string | null} The job's id
 */
export const actorJob = actor => {
  const { name, role } = actorOf(actor);

  return role === 'agent' ? name : null;
};

/** How the words for Vespiary's own actors begin. A label can read the same. */
const OWN_WORDS = /^(?:an?|the|job|nobody|orchestrator|vespiary)\b/i;

/** Marks that read as a double quotation mark, or as the half of one. */
const DOUBLE = /[“”„‟"«»ʺ˝ˮ˶″‴‶‷⁗❝❞❠⹂〃〝〞〟＂]/gu;
const SINGLE = /['‘’‚‛`´ʹʻʼʽˈˊˋ′‵‹›❛❜＇]{2,}/gu;

/**
 * A name someone chose, marked as one. It cannot end the marks early and go
 * on as if Vespiary said the rest: a double quotation mark of its own, or a
 * character that looks like one, becomes a single one, a run of single ones
 * becomes one, and it stays on one line. Characters that are not seen but
 * change how text reads (direction and zero-width controls) are left out.
 *
 * @param {string} name - e.g. a job's title or a token's label
 * @returns {string} e.g. `“Fix login”`
 */
export const quoted = name =>
  `“${name
    .replaceAll(/\p{Cf}/gu, '')
    .replaceAll(DOUBLE, "'")
    .replaceAll(SINGLE, "'")
    .replaceAll(/[\s\p{Cc}]+/gu, ' ')
    .trim()}”`;

/**
 * Who an actor is, in words. A label someone chose is marked as one where it
 * could pass for Vespiary's own words, and an MCP client always is, since it
 * names itself.
 *
 * @param {string | null | undefined} actor - e.g. `token:orchestrator`
 * @param {(id: string) => string | undefined} jobWords - The words for a job
 * @returns {string} The words
 */
const wordsFor = (actor, jobWords) => {
  const { name, role } = actorOf(actor);

  if (role === 'orchestrator') {
    return name === 'main' ? 'the orchestrator' : `orchestrator ${name}`;
  }
  if (role === 'agent') {
    return jobWords(name) || 'a job';
  }

  const chosen =
    role === 'MCP client' ||
    (role !== null && name !== `a ${role}` && OWN_WORDS.test(name));

  return chosen ? `the ${role} ${quoted(name)}` : name;
};

/**
 * @param {(id: string) => string | undefined} [titleOf] - A job's title
 * @returns {(id: string) => string | undefined} The words for a job. Whoever
 * queued it chose its title, so it is marked as one: `job “the orchestrator”`
 * never reads as the orchestrator or a person.
 */
const byTitle = titleOf => id => {
  const title = titleOf?.(id);

  return title ? `job ${quoted(title)}` : undefined;
};

/**
 * Who an actor is, inside a sentence such as "Resumed by the orchestrator",
 * a job by its title.
 *
 * @param {string | null | undefined} actor - e.g. `token:orchestrator`
 * @param {(id: string) => string | undefined} [titleOf] - A job's title, when
 * it is known
 * @returns {string} e.g. `the orchestrator`, `job “Fix login”`, `a job`
 */
export const actorText = (actor, titleOf) => wordsFor(actor, byTitle(titleOf));

/**
 * Who an actor is where no title is at hand, as in chat and in an export: a
 * job by its id, or a part of it.
 *
 * @param {string | null | undefined} actor - e.g. `token:job j_1`
 * @param {(id: string) => string} idOf - What to show of a job's id
 * @returns {string} e.g. `the orchestrator`, `job 4f7k2m`
 */
export const actorById = (actor, idOf) =>
  wordsFor(actor, id => `job ${idOf(id)}`);

/** A sender label: a name of the caller's choice, then its actor. */
const SENDER = /^(?!token:oauth:)(.*? via )(token:.+)$/s;

/**
 * A request's sender label with its actor in words. A caller may put a name of
 * its own choice before it, which stays exactly as given. An MCP client's name
 * can hold a "via" too, so what follows the first actor is part of its label.
 *
 * @param {string} label - e.g. `Release bot via token:ops`
 * @param {(id: string) => string | undefined} [titleOf] - A job's title, when
 * it is known
 * @returns {string} e.g. `Release bot via ops`
 */
export const senderText = (label, titleOf) => {
  const [, given = '', actor = label] = SENDER.exec(label) ?? [];

  return given + actorText(actor, titleOf);
};

/**
 * A request's sender label in words, a job by its id: see `actorById`.
 *
 * @param {string} label - e.g. `Release bot via token:job j_1`
 * @param {(id: string) => string} idOf - What to show of a job's id
 * @returns {string} e.g. `Release bot via job 4f7k2m`
 */
export const senderById = (label, idOf) => {
  const [, given = '', actor = label] = SENDER.exec(label) ?? [];

  return given + actorById(actor, idOf);
};
