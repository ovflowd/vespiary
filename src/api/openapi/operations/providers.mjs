import { listQuery as accountsQuery } from '#api/routes/accounts.mjs';
import { idParams } from '#api/validation.mjs';
import { signInQrQuery } from '#core/qr.mjs';
import { acceptance } from '#integrations/terms.mjs';
import { acpBody } from '#providers/acp/routes.mjs';
import { acpConformBody, conformBody } from '#providers/conformance/routes.mjs';
import {
  detectQuery,
  providerListQuery,
  providerModelsQuery,
} from '#providers/list-query.mjs';
import {
  catalogueQuery,
  modelActionBody,
  modelsQuery,
} from '#providers/local/model-routes.mjs';
import {
  loginCancelQuery,
  loginCodeBody,
  loginStartBody,
} from '#providers/login-schemas.mjs';
import { loginToolParams } from '#providers/login-tools.mjs';
import {
  createSchema as accountCreate,
  updateSchema as accountUpdate,
} from '#services/account-schemas.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const DETECTED = `\`detected.authenticated\` is true when the CLI's default home or any enabled account works on the node that answers. \`login\` says which (\`via\`, \`account\`) and whether that node needs a login at all (\`needed\`: the provider is enabled, and the node runs that provider's jobs, a Mac only local models', or, unless it is a satellite, runs the provider as orchestrator), and \`node\` names the node, since logins are per node, with its \`platform\` and how many jobs it runs at once (\`capacity\`, before runner slots take theirs) and \`jobCapacity\`: the limit it applies now and where it comes from (\`source\`: \`node\` for its own \`cluster.capacity\`, \`settings\` for \`swarm.maxConcurrentJobs\`, \`dashboard\` for what the dashboard set for the node, \`capabilities\` without \`agents\`).

\`refresh=1\` probes each login account's home again; from a non-admin it reuses a result less than 30 seconds old.`;

const OWN_SIGN_IN =
  'Only the token or web session that started the sign-in may use it. The answer is never cached.';

