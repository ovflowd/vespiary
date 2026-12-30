import { hash } from 'node:crypto';

import { READ_ROLES } from '#api/constants.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';
import { truncate } from '#core/text.mjs';
import {
  isChecksProposal,
  isDecision,
  NOTE_CHOICE,
} from '#services/decision-input.mjs';

import { chatView } from './chat-view.mjs';
import { newestReply } from './pane-capture.mjs';

/** @import { ProviderAdapter } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */

const asks =
  /^(?:(?:should|may|can|could|would|shall|do|does)\s+(?:I|we)\b|(?:go|okay|ready|thoughts|extend|approve|land|cancel|proceed|allow|choose|switch|retry|release)\b)/iu;

/** How a reply waits for the owner or speaks to them, by name too.
 * @param {string[]} names - What the owners are called
 * @returns {{ waiting: RegExp; addressed: RegExp; }}
 * Patterns for a pending decision and a direct address to the owner.
 */
const ownerPatterns = names => {
  const owner = ['owner', ...names].map(name => RegExp.escape(name)).join('|');

  return {
    waiting: new RegExp(
      String.raw`(?:^|[.!?]\s+)(?:your decision is (?:needed|required)(?: (?:before|on|for|to) [^.!?]+)?|waiting for (?:the )?(?:${owner})(?:['’]s (?:decision|answer|approval)| to (?:decide|answer|approve))?)[.!]?$`,
      'iu'
    ),
    addressed: new RegExp(String.raw`^(?:${owner}),\s*`, 'iu'),
  };
};

/** Look for a question for the owner in the assistant's own final paragraph. A
 * question to a requester (which, what, can you...) is a normal turn, not a
 * decision; only an address to the owner, a first-person request for
 * permission or a decision verb counts.
 * @param {string} text - Completed assistant output
 * @param {string[]} [names] - What the owners are called
 * @returns {string|null} The question or explicit wait
 */
