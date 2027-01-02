import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const name = z.string().trim().min(1);
const patterns = z.array(name).nonempty();
const permissions = z.union([
  z.enum(['read-all', 'write-all']),
  z.record(name, z.enum(['none', 'read', 'write'])),
]);
const branchPush = z
  .strictObject({
    branches: patterns.optional(),
    'branches-ignore': patterns.optional(),
    paths: patterns.optional(),
    'paths-ignore': patterns.optional(),
  })
  .refine(push => Boolean(push.branches) !== Boolean(push['branches-ignore']));
const workflow = z.object({
  on: z.object({ push: branchPush }),
  permissions: permissions.optional(),
  jobs: z.record(
    name,
    z.object({
      name: name.optional(),
      uses: z.never().optional(),
      permissions: permissions.optional(),
      environment: z.unknown().optional(),
    })
  ),
});
export const scanner =
  /secret|git[-_ ]?leaks|truffle[-_ ]?hog|git[-_ ]?guardian|ggshield|credential[-_ ]?scan|credscan|trivy|noseyparker|kingfisher|detect[-_ ]?leaks|leak[-_ ]?scan/i;
const builtInToken =
  /\$\{\{\s*secrets(?:\.GITHUB_TOKEN|\[\s*'GITHUB_TOKEN'\s*\])\s*\}\}/gi;

/** Check the workflow at the displaced SHA for branch-only triggers and jobs
 * that need protection even when they have yet to appear in the jobs list.
 * @param {unknown} raw - GitHub Contents response
 * @param {Set<string>} required - Required check names
 * @returns {boolean} Whether the workflow supplies the required evidence */
export function optionalWorkflow(raw, required) {
  const { data: file } = z
    .object({ encoding: z.literal('base64'), content: name })
    .safeParse(raw);
  const { data: encoded } = z
    .base64()
    .safeParse(file?.content.replaceAll(/\s/g, ''));
  if (!encoded) {
    return false;
  }
  const source = Buffer.from(encoded, 'base64').toString();
  // The automatic GitHub token is often passed to gh for routine reads.
  if (scanner.test(source.replaceAll(builtInToken, ' '))) {
    return false;
  }
  // GitHub reports the short name for both branches and tags. A workflow at
  // this SHA with branch-only push filters excludes tags with the same name.
  let yaml;
  try {
    yaml = parseYaml(source, { maxAliasCount: 0, logLevel: 'error' });
  } catch {
    return false;
  }
  const parsed = workflow.safeParse(yaml);
  if (!parsed.success) {
    return false;
  }
  // The workflow and GITHUB_TOKEN permissions cannot show what credentials a
  // runner, action or script can use to publish a required check.
  const definitions = Object.entries(parsed.data.jobs);
  return (
    required.size === 0 &&
    definitions.length > 0 &&
    // A deployment cut half way is worse than a wasted run.
    definitions.every(
      ([key, job]) =>
        job.environment === undefined && !scanner.test(job.name ?? key)
    )
  );
}

/** A workflow path may include an @ref suffix. Only the file goes to Contents.
 * @param {string} value - GitHub workflow path
 * @param {string} branch - Displaced branch
 * @returns {string|undefined} Validated repository-relative workflow path */
export function workflowPath(value, branch) {
  const match = /^(\.github\/workflows\/[\w.-]+\.ya?ml)(?:@([^@]+))?$/.exec(
    value
  );
  if (match) {
    const [, path, ref] = match;
    if (ref === undefined || ref === branch || ref === `refs/heads/${branch}`) {
      return path;
    }
  }
}
