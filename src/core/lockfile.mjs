/** Package managers can print usage instructions after this line. */
export const lockEntry =
  /no entry for [^\n]+ in (?:the )?(?:lock\s*file|pnpm-lock\.yaml)|missing: [^\n]+ from lock file|ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY|(?:could not|cannot) find (?:a )?resolution for [^\n]+ in (?:the )?lockfile/i;

/** Only a setup diagnostic about missing lock entries identifies a branch
 * repair. Registry, permission and target failures need different handling.
 * @param {string|null|undefined} error - Stored setup failure
 * @returns {boolean} Whether the dependency lock is incomplete */
export function missingLockEntry(error) {
  return Boolean(
    error &&
    /^(?:the )?setup command failed\b/i.test(error) &&
    lockEntry.test(error)
  );
}
