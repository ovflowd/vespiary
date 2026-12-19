import { gitPolicySchema } from '#config/sections/git-policy.mjs';

/** @typedef {import('#config/types.d.ts').Settings['gitPolicy']} Policy */

/**
 * Resolve project fields over the owner's defaults.
 * @param {Policy} defaults - Instance policy
 * @param {Record<string,any>} overrides - Project overrides
 * @returns {Policy} Effective policy
 */
export const effectivePolicy = (defaults, overrides) => {
  const local = overrides.gitPolicy ?? {};
  return gitPolicySchema.parse({
    ...defaults,
    ...local,
    landing: { ...defaults.landing, ...local.landing },
    pullRequest: { ...defaults.pullRequest, ...local.pullRequest },
  });
};

/**
 * Match changed paths by repository-relative prefix.
 * @param {Policy} policy - Effective policy
 * @param {{kind:string,labels:string[],lines:number,approved:boolean,target:string,requester:string,paths:string[]}} facts - Job and diff
 * @returns {{action:string,human:boolean}} Delivery decision
 */
export const deliveryFor = (policy, facts) => {
  if (policy.delivery !== 'rules') {
    return { action: policy.delivery, human: false };
  }
  const rule = policy.rules.find(
    r =>
      [undefined, facts.kind].includes(r.kind) &&
      (!r.label || facts.labels.includes(r.label)) &&
      Number(r.minFiles || 0) <= facts.paths.length &&
      (r.minLines ?? 0) <= facts.lines &&
      (r.approved === undefined || r.approved === facts.approved) &&
      (!r.target || r.target === facts.target) &&
      (!r.requester || r.requester === facts.requester) &&
      (!r.path || facts.paths.some(p => p.startsWith(String(r.path))))
  );
  const human = rule?.human ?? false;
  return {
    action: human ? 'pull-request' : (rule?.action ?? policy.fallback),
    human,
  };
};

/**
 * Expand once so job text cannot introduce substitutions or mentions.
 * @param {string} template - Body format
 * @param {Record<string,string>} values - Job fields
 * @returns {string} Body
 */
export const renderBody = (template, values) =>
  template
    .replaceAll(
      /\{(why|job|reviews|trailers)\}/g,
      (_, key) => values[key] ?? ''
    )
    .replaceAll('@', '＠')
    .trim();
