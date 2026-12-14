import { isVespiaryError } from "../core/errors.js";
import { ACTIVE_STATES } from "../services/job-model.js";
import { PERSON_ROLES, TRUSTED_ROLES } from "../services/people.js";
import { statusLines } from "./brief.js";
import { shortId, truncate } from "./format.js";

/** @import { Services } from '../services/index.js' */
/** @import { Person } from '../services/people.js' */
/** @import { Job } from '../services/job-model.js' */

const OWNER_ONLY = /** @type {const} */ (["owner"]);
const MOVES = /** @type {const} */ (["up", "down", "top", "bottom"]);
const LIST_LIMIT = 10;

/**
 * @typedef {object} CommandContext
 * @property {Services} services
 * @property {Person} person
 * @property {string} platform
 * @property {string} channelId
 * @property {number} now
 */

/**
 * @typedef {object} CommandSpec
 * @property {string} usage
 * @property {string} help
 * @property {readonly string[]} roles
 * @property {(ctx: CommandContext, args: string[]) => Promise<string>} run
 */

/** @param {Job} job */
const jobLine = (job) => `- \`${shortId(job.id)}\` ${truncate(job.title, 70)} _(${job.state}, p${job.priority})_`;

/**
 * Accepts a full job id, or a unique prefix or suffix of one (chat shows the last 6 characters).
 * @param {Services} services
 * @param {string | undefined} arg
 * @returns {Promise<Job>}
 */
async function resolveJob(services, arg) {
  if (!arg) throw new CommandError("Which job? Give its id.");
  const wanted = arg.replace(/^`|`$/g, "").toLowerCase();
  try {
    return await services.jobs.get(wanted);
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== "E_NOT_FOUND") throw error;
  }
  if (wanted.length < 4) throw new CommandError(`No job \`${wanted}\` (use at least 4 characters of its id).`);
  const recent = await services.jobs.list({ limit: 1000 });
  const matches = recent.filter(
    (job) => job.id.endsWith(wanted) || job.id.startsWith(wanted) || job.id.slice(2).startsWith(wanted),
  );
  if (matches.length === 1) return /** @type {Job} */ (matches[0]);
  if (matches.length === 0) throw new CommandError(`No job \`${wanted}\`.`);
  throw new CommandError(`\`${wanted}\` matches ${matches.length} jobs; give more of the id.`);
}

/** A refusal or usage problem shown to the person as is. */
class CommandError extends Error {}

/**
 * @param {CommandContext} ctx
 * @param {string} action
 * @param {string | null} target
 * @param {Record<string, unknown>} [data]
 */
async function audit(ctx, action, target, data = {}) {
  await ctx.services.audit.record({
    actor: `chat:${ctx.person.name}`,
    via: ctx.platform,
    action,
    target,
    data: { channelId: ctx.channelId, ...data },
  });
}

/** @param {CommandContext} ctx */
const actor = (ctx) => ({ by: `chat:${ctx.person.name}` });

