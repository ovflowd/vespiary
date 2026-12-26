/** @typedef {{name:string,guidance?:string,terms:string|null,usage:string|null,version:string,notes:string}} Terms */
/** @type {Record<string,Terms>} */
export const TERMS = {
  claude: {
    name: 'Claude Code',
    guidance: 'https://code.claude.com/docs/en/legal-and-compliance',
    terms: 'https://www.anthropic.com/legal/consumer-terms',
    usage: 'https://www.anthropic.com/legal/aup',
    version: '2026-12-19',
    notes:
      'Use Anthropic’s own sign-in flow. Do not collect Claude.ai session credentials or route requests for others through a personal subscription. Check API key requirements for automated use.',
  },
  codex: {
    name: 'OpenAI Codex',
    terms: 'https://openai.com/policies/terms-of-use/',
    usage: 'https://openai.com/policies/usage-policies/',
    version: '2026-12-19',
    notes:
      'Check whether your subscription permits automated use or you need an API key. Check any upstream model provider too.',
  },
  opencode: {
    name: 'OpenCode',
    terms: 'https://opencode.ai/legal/terms-of-service',
    usage: 'https://opencode.ai/legal/terms-of-service',
    version: '2026-12-19',
    notes:
      'Check whether your subscription permits automated use or you need an API key. Check any upstream model provider too.',
  },
  grok: {
    name: 'Grok',
    terms: 'https://x.ai/legal/terms-of-service',
    usage: 'https://x.ai/legal/acceptable-use-policy',
    version: '2026-12-19',
    notes:
      'Check whether your subscription permits automated use or you need an API key. Check any upstream model provider too.',
  },
  copilot: {
    name: 'GitHub Copilot',
    terms:
      'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service',
    usage:
      'https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies',
    version: '2026-12-19',
    notes:
      'Check whether your subscription permits automated use or you need an API key. Check any upstream model provider too.',
  },
  perplexity: {
    name: 'Perplexity',
    terms:
      'https://www.perplexity.ai/hub/legal/perplexity-api-terms-of-service',
    usage:
      'https://www.perplexity.ai/hub/legal/perplexity-api-terms-of-service',
    version: '2026-12-19',
    notes:
      'Check whether your subscription permits automated use or you need an API key. Check any upstream model provider too.',
  },
  ollama: {
    name: 'Ollama',
    terms: 'https://ollama.com/terms',
    usage: 'https://ollama.com/terms',
    version: '2026-12-19',
    notes: 'Check the license for each model and the terms of its registry.',
  },
  mlx: {
    name: 'MLX',
    terms: 'https://github.com/ml-explore/mlx/blob/main/LICENSE',
    usage: 'https://github.com/ml-explore/mlx/blob/main/LICENSE',
    version: '2026-12-19',
    notes: 'Check the license for each model and the terms of its registry.',
  },
  github: {
    name: 'GitHub',
    terms:
      'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service',
    usage:
      'https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  gitlab: {
    name: 'GitLab',
    terms: 'https://about.gitlab.com/terms/',
    usage: 'https://about.gitlab.com/terms/',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  gitea: {
    name: 'Gitea or Forgejo',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  git: {
    name: 'Git host',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  sftp: {
    name: 'SFTP server',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  scp: {
    name: 'SCP server',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  smb: {
    name: 'Samba share',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  'github-actions': {
    name: 'GitHub Actions',
    terms:
      'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service',
    usage:
      'https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  telegram: {
    name: 'Telegram',
    terms: 'https://telegram.org/tos/bot-developers',
    usage: 'https://telegram.org/tos/bot-developers',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  discord: {
    name: 'Discord',
    terms:
      'https://discord.com/developers/docs/policies-and-agreements/developer-terms-of-service',
    usage:
      'https://discord.com/developers/docs/policies-and-agreements/developer-policy',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  slack: {
    name: 'Slack',
    terms: 'https://slack.com/terms-of-service/api',
    usage: 'https://slack.com/terms-of-service/api',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  whatsapp: {
    name: 'WhatsApp',
    terms: 'https://www.whatsapp.com/legal/terms-of-service',
    usage: 'https://www.whatsapp.com/legal/terms-of-service',
    version: '2026-12-19',
    notes:
      'Check permissions for automation, data sharing and rate limits on your plan.',
  },
  mcp: {
    name: 'MCP server',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  skill: {
    name: 'Skill publisher',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
  marketplace: {
    name: 'Marketplace',
    terms: null,
    usage: null,
    version: '2026-12-19',
    notes:
      'Ask the operator or publisher for its terms, license and access rules.',
  },
};

/**
 * @param {string} kind - Integration kind
 * @returns {Terms} The policy text, version, and links for this integration kind.
 */
export const termsFor = kind => {
  if (!Object.hasOwn(TERMS, kind)) {
    throw new Error('Unknown integration terms');
  }
  return TERMS[kind];
};

/**
 * @param {Terms} policy - Service terms
 * @returns {string} The consent statement shown to the person reviewing the policy.
 */
export const statement = policy =>
  `I have read and will follow ${policy.name}'s terms and usage policies and I am responsible for how I use it with Vespiary`;

/** @param {string} path - Creation endpoint
 * @param {any} body - Creation fields
 * @returns {string|null} Service or null for unrelated actions
 */
export const connectionKind = (path, body) => {
  switch (path) {
    case '/accounts':
      return body.provider;
    case '/git/hosts/oauth':
      return 'gitea';
    case '/git/accounts':
    case '/git/device': {
      const host = String(body.host).trim().toLowerCase();
      const type =
        body.hostType ??
        new Map([
          ['github.com', 'github'],
          ['gitlab.com', 'gitlab'],
        ]).get(host) ??
        'git';
      return type === 'generic' ? 'git' : type;
    }
    case '/sources/remotes':
      return body.kind;
    case '/runners':
      return body.kind === 'github' ? 'github-actions' : body.kind;
    case '/mcp-servers':
      return catalogKind(body);
    case '/models/pull':
      return body.runtime ?? 'ollama';
    case '/messaging/channels':
      return body.platform;
    default:
      return null;
  }
};

/**
 * @param {any} settings - Local runtime settings, including older dashboard writes
 * @returns {string | undefined} The first preferred model, falling back to the configured model.
 */
export const localDefault = settings =>
  settings?.preferredModels?.[0] ?? settings?.model;

/** Integrations declared in a settings patch.
 * @param {any} settings - Sections
 * @returns {{kind:string,ref:string}[]} Connections
 */
export const settingsConnections = (settings = {}) => {
  const channels = settings?.messaging?.channels;
  const entries = Array.isArray(channels)
    ? channels.map(channel => ({ kind: channel?.platform, ref: channel?.id }))
    : [];
  const roles = localRoles(settings);
  for (const kind of ['ollama', 'mlx']) {
    if (
      localDefault(settings?.providers?.[kind]) ||
      roles.some(role => role?.provider === kind)
    ) {
      entries.push({ kind, ref: kind });
    }
  }
  return entries;
};

/**
 * @param {any} settings - Settings or a patch
 * @returns {({provider?: string, model?: string, preferredModels?: string[]} | undefined)[]} The orchestrator, swarm, reviewer, and instance settings that can select local models.
 */
const localRoles = settings => {
  const roles = [
    settings?.orchestrator,
    settings?.swarm,
    settings?.swarm?.review,
  ];
  if (Array.isArray(settings?.orchestrator?.instances)) {
    roles.push(...settings.orchestrator.instances);
  }
  return roles;
};

/** Keep each review tied to its service when one patch connects several kinds.
 * @param {Map<string,{accepted:boolean,termsVersion:string}>} reviews - Acknowledgements
 * @returns {{ accepted: boolean; termsVersion: string } | { termsByKind: { [k: string]: { accepted: boolean; termsVersion: string } } } | undefined} The receipt payload required to save settings, if there are reviewed terms.
 */
export const settingsTerms = reviews => {
  if (reviews.size === 1) {
    return reviews.values().next().value;
  }
  return reviews.size
    ? { termsByKind: Object.fromEntries(reviews) }
    : undefined;
};

/**
 * @param {any} body - Owner action
 * @returns {"mcp" | "skill" | "marketplace" | null} The terms category for a catalog entry, or null for an unrecognized source.
 */
function catalogKind(body) {
  if (body?.action === 'save' || body?.action === 'sync') {
    return 'mcp';
  }
  if (body?.action === 'install') {
    return body.hub === 'vespiary' ? 'skill' : 'marketplace';
  }
  return null;
}

/** Recognize older launch errors, including the CLI notice on its own.
 * @param {string} error - Start failure
 * @param {string} [provider] - Configured provider
 * @returns {{ kind: string | undefined; name: string } | null} The integration kind and display name from a terms error, or null for another error.
 */
export const termsFailure = (error, provider) => {
  if (
    !/--accept-terms|terms (?:review|acknowledgement) (?:needed|required)|unacknowledged terms|terms (?:have )?not been (?:accepted|acknowledged)/i.test(
      error
    )
  ) {
    return null;
  }
  const text = error.toLowerCase();
  const kind =
    provider && Object.hasOwn(TERMS, provider)
      ? provider
      : Object.keys(TERMS).find(
          id => text.includes(TERMS[id].name.toLowerCase()) || text.includes(id)
        );
  return {
    kind,
    name: kind ? TERMS[kind].name : provider || 'This integration',
  };
};
