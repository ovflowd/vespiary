import { MINUTE_MS } from '#core/constants.mjs';

/**
 * The groups integrations come in, in the order the page and `integrations
 * ls` show them. An integration's id is `<group>:<id in its own service>`.
 */
export const INTEGRATION_GROUPS = /** @type {const} */ ([
  'agent',
  'git',
  'file',
  'ci',
  'chat',
]);

/**
 * Whether an integration works. `needs_pairing` (a phone to link with a QR
 * code) and `needs_setup` (a step such as a host key pin, a chat group or an
 * install) are no error: nothing failed, someone has a step left to do.
 */
export const INTEGRATION_STATUSES = /** @type {const} */ ([
  'ok',
  'failing',
  'needs_pairing',
  'needs_setup',
  'untested',
  'disabled',
]);

/** Where the outcome of each integration's last test is kept, by its id. */
export const TESTS_NAMESPACE = 'integrations.tests';

/** How much of a test's or a service's message an integration shows. */
export const DETAIL_MAX = 300;

/** How long a test may take before it counts as failed. */
export const TEST_TIMEOUT_MS = 2 * MINUTE_MS;

/** The `details.code` of the conflict a removal in use is refused with. */
export const IN_USE_CODE = 'INTEGRATION_IN_USE';

/** The `details.code` of the conflict a name that fits several gets. */
export const AMBIGUOUS_CODE = 'INTEGRATION_AMBIGUOUS';

/**
 * `<group>:<id>`, the id of the record in the service that owns it, or
 * `<group>:<name>` and `<group>:<kind>/<name>`, as `codex/default`, since
 * names are unique only per kind (an account's label per provider).
 */
export const INTEGRATION_ID =
  /^(agent|git|file|ci|chat):([\w.@-]{1,100}(?:\/[\w.@-]{1,100})?)$/;