export const ownerQuestion = (text, names = []) => {
  const clean = text
    .replaceAll(/^```[^\n]*\n[\s\S]*?^```\s*$/gmu, '')
    .trimEnd();
  const last =
    clean
      .split(/\n\s*\n/u)
      .at(-1)
      ?.trim() ?? '';
  if (!last || /^(?:>|\[tool |[“"])/u.test(last)) {
    return null;
  }
  const tail = last.replace(/^[•●-]\s*/u, '').replaceAll(/[*_]/gu, '');
  if (
    /\b(?:opened|filed|created|requested) (?:a |the )?(?:decision|approval)\b/iu.test(
      tail
    )
  ) {
    return null;
  }
  const question = tail
    .split(/[.!]\s+/u)
    .at(-1)
    ?.trim();
  const { waiting, addressed } = ownerPatterns(names);
  if (waiting.test(tail)) {
    return tail;
  }
  if (!question?.endsWith('?')) {
    return null;
  }
  return addressed.test(question) || asks.test(question) ? question : null;
};

/** Read the latest reply without the composer, prompt or provider status.
 * @param {string} text - Idle pane snapshot
 * @param {ProviderAdapter} adapter - Provider and its pane grammar
 * @returns {{ text: string; turn: string; }}
 * The relevant reply tail and latest turn, empty when no turn is visible.
 */
export const finalPaneReply = (text, adapter) => {
  const reply = chatView(text, {
    provider: adapter.id,
    hints: adapter.paneHints,
  });
  if (reply === text) {
    return { text: '', turn: '' };
  }
  const lines = newestReply(reply.split('\n'), adapter.paneHints);
  const last = lines.findLastIndex(line =>
    adapter.paneHints.reply.some(hint => hint.test(line))
  );
  return { text: lines.slice(Math.max(0, last)).join('\n'), turn: reply };
};

/**
 * @param {string} context - Question, with relevant context
 * @param {boolean} [intoChat] - The question came from a private chat, and the
 * note answers it there
 * @returns {{ context: string;
 * options: { label: string;
 * consequence: string;
 * }[];
 * default: string;
 * }} The clarification choice with deferral as the default.
 */
export const clarify = (context, intoChat) => ({
  context,
  options: [
    {
      label: NOTE_CHOICE,
      consequence: intoChat
        ? 'Sends the note you write into the private chat, as the answer to it. Vespiary does nothing else.'
        : 'Sends the note you write to the orchestrator. Vespiary does nothing else.',
    },
    {
      label: 'Defer',
      consequence: 'Leaves things as they are. Nothing is approved or changed.',
    },
  ],
  default: 'Defer',
});

const HIDDEN_QUESTION =
  'The orchestrator ended its turn with a question. It may repeat a private chat that not everyone here may read, so it is not copied here: on the server, `vespiary orchestrator attach` shows it.';

/** A token with a role reads requests and nobody's private chat, also one that
 * lists the person who made it. A person's own token has no role.
 * @param {OrchestratorRuntime['services']} services - The tokens
 * @param {number} now - Current time
 * @returns {Promise<boolean>} Whether such a token may still be used */
const readByNobody = async (services, now) => {
  const tokens = await services.tokens.list();
  return tokens.some(
    ({ role, expiresAt }) =>
      role !== 'orchestrator' &&
      READ_ROLES.some(read => read === role) &&
      (expiresAt === null || expiresAt > now)
  );
};

/**
 * Everyone on the team reads the question, and the reply may repeat a private
 * chat.
 *
 * @param {OrchestratorRuntime['services']} services - The requests
 * @param {{id:string}[]} people - Who reads it
 * @param {number} now - Current time
 * @returns {Promise<boolean>} Whether one of them may not read every private chat
 */
const hidesFromOne = async (services, people, now) => {
  /** @type {(string | null)[]} */
  const readers = people.map(({ id }) => id);
  const open = await readByNobody(services, now);
  if (open || !readers.length) {
    readers.push(null);
  }
  const [all, ...readable] = await Promise.all(
    [undefined, ...readers].map(dmReader =>
      services.requests.count({ dmReader })
    )
  );
  return readable.some(count => count !== all);
};

/** Whether an earlier question of the orchestrator still waits, so that each
 * turn does not add another. A request never expires, so only a day's old one
 * counts.
 * @param {OrchestratorRuntime['services']} services - Approvals and requests
 * @param {string} by - The orchestrator
 * @param {number} now - Current time
 * @returns {Promise<boolean>} Whether one is open */
const alreadyAsked = async (services, by, now) => {
  const pending = await services.approvals.pending();
  if (
    pending.some(
      a => isDecision(a) && !isChecksProposal(a) && a.requestedBy === by
    )
  ) {
    return true;
  }
  const open = await services.requests.list({
    status: 'open',
    waitingOn: 'human',
    limit: 200,
  });
  return open.some(
    request => request.fromLabel === by && now - request.createdAt < DAY_MS
  );
};

/** Post the question as a request that waits for a person. Its reply comes
 * back to the orchestrator.
 * @param {OrchestratorRuntime['services']} services - Requests
 * @param {{title:string,text:string}} question - What it asks
 * @param {string} by - The orchestrator */
const askPerson = async ({ requests }, { title, text }, by) => {
  const posted = await requests.post({
    title,
    text,
    source: 'mcp',
    fromLabel: by,
    requesterId: by,
    // Routed to the orchestrator first, so that handing it off records why.
    fromOwner: true,
  });
  await requests.handOff(posted.id, 'The orchestrator asks.', { by });
};

/** Ask for an owner question accidentally left in a reply.
 * @param {OrchestratorRuntime} runtime - The speaking orchestrator
 * @param {{text:string,turn:string}} reply - Completed assistant reply and turn identity
 */
export const detectDecision = async (runtime, { text, turn }) => {
  const people = await runtime.services.people.list();
  // An agent may write only the first word of a full name.
  const owners = people.filter(({ roles }) => roles.includes('owner'));
  const names = owners.flatMap(({ name, aliases }) => [
    name,
    name.split(' ', 1)[0],
    ...aliases,
  ]);
  const question = ownerQuestion(text, names);
  if (!question) {
    return;
  }
  const by = runtime.identity.actor;
  const key = `detected:${runtime.id}:${hash('sha256', JSON.stringify([turn, text.trim()]))}`;
  try {
    // Kept across restarts: the screen can still show an answered question.
    let last = runtime.lastDetectedDecision;
    if (!last) {
      last = await runtime.kvGet('detectedQuestion');
    }
    if (last === key) {
      return;
    }
    const now = runtime.clock.now();
    const waits = await alreadyAsked(runtime.services, by, now);
    if (!waits) {
      await runtime.kvSet('unfiledDecision', true);
      const hidden = await hidesFromOne(runtime.services, people, now);
      const asked = hidden
        ? 'The orchestrator has a question for an owner'
        : question;
      await askPerson(
        runtime.services,
        {
          title: truncate(
            scrubText(asked.replaceAll(/\s+/gu, ' '), Infinity),
            200
          ),
          text: hidden ? HIDDEN_QUESTION : scrubText(text, 12_000),
        },
        by
      );
    }
    await runtime.kvSet('unfiledDecision', false);
    await runtime.kvSet('detectedQuestion', key);
    runtime.lastDetectedDecision = key;
  } catch (error) {
    runtime.log.warn({ err: error }, 'Could not file an orchestrator question');
  }
};

/** Record receipt only after a wake reaches the orchestrator.
 * @param {OrchestratorRuntime} runtime - Requesting orchestrator
 * @param {string[]} refs - Decisions named in the wake */
export const recordAnswers = async (runtime, refs) => {
  await runtime.services.approvals.recordDecisionWake(
    runtime.identity.actor,
    refs
  );
  for (const ref of refs) {
    runtime.decidedApprovals.delete(ref);
  }
};

/** @param {OrchestratorRuntime} runtime - Speaking orchestrator
 * @param {string} text - Headless turn output
 * @returns {Promise<void>}
 */
export const detectHeadlessDecision = (runtime, text) =>
  detectDecision(runtime, {
    text: text.split(/\n?\[tool [^\n]+\]\n?/u).at(-1) ?? '',
    turn: String(runtime.clock.now()),
  });