/** @type {Operation[]} */
export const PROVIDER_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/login-tools`,
    id: 'listLoginTools',
    tag: 'Providers',
    summary: 'Check sign-in CLIs on this node',
    description:
      'Checks the configured agent commands, gh and glab on the answering node and gives their install commands.',
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/login-tools/:id`,
    id: 'installLoginTool',
    tag: 'Providers',
    summary: 'Install a missing sign-in CLI',
    description:
      'Runs the Vespiary installer on this node and checks that the configured command is executable.',
    roles: ADMIN,
    params: loginToolParams,
    body: 'none',
  },

  {
    method: 'GET',
    path: `${V1}/providers`,
    id: 'listProviders',
    tag: 'Providers',
    summary: 'List the providers',
    description: `Each one installed or not, its version, its login and capabilities, on the node that answers. Supply a project name or ID and optional nodeAffinity to check job roles against inherited models.\n\n${DETECTED}`,
    roles: READ,
    query: providerListQuery,
  },
  {
    method: 'GET',
    path: `${V1}/providers/:id`,
    id: 'getProvider',
    tag: 'Providers',
    summary: 'Read a provider',
    description: DETECTED,
    roles: READ,
    params: idParams,
    query: detectQuery,
  },
  {
    method: 'GET',
    path: `${V1}/providers/:id/models`,
    id: 'listProviderModels',
    tag: 'Providers',
    summary: 'List known and preferred provider models',
    description:
      'Built-in, configured and discovered models with effort levels, known context sizes and account restrictions, or installed Ollama and MLX models on this node. Admins can refresh discovery with `refresh=1`.',
    roles: READ,
    params: idParams,
    query: providerModelsQuery,
  },
  {
    method: 'POST',
    path: `${V1}/providers/:id/conform`,
    id: 'conformProvider',
    tag: 'Providers',
    summary: 'Run one conformance check',
    description:
      "Runs the provider for real on this node, as the daemon's user, with fixed prompts in a temporary folder, and spends the account's tokens. `accountId` uses only that account. The answer comes within 5 minutes and has `ok` (null when the provider does not support the check), `detail`, the time in `ms` and the CLI's `version`. A failed check is a 200, and does not count against the account. A 409 when a job could not run either, or while another check of the provider runs. Dropping the request stops the check. Audited as `provider.conform`.",
    roles: ADMIN,
    params: idParams,
    body: conformBody,
  },
  {
    method: 'GET',
    path: `${V1}/providers/:id/acp`,
    id: 'getProviderAcp',
    tag: 'Providers',
    summary: 'Read the ACP adapter switch',
    description:
      'Only `claude` has an adapter. `enabled` is the switch of the whole cluster, off until an owner turns it on. `version` is the adapter this release pins, and `installed` says whether the node that answers has it.',
    roles: READ,
    params: idParams,
  },
  {
    method: 'PUT',
    path: `${V1}/providers/:id/acp`,
    id: 'setProviderAcp',
    tag: 'Providers',
    summary: 'Switch the ACP adapter on or off',
    description:
      'Turns running author jobs through the adapter on or off, on every node that has it installed (`vespiary install acp claude`). Turning it on needs a fresh passkey confirmation, as the adapter is outside code that sees the login. Reviews, the orchestrator and the merge queue keep the CLI. Audited as `provider.acp`.',
    roles: ADMIN,
    params: idParams,
    body: acpBody,
  },
  {
    method: 'POST',
    path: `${V1}/providers/:id/acp/conform`,
    id: 'conformProviderAcp',
    tag: 'Providers',
    summary: 'Run one conformance check through the ACP adapter',
    description:
      'As `POST /providers/:id/conform`, with the run going through the ACP adapter as a job would, and two checks more: `planted` and `plan-mode`. Only `claude` has an adapter. A run that falls back to the CLI fails the check. It works while the switch is off, so the adapter can be checked before jobs use it. Needs a fresh passkey confirmation, as the adapter sees the login. A 409 also when a job of this node would not use the adapter.',
    roles: ADMIN,
    params: idParams,
    body: acpConformBody,
  },
  {
    method: 'GET',
    path: `${V1}/models/catalogue`,
    id: 'searchModelCatalogue',
    tag: 'Providers',
    summary: 'Search the local model catalogue',
    description:
      "Popular Ollama and MLX models Vespiary ships a list of, with each size's download, the memory it needs (`requiredBytes`, an estimate at the default context) and how it fits each node that runs agents (`fits`: `gpu`, `partial`, `cpu`, `none` or `unknown`), from the memory and GPUs the nodes report. MLX sizes fit only Apple-silicon nodes. `q` matches names, families, descriptions and tags; `tag` is one of `tools`, `thinking`, `vision` or `embedding`.",
    roles: READ,
    query: catalogueQuery,
  },
  {
    method: 'GET',
    path: `${V1}/models`,
    id: 'listNodeModels',
    tag: 'Providers',
    summary: "List the nodes' local models",
    description:
      'Each node that runs agents, or the `node` asked for (an id or a name): the models its Ollama and MLX have, with their size, when they were pulled, whether they are in memory now (`loaded`) and when a job last used them (`lastUsedAt`), its memory and GPUs, platform and architecture (`platformArch`), estimated free bytes on the data disk or root mount (`freeDiskBytes`, null if unknown, model storage may differ), and its pulls, running and recent. A satellite answers over its tunnel; a node that cannot be asked has an `error` instead.',
    roles: READ,
    projects: 'whole',
    query: modelsQuery,
  },
  {
    method: 'POST',
    path: `${V1}/models/pull`,
    id: 'pullModel',
    tag: 'Providers',
    summary: 'Pull a local model onto a node',
    description:
      'Starts the pull in the background on this node, or on `node` (a satellite, over its tunnel) and answers 202 with it and the node; `GET /models` shows its progress. Pulling a model that is already being pulled answers with that pull. MLX models download into the Hugging Face cache through `mlx_lm.generate`. Audited as `models.pull`.',
    roles: ADMIN,
    ownerOnly: true,
    body: modelActionBody.safeExtend(acceptance.shape),
  },
  {
    method: 'POST',
    path: `${V1}/models/remove`,
    id: 'removeModel',
    tag: 'Providers',
    summary: 'Remove a local model from a node',
    description:
      'Deletes an Ollama model; `removed` is false when it was not there. mlx-lm cannot remove a model, so MLX is refused with the command to run on the node. Audited as `models.remove`.',
    roles: ADMIN,
    body: modelActionBody,
  },
  {
    method: 'GET',
    path: `${V1}/accounts`,
    id: 'listAccounts',
    tag: 'Providers',
    summary: 'List provider accounts',
    description:
      "Without their secrets. `share` is the percentage of its provider's next automatic runs an account gets, by `weight` and the usage it has left: 0 while it is limited, signed out or disabled, or while it is close to its limit and another account is not. `weight` 0 keeps an account for pinned runs.",
    roles: READ,
    query: accountsQuery,
  },
  {
    method: 'GET',
    path: `${V1}/accounts/:id`,
    id: 'getAccount',
    tag: 'Providers',
    summary: 'Read a provider account',
    roles: READ,
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/accounts`,
    id: 'createAccount',
    tag: 'Providers',
    summary: 'Add a provider account',
    roles: ADMIN,
    ownerOnly: true,
    body: accountCreate.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/accounts/:id`,
    id: 'updateAccount',
    tag: 'Providers',
    summary: 'Change a provider account',
    roles: ADMIN,
    params: idParams,
    body: accountUpdate,
  },
  {
    method: 'DELETE',
    path: `${V1}/accounts/:id`,
    id: 'deleteAccount',
    tag: 'Providers',
    summary: 'Remove a provider account',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/accounts/:id/test`,
    id: 'testAccount',
    tag: 'Providers',
    summary: "Check an account's credentials",
    description:
      'For Perplexity API keys, checks access to the Agent API model list without making an inference request.',
    roles: ADMIN,
    params: idParams,
    body: 'none',
  },
  {
    method: 'GET',
    path: `${V1}/accounts/:id/login`,
    id: 'getAccountLogin',
    tag: 'Providers',
    summary: 'Show how to sign an account in',
    description:
      'The home a CLI-login account runs with, the command that signs the CLI in there by hand, and the guided sign-in methods it can use.',
    roles: READ,
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/accounts/:id/login`,
    id: 'startAccountLogin',
    tag: 'Providers',
    summary: 'Start a guided sign-in',
    description:
      'Runs the CLI\'s sign-in on this node for the account (see "Signing in on a headless server" in the providers guide), or on the satellite `node` names (an id or a name) over its tunnel, where the login then stays; the answer names that `node`. A 409 when the node is too old or has a folder or an account of its own in the way, a 503 when it has no tunnel to this node. Follow it with the login-session routes. The answer is never cached.',
    roles: ADMIN,
    params: idParams,
    body: loginStartBody,
    status: 201,
  },
  {
    method: 'DELETE',
    path: `${V1}/accounts/:id/login`,
    id: 'cancelAccountLogin',
    tag: 'Providers',
    summary: "Cancel an account's running sign-in",
    description:
      'Whoever started it, on this node or on the satellite `node` names. A 404 when none runs.',
    roles: ADMIN,
    params: idParams,
    query: loginCancelQuery,
  },
  {
    method: 'GET',
    path: `${V1}/login-sessions/:id`,
    id: 'getLoginSession',
    tag: 'Providers',
    summary: 'Follow a guided sign-in',
    description: OWN_SIGN_IN,
    roles: ADMIN,
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/login-sessions/:id/qr`,
    id: 'getLoginSessionQr',
    tag: 'Providers',
    summary: "Draw a sign-in's link as a QR code",
    description: `The link the sign-in shows now (\`url\`) and its QR code, as SVG in \`svg\` or, with \`format=terminal\`, as text in \`terminal\`. Drawn only for an https link on the provider's own hosts that fits in a QR code; a 409 otherwise, and while the sign-in shows no link. ${OWN_SIGN_IN}`,
    roles: ADMIN,
    params: idParams,
    query: signInQrQuery,
  },
  {
    method: 'POST',
    path: `${V1}/login-sessions/:id/code`,
    id: 'submitLoginCode',
    tag: 'Providers',
    summary: 'Paste a code into a guided sign-in',
    description: `Once its \`state\` is \`waiting_for_code\`, which a CLI that takes a pasted code reaches when it asks for one: a code sent before is a 409. ${OWN_SIGN_IN}`,
    roles: ADMIN,
    params: idParams,
    body: loginCodeBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/login-sessions/:id`,
    id: 'cancelLoginSession',
    tag: 'Providers',
    summary: 'Cancel a guided sign-in',
    description: OWN_SIGN_IN,
    roles: ADMIN,
    params: idParams,
  },
];
