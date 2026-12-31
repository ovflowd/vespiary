/**
 * What a yes to an approval risks, from fixed rules over its kind and over
 * the reasons of the gate. There is no "safe": an approval without a rule
 * shows nothing. The server reads this for chat notices too.
 */

import { visibleText } from './visible-text.mjs';

/** @typedef {'security' | 'bugs'} RiskCategory */
/**
 * @typedef {{ category: RiskCategory, why: string, file?: string }} ApprovalRisk
 * A file is text of the work's author, so it is shown as code
 */

/** What a badge calls each category. */
export const RISK_LABELS = Object.freeze({
  security: 'Security risk',
  bugs: 'Can break things',
});

/**
 * @param {string} why - The sentence shown beside the badge
 * @returns {ApprovalRisk} A security risk
 */
const security = why => ({ category: 'security', why });

/**
 * @param {string} why - The sentence shown beside the badge
 * @returns {ApprovalRisk} A risk of breakage or lost work
 */
const bugs = why => ({ category: 'bugs', why });

/** For a gate question whose reason the server did not find in its command. */
const UNCONFIRMED = security(
  'Vespiary’s own rules do not give the reason it states for what it would run.'
);

/** For a reason without a rule, such as one an owner configured. */
const UNKNOWN = security('A rule that asks a person first matched it.');

const PROTECTED_WRITE = security(
  'It changes a file that holds a password or key, or one Vespiary protects.'
);
const SETTINGS = security(
  'It changes a system setting or a security setting on the machine.'
);
const GITHUB_ACCESS = security('It changes who may do what on GitHub.');

/**
 * Keyed by the reason as the gate words it.
 *
 * @type {ReadonlyMap<string, ApprovalRisk>}
 */
export const GATE_RISKS = new Map([
  [
    'dumping the environment (it holds tokens)',
    security('It can show the sign-in tokens of the machine.'),
  ],
  [
    'access to a credential, key or protected Vespiary file',
    security(
      'It reaches a password, a key or a file that Vespiary keeps to itself.'
    ),
  ],
  [
    'reading a credential or key file',
    security('It reads a file that holds a password or key.'),
  ],
  ['writing a credential, key or protected Vespiary file', PROTECTED_WRITE],
  ['changing a security or system configuration file', SETTINGS],
  ['editing a security or system configuration file', SETTINGS],
  [
    'gh api DELETE',
    security('It deletes something on GitHub, which may be a protection.'),
  ],
  [
    'gh api change to an organization, repository setting, key, secret or permission',
    GITHUB_ACCESS,
  ],
  [
    'gh api DELETE or change to org/repo settings, keys, secrets',
    GITHUB_ACCESS,
  ],
  [
    'raw GitHub API call with credentials',
    security('It calls GitHub directly with a sign-in.'),
  ],
  [
    'talking to the Vespiary admin socket',
    security('It talks to Vespiary with full rights.'),
  ],
  [
    'Vespiary administration',
    security('It changes who or what Vespiary trusts.'),
  ],
  [
    'gh repo administration',
    security('It creates, deletes or reconfigures a repository.'),
  ],
  [
    'gh org/ruleset administration',
    security('It changes an organization or the rules of a repository.'),
  ],
  ['gh key administration', security('It adds or removes a sign-in key.')],
  [
    'gh secret/variable change',
    security('It changes a secret or a value that automated runs use.'),
  ],
  [
    'gh destructive/merge action',
    security('It merges, deletes or switches off something on GitHub.'),
  ],
  [
    'git push that forces, deletes or rewrites',
    bugs('It pushes in a way that can overwrite or delete work on the server.'),
  ],
  [
    'git history rewrite',
    bugs('It rewrites Git history, which can lose work.'),
  ],
  [
    'global git configuration',
    security('It changes Git settings for everything on the machine.'),
  ],
  [
    'system administration',
    security('It changes users, permissions or the firewall of the machine.'),
  ],
  [
    'stopping an infrastructure service',
    security('It stops a service that the machine or Vespiary relies on.'),
  ],
  [
    'recursive delete of a home or root directory',
    bugs('It deletes a home or system folder with everything in it.'),
  ],
  [
    'docker bulk delete',
    bugs('It deletes many Docker containers or volumes at once.'),
  ],
  [
    'destructive disk command',
    bugs('It can wipe a file or a disk beyond recovery.'),
  ],
]);

