import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict, hasErrorCode, invalid } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { CHECKS_KEY } from '#services/constants.mjs';
import { checksAction } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { checkName } from './check-name.mjs';
import { enqueueCheck } from './queue/check-jobs.mjs';
import { notRun, unable } from './queue/evidence.mjs';
import { dismiss, unfinished } from './queue/gate-workers.mjs';
import { digest, policyFor } from './queue/policy.mjs';

/** @import { Approval, Job, Project } from '#services/types.d.ts' */
/** @import { ChecksAction, DecisionInput, DecisionOrigin } from '#services/decision-types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * What a project was asked. `answered` holds each command that needs no other
 * question: alone, or with the setup command it failed with.
 *
 * @typedef {{ ref?: string, job?: string, answered: string[] }} Asked
 */
/** @typedef {{ asked: Asked, approval?: Approval, action?: ChecksAction }} Standing */
/** @typedef {{ approval: Approval, action: ChecksAction, job: string }} Accepted */

const PROPOSALS = 'git.check-proposals';

/** How often a run may start that a restart or the network ends early. */
const MAX_ATTEMPTS = 3;

/** Failures that are the commands' own, so another run ends the same. SIGTERM
 * and SIGKILL come from outside, as when the machine shuts down. */
const COMMANDS_FAILED =
  /^(?:setup command |timed out after |killed by SIG(?!TERM|KILL))/;

/** What an edit of a project needs, also inside another transaction. */
const SERIALIZABLE = { serializable: true };

const fields = checksAction.shape;

export const proposalInput = z.strictObject({
  commands: fields.commands.describe(
    'each as its program and arguments, such as ["npm", "test"]. No shell'
  ),
  setup: fields.setup.describe(
    'shell command that prepares a fresh checkout for them, such as npm ci. Used if the project has none'
  ),
  source: fields.source.describe('where it is written, such as AGENTS.md:12'),
  quote: fields.quote.describe('the words there, shown to the owner'),
});

/**
 * @param {readonly unknown[]} parts - A command, or one with its setup
 * @returns {string} The key for the parts.
 */
const keyOf = parts => JSON.stringify(parts);

/**
 * How far the last question of a project got. An answer other than yes ends it
 * here, and so does the clock: only whoever answered is not asked again.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Asked | undefined} stored - What was saved
 * @returns {Promise<Standing>} Where it stands: an approval while the question
 * is open, its action too once an owner accepted it
 */
const standing = async ({ services, clock }, stored) => {
  const answered = stored?.answered ?? [];
  if (!stored?.ref) {
    return { asked: { answered } };
  }

  const approval = await services.approvals.get(stored.ref);
  const { options, choice, confirmed } = decisionDetail(approval);
  const action = options
    .map(option => option.action)
    .find(item => item?.type === 'add_checks');

  if (approval.state === 'pending' && approval.expiresAt > clock.now()) {
    return { asked: stored, approval };
  }
  if (approval.state !== 'approved' || !action) {
    return { asked: { answered } };
  }

  const yes = options.find(option => option.label === choice)?.action;
  if (!yes) {
    return {
      asked: { answered: [...answered, ...action.commands.map(keyOf)] },
    };
  }

  // A yes without the passkey came through an older Vespiary, so ask again.
  return confirmed && services.approvals.answerStands(approval).ok
    ? { asked: stored, approval, action }
    : { asked: { answered } };
};

/**
 * Saves how far a question got, unless another member did.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {string} project - The project's id
 * @param {Asked | undefined} stored - What it replaces
 * @param {Asked} asked - The new state
 * @returns {Promise<void>}
 */
const save = async ({ services }, project, stored, asked) => {
  const saved = await services.kv.compareAndSet(
    PROPOSALS,
    project,
    stored,
    asked
  );
  if (!saved) {
    throw conflict('Another proposal of checks came first. Try again');
  }
};

/**
 * The commands of a proposal that nobody answered about yet.
 *
 * @param {string[][]} proposed - What the agent named
 * @param {{ checks: string[][], answered: string[], prepared: string | null }}
 * past - The checks in force, the earlier answers, and the setup command the
 * proposal would run with
 * @returns {string[][]} The new ones, each once
 */
const unanswered = (proposed, { checks, answered, prepared }) => {
  const known = new Set([...checks.map(keyOf), ...answered]);
  const fresh = new Map(proposed.map(command => [keyOf(command), command]));

  return [...fresh]
    .filter(
      ([key, command]) =>
        !known.has(key) && !known.has(keyOf([command, prepared]))
    )
    .map(([, command]) => command);
};

/**
 * Refuses more checks than a project can have.
 *
 * @param {Project} project - The project
 * @param {string[][]} checks - Those in force
 * @param {string[][]} added - The new ones
 * @returns {string[][]} All of them
 */
const withChecks = ({ name }, checks, added) => {
  const all = [...checks, ...added];
  if (!landPolicy.shape.checks.safeParse(all).success) {
    throw invalid(
      `${name} already has ${checks.length} checks and cannot take ${added.length} more`
    );
  }
  return all;
};

