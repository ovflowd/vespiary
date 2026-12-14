import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "../core/fs.js";

/** @import { Settings } from '../config/settings.js' */
/** @import { Project } from '../services/projects.js' */

const PROMPT_DIR = fileURLToPath(new URL("./prompt/", import.meta.url));

/**
 * Replaces `{{name}}` placeholders; an unknown name is a bug in a template, so it throws.
 * @param {string} template
 * @param {Record<string, string | number>} vars
 */
export function renderTemplate(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`unknown template variable {{${name}}}`);
    return String(vars[name]);
  });
}

/** @param {number[]} minutes */
function heartbeatSchedule(minutes) {
  if (minutes.length === 0) return "disabled";
  if (minutes.length === 1) return `every ${minutes[0]}`;
  return `after ${minutes.slice(0, -1).join(", ")}, then every ${minutes.at(-1)}`;
}

/**
 * @param {Pick<Settings, 'instance' | 'orchestrator' | 'swarm' | 'messaging'>} settings
 */
export function templateVars(settings) {
  const rounds = settings.swarm.review.maxRounds;
  return {
    instance: settings.instance.name,
    swarmProvider: settings.swarm.provider,
    maxJobs: settings.swarm.maxConcurrentJobs,
    heartbeats: heartbeatSchedule(settings.orchestrator.guard.heartbeatAfterMin),
    reviewNote: settings.swarm.review.enabled ? "" : " (automatic reviews are off in the settings; use it when asked)",
    reviewRounds: rounds,
    lastRound: String(rounds - 1).padStart(2, "0"),
    approvalTimeoutMin: Math.max(1, Math.round(settings.messaging.approvals.timeoutSec / 60)),
  };
}

/**
 * @param {Project[]} projects
 */
function projectSection(projects) {
  if (projects.length === 0) {
    return "## Projects\nNo project is registered yet. A human adds one with `vespiary projects add` or the dashboard.\n";
  }
  const lines = projects.map((project) => {
    const source = project.sourceKind === "git" ? project.source : `local folder ${project.source}`;
    const details = [
      project.defaultBranch ? `default branch \`${project.defaultBranch}\`` : null,
      project.pushBranches ? "branches are pushed" : null,
    ].filter(Boolean);
    return `- \`${project.name}\`: ${source}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
  });
  return `## Projects\n${lines.join("\n")}\n`;
}

/**
 * The orchestrator's instructions file: the built-in sections (`prompt/*.md`, in file name order), the projects, then
 * the owner's `orchestrator.promptAppend`.
 * @param {object} options
 * @param {Pick<Settings, 'instance' | 'orchestrator' | 'swarm' | 'messaging'>} options.settings
 * @param {Project[]} options.projects
 * @param {string} [options.promptDir]
 */
export async function buildInstructions({ settings, projects, promptDir = PROMPT_DIR }) {
  const entries = await readdir(promptDir);
  const names = entries.filter((name) => name.endsWith(".md")).toSorted();
  const vars = templateVars(settings);
  /** @type {string[]} */
  const sections = [];
  for (const name of names) {
    const template = await readFile(join(promptDir, name), "utf8");
    sections.push(renderTemplate(template, vars).trimEnd());
  }
  sections.push(projectSection(projects).trimEnd());
  const append = settings.orchestrator.promptAppend.trim();
  if (append) sections.push(`## Owner instructions\n${append}`);
  return `${sections.join("\n\n")}\n`;
}

/**
 * Writes the instructions into the orchestrator's working directory under the provider's file name.
 * @param {{ dir: string, fileName: string, text: string }} options
 */
export async function writeInstructions({ dir, fileName, text }) {
  if (!/^[A-Za-z0-9._-]+\.md$/.test(fileName)) throw new Error(`unsafe instructions file name ${fileName}`);
  const path = join(dir, fileName);
  await writeFileAtomic(path, text, { mode: 0o600 });
  return path;
}