/** @type {Record<string, CommandSpec>} */
const COMMANDS = {
  help: {
    usage: "/help",
    help: "this list",
    roles: PERSON_ROLES,
    async run(ctx) {
      const lines = Object.values(COMMANDS)
        .filter((spec) => spec.roles.some((role) => ctx.person.roles.includes(/** @type {any} */ (role))))
        .map((spec) => `- \`${spec.usage}\` ${spec.help}`);
      return [
        "**Commands**",
        ...lines,
        "",
        "Anything else you write to me (mention me in the group) goes to the orchestrator.",
      ].join("\n");
    },
  },

  status: {
    usage: "/status",
    help: "orchestrator, queue and usage at a glance",
    roles: PERSON_ROLES,
    async run({ services, now }) {
      const status = await statusLines(services, now);
      return status.lines.join("\n");
    },
  },

  queue: {
    usage: "/queue",
    help: "the next queued jobs",
    roles: PERSON_ROLES,
    async run({ services }) {
      const queued = await services.queue.list({ state: "queued" });
      if (queued.length === 0) return "The queue is empty.";
      const more = queued.length > LIST_LIMIT ? [`_... and ${queued.length - LIST_LIMIT} more_`] : [];
      return [
        `**Queue** (${queued.length})`,
        ...queued.slice(0, LIST_LIMIT).map((job) => `${job.position ?? "-"}. ${jobLine(job).slice(2)}`),
        ...more,
      ].join("\n");
    },
  },

  jobs: {
    usage: "/jobs",
    help: "running and recently finished jobs",
    roles: PERSON_ROLES,
    async run({ services }) {
      const running = await services.jobs.list({ state: [...ACTIVE_STATES], limit: LIST_LIMIT });
      const finished = await services.jobs.list({ state: ["succeeded", "failed", "parked", "cancelled"], limit: 5 });
      return [
        `**Running** (${running.length})`,
        ...(running.length ? running.map(jobLine) : ["_none_"]),
        "**Recently finished**",
        ...(finished.length ? finished.map(jobLine) : ["_none_"]),
      ].join("\n");
    },
  },

  job: {
    usage: "/job <id>",
    help: "one job's details",
    roles: PERSON_ROLES,
    async run({ services }, [id]) {
      const job = await resolveJob(services, id);
      return [
        `**${truncate(job.title, 120)}** \`${job.id}\``,
        `State ${job.state}, priority ${job.priority}, attempt ${job.attempts}/${job.maxAttempts}, ${job.provider}`,
        ...(job.branch ? [`Branch \`${job.branch}\``] : []),
        ...(job.error ? [`Error: ${truncate(job.error, 300)}`] : []),
        ...(job.resultSummary ? [`Result: ${truncate(job.resultSummary, 500)}`] : []),
      ].join("\n");
    },
  },

  cancel: {
    usage: "/cancel <id>",
    help: "cancel a job",
    roles: TRUSTED_ROLES,
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);
      await ctx.services.queue.cancel(job.id, { ...actor(ctx), reason: "cancelled from chat" });
      await audit(ctx, "queue.cancel", job.id);
      return `Cancelled \`${shortId(job.id)}\` ${truncate(job.title, 80)}.`;
    },
  },

  prio: {
    usage: "/prio <id> up|down|top|bottom|<n>",
    help: "move a queued job or set its priority",
    roles: TRUSTED_ROLES,
    async run(ctx, [id, to]) {
      const job = await resolveJob(ctx.services, id);
      if (to && /^-?\d{1,4}$/.test(to)) {
        const updated = await ctx.services.queue.setPriority(job.id, Number(to), actor(ctx));
        await audit(ctx, "queue.priority", job.id, { priority: updated.priority });
        return `\`${shortId(job.id)}\` now has priority ${updated.priority}.`;
      }
      const move = MOVES.find((candidate) => candidate === to?.toLowerCase());
      if (!move) throw new CommandError("Usage: `/prio <id> up|down|top|bottom|<n>`");
      await ctx.services.queue.move(job.id, move, actor(ctx));
      await audit(ctx, "queue.move", job.id, { to: move });
      const queued = await ctx.services.queue.list({ state: "queued" });
      const position = queued.find((item) => item.id === job.id)?.position;
      return `Moved \`${shortId(job.id)}\` ${move}${position ? `, now #${position}` : ""}.`;
    },
  },

  park: {
    usage: "/park <id>",
    help: "hold a job until resumed",
    roles: TRUSTED_ROLES,
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);
      await ctx.services.queue.park(job.id, actor(ctx));
      await audit(ctx, "queue.park", job.id);
      return `Parked \`${shortId(job.id)}\`.`;
    },
  },

  resume: {
    usage: "/resume <id>",
    help: "put a parked or cancelled job back in the queue",
    roles: TRUSTED_ROLES,
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);
      await ctx.services.queue.resume(job.id, actor(ctx));
      await audit(ctx, "queue.resume", job.id);
      return `Resumed \`${shortId(job.id)}\`.`;
    },
  },

  clear: {
    usage: "/clear [project] confirm",
    help: "cancel every queued job (asks for confirmation)",
    roles: OWNER_ONLY,
    async run(ctx, args) {
      const confirmed = args.at(-1)?.toLowerCase() === "confirm";
      const project = (confirmed ? args.slice(0, -1) : args)[0];
      const queued = await ctx.services.queue.list({ state: "queued", project });
      if (queued.length === 0) return "Nothing queued to clear.";
      if (!confirmed) {
        const scope = project ? ` of ${project}` : "";
        return `This cancels ${queued.length} queued job(s)${scope}. Send \`/clear ${project ? `${project} ` : ""}confirm\` to go ahead.`;
      }
      const result = await ctx.services.queue.clear({ project }, actor(ctx));
      await audit(ctx, "queue.clear", project ?? null, { cancelled: result.cancelled });
      return `Cleared ${result.cancelled} queued job(s).`;
    },
  },
};

/**
 * Runs a chat command for a known person. Refusals and usage errors come back as text; anything unexpected throws.
 * @param {CommandContext} ctx
 * @param {{ name: string, args: string[] }} command
 * @returns {Promise<string | null>} null when `name` is not a chat command
 */
export async function dispatchChatCommand(ctx, command) {
  const spec = Object.hasOwn(COMMANDS, command.name) ? COMMANDS[command.name] : undefined;
  if (!spec) return null;
  if (!spec.roles.some((role) => ctx.person.roles.includes(/** @type {any} */ (role)))) {
    return `\`/${command.name}\` needs the ${spec.roles.join(" or ")} role.`;
  }
  try {
    return await spec.run(ctx, command.args);
  } catch (error) {
    if (error instanceof CommandError) return error.message;
    if (isVespiaryError(error) && error.code !== "E_INTERNAL" && error.code !== "E_UNAVAILABLE") {
      return `Could not do that: ${error.message}`;
    }
    throw error;
  }
}
