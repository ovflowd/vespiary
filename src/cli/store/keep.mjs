/**
 * The question of `vespiary restore` onto an empty installation: whether to
 * keep the credentials of the backup.
 */
import { escapeControls } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { CredentialOffer, PeopleAfter } from '#services/restore-types.d.ts' */
/** @import { CommandContext } from '../types.d.ts' */

/**
 * @param {Command} command - `vespiary restore`
 * @returns {Command} It, with the option that answers yes
 */
export const keepOption = command =>
  command.option(
    '--keep-credentials',
    'onto an empty installation: keep the backup’s credentials, and list where each can go'
  );

/**
 * @param {CredentialOffer} offer - A credential of the backup
 * @returns {string} It in one line, with where it can go
 */
const offerLine = ({ what, name, to }) =>
  escapeControls(`${what} ${name}${to.length ? `: ${to.join(', ')}` : ''}`);

/**
 * @param {PeopleAfter} people - Who is there after the restore
 * @returns {string[]} What the question says of them, if anything
 */
const peopleLines = ({ back, gone }) => [
  ...(back.length
    ? [
        'These people come back with the backup, and can use what you keep as far as their role allows:',
        ...back.map(({ name, roles }) =>
          escapeControls(`  ${name} (${roles.join(', ') || 'no role'})`)
        ),
      ]
    : []),
  ...(gone.length
    ? [
        escapeControls(
          `Not in the backup, so gone after the restore: ${gone.join(', ')}`
        ),
      ]
    : []),
];

/**
 * Lists the credentials of the backup with where each can go, and asks whether
 * to keep them. Only a yes keeps them, and --yes is not one.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {(list: CredentialOffer[], people: PeopleAfter) =>
 * Promise<CredentialOffer[]>} Asks, and tells which stay
 */
export const credentialsAsker = ctx => async (list, people) => {
  const lines = [
    'This installation is empty. The backup holds these credentials, and each can be sent to the addresses after it:',
    ...list.map(credential => `  ${offerLine(credential)}`),
    ...peopleLines(people),
  ];
  const { keepCredentials, yes, json } = ctx.opts;

  if (keepCredentials) {
    if (!json) {
      for (const line of lines) {
        ctx.out.line(line);
      }
    }

    return list;
  }

  if (yes || !ctx.interactive) {
    return [];
  }

  const kept = await ctx.prompt.confirm({
    message: [
      ...lines,
      'Keep them? Agents, the orchestrator, chat channels and queues stay off until you turn them on. Else each comes back without its credential.',
    ].join('\n'),
    initialValue: false,
  });

  return kept === true ? list : [];
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {CredentialOffer[]} kept - What stays of the backup
 * @returns {void}
 */
export const printKept = ({ out }, kept) => {
  if (kept.length > 0) {
    out.line(
      `kept ${kept.length} credentials of the backup. Agents, the orchestrator, chat channels, runner pools and queues are off, accounts are disabled, and no project or host uses a kept Git account: turn on what you want used`
    );
  }
};
