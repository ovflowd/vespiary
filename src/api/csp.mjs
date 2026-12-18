/**
 * Adds a source to one directive of an existing Content-Security-Policy,
 * leaving every other directive alone. A directive the policy lacks starts
 * from `'self'`.
 *
 * @param {string} policy - The Content-Security-Policy header value
 * @param {string} directive - The directive, such as `script-src`
 * @param {string} source - The source to allow, such as `'sha256-…'`
 * @returns {string} The policy with the source allowed
 */
export const allowSource = (policy, directive, source) => {
  const directives = policy
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
  const name = new RegExp(`^${directive}(\\s|$)`);
  const index = directives.findIndex(entry => name.test(entry));

  if (index === -1) {
    directives.push(`${directive} 'self' ${source}`);
  } else {
    directives[index] = `${directives[index]} ${source}`;
  }

  return directives.join(';');
};
