/** Converge-mode review reports copied verbatim from production review jobs
 * whose terminal findings block was recorded as a failed review, with the
 * inspection evidence the contract now requires. */
export const convergeReports = /** @type {const} */ ({
  approve: {
    head: '884128839e9a99e7a6f5d99923ba635cdf74affe',
    text: '**Approve.** B1 is fixed. No new findings in the three changed files.\n\n- Verified the original failure and both new permission tests on Node 24 and 26.\n- Both affected test files passed on Node 26 with 19 passes and one skip. Bubblewrap could not configure its UID map on this host.\n- Changed-file lint, formatting, and diff checks passed.\n\nThe full CI suite was not rerun. The checkout and Git metadata remain unchanged.\n\n```vespiary-review\n{"version":1,"head":"884128839e9a99e7a6f5d99923ba635cdf74affe","status":"complete","inspected":{"sha":"884128839e9a99e7a6f5d99923ba635cdf74affe","files":["a"],"checks":[{"command":"git diff --check","result":"exit 0"}]},"findings":[]}\n```',
  },
  recommendation: {
    head: 'ea62593cfc0f6e3ea0e9e419722bf63863db24fe',
    text: '**Release recommendation — do not block.** B1 is resolved. No new findings.\n\n- Verified both sweep sites and the parameterized regression test.\n- All five focused tests passed with native Landlock and simulated missing Python.\n- Formatting, lint, and Git diff checks passed.\n\nOnly the regression test changed. Production behavior remains unchanged. The full suite was not rerun. Earlier reports were inaccessible through MCP, so verification relied on the supplied blocker details and direct testing.\n\nThe checkout and Git metadata remain unchanged.\n\n```vespiary-review\n{"version":1,"head":"ea62593cfc0f6e3ea0e9e419722bf63863db24fe","status":"complete","inspected":{"sha":"ea62593cfc0f6e3ea0e9e419722bf63863db24fe","files":["a"],"checks":[{"command":"git diff --check","result":"exit 0"}]},"findings":[]}\n```\n\n',
  },
  verdictProse: {
    head: '8768b4e4cee2d463fe17fd398551742eff27ba14',
    text: '**Verdict: Approve.** No blocking or nonblocking findings.\n\nReviewed the complete three-file diff, including keyboard navigation, draft preservation, validation, regression coverage, and the changelog. The fix restores forward and backward focus navigation after tag rejection while preserving the draft and error.\n\nLint, typechecking, formatting, and all 20 targeted Storybook tests passed using scratch-local Chromium. The full repository test suite was not rerun. The checkout and Git metadata remain unchanged.\n\n```vespiary-review\n{"version":1,"head":"8768b4e4cee2d463fe17fd398551742eff27ba14","status":"complete","inspected":{"sha":"8768b4e4cee2d463fe17fd398551742eff27ba14","files":["a"],"checks":[{"command":"git diff --check","result":"exit 0"}]},"findings":[]}\n```',
  },
});
