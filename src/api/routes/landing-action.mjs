import { commandWords, listed, shown } from '#access/sensitive.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { commandText } from '#web/lib/policy-draft.mjs';

/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * What choosing an option of one decision does that is on the list: adding
 * checks. Those run in every later job, and only an owner's own session may
 * add them, as they came from an agent. An option that lands is not asked
 * about here: a landing is asked about in `answerDecision`, since the CLI on the
 * server is refused it too.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The services
 * @param {Approval} decision - The decision
 * @param {string} label - The option
 * @returns {Promise<SensitiveAction | null>} The action
 */
export const optionAction = async (ctx, decision, label) => {
  const { options } = decisionDetail(decision);
  const action = options.find(option => option.label === label)?.action;

  if (action?.type !== 'add_checks') {
    return null;
  }

  const project = await ctx.services.projects.get(action.project);
  const commands = action.commands.map(command =>
    commandWords(commandText(command))
  );
  const setup = action.setup
    ? `, and ${commandWords(action.setup)} before every job`
    : '';

  return {
    line: 'commands',
    page: `/approvals/${encodeURIComponent(decision.ref)}`,
    where: 'Approvals',
    sessionOnly: true,
    sentence: `Run ${listed(commands)} before every commit in ${shown(project.name)}${setup}`,
  };
};