/**
 * @param {unknown} why - Every reason of a gate question, joined with `; `
 * @returns {ApprovalRisk} A security risk where any reason is one or unknown
 */
const gateRisk = why => {
  const risks = String(why)
    .split('; ')
    .map(reason => GATE_RISKS.get(reason) ?? UNKNOWN);

  return (
    risks.find(risk => risk.category === 'security') ?? risks[0] ?? UNKNOWN
  );
};

/**
 * @param {Record<string, any>} detail - A write back's approval detail
 * @param {any} write - The write back, when it was found
 * @returns {ApprovalRisk | null} A risk when it deletes files
 */
const writeRisk = (detail, write) => {
  const deletes =
    detail.deletes > 0 ||
    write?.changes?.some(
      (/** @type {{ action: string }} */ change) => change.action === 'delete'
    );

  return deletes ? bugs('It deletes files in the project’s storage.') : null;
};

/**
 * Vespiary's own kinds that carry a risk. A kind of a requester's own has
 * none, since nothing is known about what a yes does.
 *
 * @type {ReadonlyMap<string,
 * (detail: Record<string, any>, write: any) => ApprovalRisk | null>}
 */
const KIND_RISKS = new Map([
  [
    'mcp-server',
    detail =>
      security(
        detail.tool
          ? 'It lets a job use a tool from outside Vespiary.'
          : 'It lets jobs start an outside tool server and use its tools.'
      ),
  ],
  [
    'unsigned-skill',
    () =>
      security(
        'It lets agents follow instructions that no trusted publisher signed.'
      ),
  ],
  [
    'mcp.confirm',
    () => security('It lets a connected program run this action.'),
  ],
  [
    'issue.write',
    () =>
      security('It lets a connected program change issues on your Git host.'),
  ],
  [
    'node.files.fetch',
    () => security('It copies a file from another machine to the main one.'),
  ],
  ['node.files.put', () => security('It writes a file onto another machine.')],
  ['queue.clear', () => bugs('It cancels many jobs at once.')],
  [
    'updates.system',
    () => bugs('It upgrades system software, which can stop things working.'),
  ],
  ['source.write', writeRisk],
  [
    'approval',
    detail =>
      (detail.choices ?? ['another', 'land']).includes('land')
        ? bugs(
            'Accepting the findings lands work that review found fault with.'
          )
        : null,
  ],
]);

/**
 * @param {{ kind: string, detail?: Record<string, any> }} approval - The
 * approval
 * @param {{ write?: any }} [context] - The write back, when it was found
 * @returns {ApprovalRisk | null} What a yes risks, or null when no rule says
 */
export const approvalRisk = (approval, context = {}) => {
  const detail = approval.detail ?? {};

  if (approval.kind === 'gate' || approval.kind === 'gate.owner') {
    return detail.unconfirmedReason ? UNCONFIRMED : gateRisk(detail.why);
  }

  return KIND_RISKS.get(approval.kind)?.(detail, context.write) ?? null;
};

/**
 * @param {{ kind: string, state: string, detail?: Record<string, any> }}
 * approval - The approval
 * @param {{ write?: any }} [context] - The write back, when it was found
 * @returns {ApprovalRisk | null} What a yes still risks; a decided one has
 * none left
 */
export const pendingRisk = (approval, context) =>
  approval.state === 'pending' ? approvalRisk(approval, context) : null;

/**
 * @param {{ state: string, changesProtected?: { path: string | null } }}
 * approval - A decision about a landing, as the API returns it
 * @returns {ApprovalRisk | null} What landing it risks by the files it changes
 */
export const landingRisk = ({ state, changesProtected }) => {
  if (state !== 'pending' || !changesProtected) {
    return null;
  }
  const { path } = changesProtected;

  return path === null
    ? security(
        'Vespiary could not check whether it changes how work is checked.'
      )
    : {
        ...security('It changes a file that decides how work is checked'),
        file: visibleText(path).replaceAll(/[\n\t]/g, '\ufffd'),
      };
};
