/**
 * What a job's record says of the ACP adapter, in the words the dashboard and
 * the CLI share.
 *
 * @param {{ version?: unknown, fallback?: unknown } | undefined} acp - The
 * job's `metadata.acp`
 * @returns {string | undefined} The words, or undefined for a job the switch
 * never reached
 */
export const acpUse = acp => {
  const version =
    typeof acp?.version === 'string' ? `version ${acp.version}` : null;
  const fallback = typeof acp?.fallback === 'string' ? acp.fallback : null;
  if (fallback === null) {
    return version ?? undefined;
  }

  return version
    ? `${version}; the CLI ran instead: ${fallback}`
    : `not used: ${fallback}`;
};
