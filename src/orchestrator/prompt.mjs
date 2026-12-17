import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/fs.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

/** @typedef {Pick<Settings, 'instance' | 'orchestrator' | 'swarm' | 'messaging'>} PromptSettings */

const PROMPT_DIR = join(import.meta.dirname, 'prompt');

/**
 * File names the instructions may be written under: a plain Markdown file in
 * the working directory.
 */
const INSTRUCTIONS_FILE = /^[A-Za-z0-9._-]+\.md$/;

/**
 * Replaces `{{name}}` placeholders; an unknown name is a bug in a template, so
 * it throws.
 *
 * @param {string} template - The template text
 * @param {Record<string, string | number>} vars - The values by name
 * @returns {string} The rendered text
 */
export const renderTemplate = (template, vars) =>
  template.replaceAll(/\{\{(\w+)\}\}/g, (_match, name) => {
    if (!Object.hasOwn(vars, name)) {
      throw new Error(`unknown template variable {{${name}}}`);
    }

    return String(vars[name]);
  });

/**
 * The heartbeat schedule in words.
 *
 * @param {number[]} minutes - Minutes before each heartbeat in a row
 * @returns {string} The schedule
 */
const heartbeatSchedule = minutes => {
  if (minutes.length === 0) {
    return 'disabled';
  }

  if (minutes.length === 1) {
    return `every ${minutes[0]}`;
  }

  return `after ${minutes.slice(0, -1).join(', ')}, then every ${minutes.at(-1)}`;
};

/**
 * The values the prompt templates use.
 *
 * @param {PromptSettings} settings - The settings the prompt depends on
 * @returns {Record<string, string | number>} The values by name
 */
export const templateVars = settings => {
  const rounds = settings.swarm.review.maxRounds;

  return {
    instance: settings.instance.name,
    swarmProvider: settings.swarm.provider,
    maxJobs: settings.swarm.maxConcurrentJobs,
    heartbeats: heartbeatSchedule(
      settings.orchestrator.guard.heartbeatAfterMin
    ),
    reviewNote: settings.swarm.review.enabled
      ? ''
      : ' (automatic reviews are off in the settings; use it when asked)',
    reviewRounds: rounds,
    lastRound: String(rounds - 1).padStart(2, '0'),
    approvalTimeoutMin: Math.max(
      1,
      Math.round(settings.messaging.approvals.timeoutSec / 60)
    ),
  };
};

/**
 * One project's line: its name, where it comes from, and how its branches work.
 *
 * @param {Project} project - The project
 * @returns {string} The line
 */
const projectLine = project => {
  const sources = {
    git: project.source,
    path: `local folder ${project.source}`,
  };
  const source =
    sources[/** @type {'git' | 'path'} */ (project.sourceKind)] ??
    `${project.sourceKind} folder ${project.source}, a snapshot; changes are written back only after a human approves them`;
  const details = [
    project.defaultBranch
      ? `default branch \`${project.defaultBranch}\``
      : null,
    project.pushBranches ? 'branches are pushed' : null,
  ].filter(Boolean);
  const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';

  return `- \`${project.name}\`: ${source}${suffix}`;
};

/**
 * The projects section of the instructions.
 *
 * @param {Project[]} projects - The registered projects
 * @returns {string} The section
 */
const projectSection = projects => {
  if (projects.length === 0) {
    return '## Projects\nNo project is registered yet. A human adds one with `vespiary projects add` or the dashboard.\n';
  }

  return `## Projects\n${projects.map(projectLine).join('\n')}\n`;
};

/**
 * The section that tells one of several orchestrators how they share the
 * work; empty when it is the only one.
 *
 * @param {{ id: string, peers: string[] } | undefined} self - This
 * orchestrator and every enabled one
 * @returns {string | null} The section
 */
const teamSection = self => {
  if (!self || self.peers.length < 2) {
    return null;
  }

  const others = self.peers.filter(peer => peer !== self.id);

  return [
    '## Other orchestrators',
    `You are orchestrator \`${self.id}\`. ${others.map(peer => `\`${peer}\``).join(', ')} ${others.length === 1 ? 'runs' : 'run'} beside you on their own accounts, ` +
      'sharing the queue, the requests and the board.',
    '- Vespiary hands each request and each finished job to one of you. `list_requests` shows yours, and the nudges ' +
      'name only yours; leave the others alone, even when you see them in `get_live_status`.',
    '- Before you plan a piece of work (a project, a feature, a bug), claim it with `claim_work` and release it with ' +
      '`release_work` when it is done. A claim another orchestrator holds is theirs: pick something else.',
    '- `set_status` publishes your section of the shared board; the others publish theirs.',
    '- When one of you pauses on a usage limit or stops, its requests and jobs move to the others by themselves.',
  ].join('\n');
};

/**
 * The orchestrator's instructions file: the built-in sections (`prompt/*.md`,
 * in file name order), the projects, then the owner's
 * `orchestrator.promptAppend`.
 *
 * @param {object} options - What the instructions are built from
 * @param {PromptSettings} options.settings - The settings the prompt depends on
 * @param {Project[]} options.projects - The registered projects
 * @param {string} [options.promptDir] - Where the built-in sections are
 * @param {{ id: string, peers: string[] }} [options.self] - This orchestrator
 * and every enabled one, when there are several
 * @returns {Promise<string>} The instructions
 */
export const buildInstructions = async ({
  settings,
  projects,
  promptDir = PROMPT_DIR,
  self,
}) => {
  const entries = await readdir(promptDir);
  const names = entries.filter(name => name.endsWith('.md')).toSorted();
  const vars = templateVars(settings);
  /** @type {string[]} */
  const sections = [];
  for (const name of names) {
    const template = await readFile(join(promptDir, name), 'utf8');
    sections.push(renderTemplate(template, vars).trimEnd());
  }

  sections.push(projectSection(projects).trimEnd());
  const team = teamSection(self);
  if (team) {
    sections.push(team);
  }

  const append = settings.orchestrator.promptAppend.trim();
  if (append) {
    sections.push(`## Owner instructions\n${append}`);
  }

  return `${sections.join('\n\n')}\n`;
};

/**
 * Writes the instructions into the orchestrator's working directory under the
 * provider's file name.
 *
 * @param {{ dir: string, fileName: string, text: string }} options - The
 * directory, the file name and the text
 * @returns {Promise<string>} The file's path
 */
export const writeInstructions = async ({ dir, fileName, text }) => {
  if (!INSTRUCTIONS_FILE.test(fileName)) {
    throw new Error(`unsafe instructions file name ${fileName}`);
  }

  const path = join(dir, fileName);
  await writeFileAtomic(path, text, { mode: 0o600 });

  return path;
};
