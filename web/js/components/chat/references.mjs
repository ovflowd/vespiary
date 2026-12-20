/** @import { Reference, ResolvedReference } from '../markdown/types.d.ts' */

/**
 * Resolves the repository references with a known destination in chat.
 * @param {Reference} reference - Reference matched by Markdown
 * @returns {ResolvedReference | undefined} A chip when the target is unambiguous
 */
export const chatReference = ({ kind, value }) => {
  if (kind === 'issue') {
    const match = /^([\w-]+)\/([\w.-]+)#(\d+)$/.exec(value);
    if (match) {
      return {
        href: `https://github.com/${match[1]}/${match[2]}/issues/${match[3]}`,
      };
    }
  }
  if (
    kind === 'url' &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues|commit)\//.test(
      value
    )
  ) {
    const [, owner, repo, type, id] = new URL(value).pathname.split('/');
    return {
      href: value,
      label:
        type === 'commit'
          ? `${owner}/${repo}@${id?.slice(0, 7)}`
          : `${owner}/${repo}#${id}`,
    };
  }
  return undefined;
};
