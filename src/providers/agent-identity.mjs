import { catalogueName } from './catalogue.mjs';
import { listProviders } from './registry.mjs';

/**
 * Only for makers whose own CLI signs commits with the address: Claude Code's
 * `attribution.commit` and Codex's former `commit_attribution` default.
 */
const ADDRESSES = [
  { model: /^claude-/, provider: 'claude', address: 'noreply@anthropic.com' },
  { model: /^gpt-/, provider: 'codex', address: 'noreply@openai.com' },
];

const CO_AUTHOR =
  /^co-authored-by:.*<(?:noreply@(?:anthropic|openai)\.com|(?:\d+\+)?copilot@users\.noreply\.github\.com)>\s*$/i;

/**
 * @param {string} line - Line of a commit message
 * @returns {boolean} Whether it names an agent as co-author, by the address its
 * CLI signs with. A line that names a person does not
 */
export const namesAgentCoAuthor = line => CO_AUTHOR.test(line);

/**
 * Who assisted, as an `Assisted-by` trailer reads. A readable name comes from
 * this release's model list, so a squash that another node builds takes the
 * text the leader resolved.
 *
 * @param {string} provider - Provider id
 * @param {string | null | undefined} model - Model the run used, if known
 * @returns {string} The agent and model, with the maker's address if known
 */
export const agentIdentity = (provider, model) => {
  const agent =
    listProviders().find(adapter => adapter.id === provider)?.label ?? provider;
  const id = model === 'default' ? null : model;
  const known = id ? catalogueName(id) : null;
  let name = agent;
  if (known?.label.startsWith(agent.split(' ', 1)[0])) {
    name = known.label;
  } else if (id) {
    name = `${agent} with ${known?.label ?? id}`;
  }
  const maker =
    ADDRESSES.find(entry => known && entry.model.test(known.id)) ??
    ADDRESSES.find(entry => entry.provider === provider);

  return maker ? `${name} <${maker.address}>` : name;
};
