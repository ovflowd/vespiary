import { randomUUID } from 'node:crypto';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { scrubText } from '#core/scrub.mjs';
import { redactUrl } from '#core/url.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @typedef {Settings['gitPolicy']} Policy */

/**
 * Resolve project fields over the owner's defaults.
 * @param {Policy} defaults - Instance policy
 * @param {Record<string,any>} overrides - Project overrides
 * @returns {Policy} Effective policy
 */
export const effectivePolicy = (defaults, overrides) => {
  gitPolicySchema.parse(overrides.gitPolicy);
  const local = overrides.gitPolicy ?? {};
  const merged = { ...defaults, ...local };
  const landing = { ...defaults.landing, ...local.landing };
  const pullRequest = { ...defaults.pullRequest, ...local.pullRequest };

  return gitPolicySchema.parse({ ...merged, landing, pullRequest });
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
 * @param {string|null} [publicUrl] - Dashboard URL
 * @returns {string} Body
 */
export const renderBody = (template, values, publicUrl) => {
  // The scrubber drops URL fragments. Add the dashboard route only after
  // cleaning the template and all substitutions.
  const marker = randomUUID();
  const body = scrubText(
    template.replaceAll(/\{(why|job|reviews|trailers)\}/g, (_, key) =>
      key === 'job' && publicUrl
        ? marker
        : scrubText(values[key] ?? '', Infinity)
    ),
    Infinity
  );
  const url =
    publicUrl && scrubText(redactUrl(publicUrl), Infinity).replace(/\/$/, '');
  return body
    .replaceAll(
      marker,
      () => `${url}/#/jobs/${scrubText(values.job, Infinity)}`
    )
    .replaceAll('@', '＠')
    .trim();
};
