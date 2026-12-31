import { Disclosure } from '../../components/disclosure.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { oneLine, spelledOut } from '../../lib/restore-text.mjs';

/** @import { Markup } from '../../types.d.ts' */
/**
 * @typedef {{ withoutCredential: string[], credentialsKept: string[],
 * credentialsNotBack: number, projects: string[], switchedOff: string[], mcpAndSkills: number,
 * archivedMemories: number, settings: string[], removedPeople: string[],
 * removedPasskeys: string[], held: Record<string, number>,
 * ended: Record<string, number> | null }} RestoreReport
 */

/** The counts of the report, by what became of them. */
const COUNTS = /** @type {[string, [string, string, string?][]][]} */ ([
  [
    'Waiting for you',
    [
      ['jobs', 'job'],
      ['queues', 'merge queue'],
      ['reviews', 'review loop'],
      ['requests', 'request'],
    ],
  ],
  [
    'Stopped',
    [
      ['pools', 'runner pool'],
      ['rollouts', 'cluster update'],
    ],
  ],
  [
    'Ended',
    [
      ['approvals', 'approval'],
      ['standing', 'standing approval'],
      ['sessions', 'session'],
      ['tokens', 'token'],
    ],
  ],
]);

/**
 * @param {RestoreReport} report - What the restore did
 * @returns {string[]} A sentence for each group that counted something
 */
const counted = ({ held, ended }) => {
  const all = /** @type {Record<string, number>} */ ({ ...held, ...ended });

  return COUNTS.flatMap(([title, kinds]) => {
    const found = kinds
      .filter(([key]) => Number(all[key]) > 0)
      .map(([key, one, many]) => plural(Number(all[key]), one, many));

    return found.length > 0 ? [`${title}: ${found.join(', ')}.`] : [];
  });
};

/**
 * @param {RestoreReport} report - What the restore did
 * @returns {string[]} What else there is to know, one sentence each
 */
const sentences = report => {
  const { credentialsNotBack, mcpAndSkills, archivedMemories } = report;

  return [
    ...counted(report),
    credentialsNotBack > 0 &&
      `${plural(credentialsNotBack, 'saved password or token', 'saved passwords or tokens')} did not come back.`,
    mcpAndSkills > 0 &&
      `${plural(mcpAndSkills, 'MCP server or skill', 'MCP servers and skills')} came back switched off.`,
    archivedMemories > 0 &&
      `${plural(archivedMemories, 'note')} came back archived.`,
    report.settings.length > 0 &&
      `Settings kept as they were here, not as in the backup: ${report.settings.join(', ')}.`,
  ].filter(line => typeof line === 'string');
};

/**
 * A kept credential goes where its line says, so a lookalike is spelled out.
 * The ellipsis of a line that says it was cut is not one.
 *
 * @param {string} line - A kept credential, as the report names it
 * @returns {string} It, with its characters outside ASCII written out
 */
const keptLine = line => line.split('…').map(spelledOut).join('…');

/**
 * @param {RestoreReport} report - What the restore did
 * @returns {[string, string[]][]} The names it lists, under what happened
 */
const lists = report =>
  /** @type {[string, string[]][]} */ ([
    [
      'Back without a password or token. Enter it again only if you know the address:',
      report.withoutCredential,
    ],
    [
      'Kept from the backup, off until you turn it on:',
      report.credentialsKept.map(keptLine),
    ],
    ['Projects only the backup had, merge queues paused:', report.projects],
    ['Switched off:', report.switchedOff],
    [
      'People removed since or only in the backup, who get no role or passkey:',
      report.removedPeople,
    ],
    ['Passkeys removed since, which stay removed:', report.removedPasskeys],
  ]).filter(([, names]) => names.length > 0);

/**
 * What an owner has to look at after a restore. This is the only place that
 * says it.
 *
 * @param {{ report: RestoreReport }} props - The server's report
 * @returns {Markup | null} It, closed until opened, or nothing to say
 */
export const RestoreReportDetails = ({ report }) => {
  const named = lists(report);
  const said = sentences(report);

  if (named.length === 0 && said.length === 0) {
    return null;
  }

  return html`<${Disclosure} label="What to check">
    <div
      class="restore-report small"
      role="region"
      aria-label="What to check after the restore"
      tabindex="0"
    >
      ${named.map(
        ([title, names]) =>
          html`<p>${title}</p>
            <ul>
              ${names.map(name => html`<li>${oneLine(name)}</li>`)}
            </ul>`
      )}
      ${said.map(line => html`<p>${line}</p>`)}
    </div>
  <//>`;
};