/**
 * The question in Vespiary's own words. What the agent wrote stays out of them,
 * so it cannot mislead about what the button does.
 *
 * @param {Project} project - The project
 * @param {ChecksAction} action - What a yes does
 * @returns {Pick<DecisionInput, 'title' | 'context' | 'options'>} The decision
 */
const question = (project, action) => {
  const kept = action.setup
    ? ' The project also keeps the setup command, which then runs before every job, reviews included.'
    : '';

  return {
    title: `Add checks to ${project.name}`,
    context:
      'An agent asks to run these commands before every commit in this project.',
    options: [
      {
        label: 'Add checks',
        consequence: `Vespiary runs these commands once on the current code of ${project.name}. If all of them pass, every job and every landing has to pass them from then on.${kept}`,
        action,
      },
      {
        label: 'No',
        consequence:
          'Nothing changes, and no agent can ask about these commands again.',
      },
    ],
  };
};

/**
 * Asks an owner to add checks to a project. The agent only names the commands
 * and where it read them, and nothing runs before the answer.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - The project
 * @param {z.input<typeof proposalInput>} input - The proposed checks
 * @param {Pick<DecisionOrigin, 'by' | 'principal'> & { job?: string }} origin
 * - Who proposes them, and the job it works on
 * @returns {Promise<Approval>} The decision to wait for
 */
export const proposeChecks = async (ctx, project, input, origin) => {
  const { kv, approvals } = ctx.services;
  const data = parseInput(proposalInput, input, 'proposal');
  const shown = { commands: data.commands, setup: data.setup };
  if (!isDeepStrictEqual(scrubRecord(shown), shown)) {
    throw invalid(
      'An owner would not see these commands whole. Leave out what looks like a secret'
    );
  }
  const { checks } = await policyFor(ctx, project);

  return kv.transaction(async () => {
    const stored = await kv.get(PROPOSALS, project.id);
    const { asked, approval, action } = await standing(ctx, stored);
    if (approval) {
      throw conflict(
        action
          ? `An owner accepted checks for ${project.name} (decision ${approval.ref}), and Vespiary is trying them`
          : `Decision ${approval.ref} already asks about checks for ${project.name}`
      );
    }

    const { setup: proposed, ...words } = data;
    const commands = unanswered(data.commands, {
      checks,
      answered: asked.answered,
      prepared: project.setupCommand ?? proposed ?? null,
    });
    if (!commands.length) {
      throw conflict(
        `Nothing to ask: ${project.name} already has these checks, or an owner already answered about them`
      );
    }
    withChecks(project, checks, commands);

    const card = await approvals.createDecision(
      {
        ...question(project, {
          type: 'add_checks',
          project: project.id,
          ...words,
          commands,
          ...(!project.setupCommand && proposed && { setup: proposed }),
        }),
        work_ref: origin.job,
      },
      {
        by: origin.by,
        principal: origin.principal,
        key: `${CHECKS_KEY}${project.id}`,
        proposal: true,
      }
    );
    await save(ctx, project.id, stored, { ...asked, ref: card.ref });
    return card;
  });
};

/**
 * Whether the run of accepted checks may still get to their results. The queue
 * would also try a wrong setup command again, for nothing.
 *
 * @param {Job} job - The run
 * @returns {boolean} False once its state or error is final
 */
const goesOn = ({ state, error, metadata }) =>
  state === 'parked'
    ? // Held, or waiting for a person in another way.
      metadata.parkReason !== 'attempts'
    : unfinished.has(state) && !COMMANDS_FAILED.test(error ?? '');

/**
 * Why accepted checks cannot be added after their run.
 *
 * @param {Job | null} job - The finished run, or null if somebody deleted it
 * @param {Project} project - The project
 * @param {string[][]} checks - The accepted commands
 * @returns {{ problem: string, tried: boolean }} The reasons, or nothing when
 * all of them passed, and whether the run says anything about the commands
 */
const outcomeOf = (job, project, checks) => {
  const results = job?.metadata.mergeReport;
  if (
    job?.state !== 'succeeded' ||
    job.metadata.mergeSource !== digest(project.source) ||
    results?.length !== checks.length
  ) {
    const problem = job?.error || 'The run ended with no result';
    return { problem, tried: COMMANDS_FAILED.test(problem) };
  }
  const failed = checks
    .filter((_, i) => results[i] !== 'ok' && !notRun(results[i]))
    .map(
      command =>
        `${checkName(command)} fails on ${job.baseRef ?? 'the default branch'}`
    );

  return {
    problem: [...unable(checks, results), ...failed].join('. '),
    tried: true,
  };
};

/**
 * Adds accepted checks to those in force, so inherited ones stay.
 *
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - The project
 * @param {Accepted} accepted - The owner's yes and the run that proved it
 * @returns {Promise<void>}
 */
