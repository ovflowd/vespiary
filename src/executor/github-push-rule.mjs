/** @import {ProtectionTarget} from './types.d.ts' */

// Content and naming constraints need GitHub's evaluation of the pushed range.
// A normal leased push can neither delete a ref nor force a non-fast-forward.
const compatible = new Set([
  'deletion',
  'non_fast_forward',
  'required_signatures',
  'required_linear_history',
  'commit_message_pattern',
  'commit_author_email_pattern',
  'committer_email_pattern',
  'branch_name_pattern',
  'tag_name_pattern',
  'file_path_restriction',
  'max_file_path_length',
  'file_extension_restriction',
  'max_file_size',
]);

/**
 * Never rely on bypass rights for restricted refs, review or check gates.
 * @param {{type?:unknown,parameters?:{do_not_enforce_on_create?:boolean}}[]} rules - Active rules
 * @param {ProtectionTarget} target - Advertised destination
 * @returns {string|null} First rule preventing publication
 */
export const githubPushRule = (rules, { exists, restore }) => {
  if (exists && !rules.length) {
    return 'unexplained GitHub protection';
  }
  for (const rule of rules) {
    const kind = rule?.type;
    if (typeof kind !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(kind)) {
      return 'unrecognized GitHub rule';
    }
    if (restore) {
      return kind;
    }
    if (compatible.has(kind) || kind === (exists ? 'creation' : 'update')) {
      continue;
    }
    if (
      !exists &&
      kind === 'required_status_checks' &&
      rule.parameters?.do_not_enforce_on_create === true
    ) {
      continue;
    }
    return kind;
  }
  return null;
};
