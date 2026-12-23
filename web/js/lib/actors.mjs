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
  ['vespiary', 'Vespiary'],
  ['cli', 'the CLI'],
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

/**
 * Who an actor is, inside a sentence such as "Resumed by the orchestrator". A
 * label someone chose is marked as one where it could pass for Vespiary's own
 * words, and an MCP client always is, since it names itself.
 *
 * @param {string | null | undefined} actor - e.g. `token:orchestrator`
 * @param {(id: string) => string | undefined} [titleOf] - A job's title, when
 * it is known
 * @returns {string} The words
 */
export const actorText = (actor, titleOf) => {
  const { name, role } = actorOf(actor);

  if (role === 'orchestrator') {
    return name === 'main' ? 'the orchestrator' : `orchestrator ${name}`;
  }
  if (role === 'agent') {
    return titleOf?.(name) || 'a job';
  }

  const chosen =
    role === 'MCP client' ||
    (role !== null && name !== `a ${role}` && OWN_WORDS.test(name));

  return chosen ? `the ${role} “${name}”` : name;
};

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
  const [, given = '', actor = label] =
    /^(?!token:oauth:)(.*? via )(token:.+)$/s.exec(label) ?? [];

  return given + actorText(actor, titleOf);
};