const addChecks = async (ctx, project, { approval, action, job }) => {
  const { projects, audit } = ctx.services;
  const { checks } = await policyFor(ctx, project);
  const known = new Set(checks.map(keyOf));
  const added = action.commands.filter(command => !known.has(keyOf(command)));
  /** @type {Record<string, any>} */
  const overrides = structuredClone(project.providerOverrides);
  overrides.mergeQueue = {
    ...overrides.mergeQueue,
    checks: withChecks(project, checks, added),
  };
  const setupCommand = project.setupCommand ? undefined : action.setup;
  await projects.update(
    project.id,
    { providerOverrides: overrides, setupCommand },
    { revision: project.revision }
  );
  await audit.record({
    actor: String(approval.decidedBy),
    actorPersonId: approval.deciderPersonId,
    via: String(approval.decidedVia),
    action: 'project.update',
    target: project.id,
    data: {
      decision: approval.ref,
      job,
      checks: action.commands,
      setupCommand,
    },
  });
};

/**
 * Tells owners why accepted checks were not added.
 *
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - The project
 * @param {string} job - Their run, which holds the log
 * @param {string} problem - What went wrong
 * @returns {Promise<void>}
 */
const tellOwners = async ({ services }, project, job, problem) => {
  const text = `${problem}. Nothing was added. You can still add checks by hand in the project's merge queue settings.`;
  // Chat and the bell only show the title.
  const [reason = ''] = problem.replaceAll('`', '').split('\n');
  await services.eventsLog.append('alert', {
    subject: { kind: 'job', id: job },
    data: {
      level: 'warn',
      kind: 'merge.checks',
      jobId: job,
      cta: 'Open job',
      alertTitle: `Checks not added to ${project.name}: ${reason}`,
      text,
      details: { message: text },
    },
  });
};

/**
 * Ends an accepted proposal after its run. Each outcome is saved with what it
 * did, so a restart repeats nothing.
 *
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - The project
 * @param {Asked} stored - What was saved
 * @param {Accepted} accepted - The owner's yes and the finished run
 * @returns {Promise<void>}
 */
const conclude = async (ctx, project, stored, accepted) => {
  const { kv, jobs } = ctx.services;
  const { action, job: id } = accepted;
  const { answered } = stored;
  const job = await jobs.get(id).catch(error => {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
    return null;
  });
  if (job && goesOn(job)) {
    return;
  }

  const outcome = outcomeOf(job, project, action.commands);
  const { tried } = outcome;
  let { problem } = outcome;
  if (!problem) {
    try {
      await kv.transaction(async () => {
        await save(ctx, project.id, stored, {
          answered: [...answered, ...action.commands.map(keyOf)],
        });
        await addChecks(ctx, project, accepted);
      }, SERIALIZABLE);
      return;
    } catch (error) {
      // Another edit came first, and the next pass sees it. More checks than
      // the project can take would fail again.
      if (!hasErrorCode(error, 'E_INVALID')) {
        throw error;
      }
      problem = /** @type {Error} */ (error).message;
    }
  }

  // Nobody has to look at the run or resume it, and it keeps its error.
  await dismiss(ctx, id, problem);
  const prepared = project.setupCommand ?? action.setup ?? null;
  const failed = tried
    ? action.commands.map(command => keyOf([command, prepared]))
    : [];
  await kv.transaction(async () => {
    await save(ctx, project.id, stored, {
      answered: [...answered, ...failed],
    });
    await tellOwners(ctx, project, id, problem);
  });
};

/**
 * Takes the question of one project a step further: an accepted proposal runs
 * once, and then its checks are added or an owner hears why not.
 *
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - The project
 * @returns {Promise<void>}
 */
const advance = async (ctx, project) => {
  const { kv } = ctx.services;
  /** @type {Asked} */
  const stored = await kv.get(PROPOSALS, project.id);
  if (!stored.ref) {
    return;
  }
  const { asked, approval, action } = await standing(ctx, stored);
  if (!approval) {
    return save(ctx, project.id, stored, asked);
  }
  if (!action) {
    return;
  }
  if (stored.job) {
    return conclude(ctx, project, stored, {
      approval,
      action,
      job: stored.job,
    });
  }

  const { bases } = await policyFor(ctx, project);
  return kv.transaction(async () => {
    const target = {
      ref: bases[0],
      checks: action.commands,
      setup: action.setup,
      maxAttempts: MAX_ATTEMPTS,
    };
    const job = await enqueueCheck(ctx, project, {}, target);
    await save(ctx, project.id, stored, { ...stored, job });
  });
};

/**
 * Follows up on the answers to proposed checks.
 *
 * @param {ModuleContext} ctx - Leader
 * @param {Project[]} projects - Every project
 * @returns {Promise<void>}
 */
export const advanceProposals = async (ctx, projects) => {
  const asked = await ctx.services.kv.keys(PROPOSALS);
  for (const project of projects.filter(({ id }) => asked.includes(id))) {
    try {
      await advance(ctx, project);
    } catch (err) {
      ctx.log.warn(
        { err, project: project.id },
        'Could not follow up proposed checks'
      );
    }
  }
};
