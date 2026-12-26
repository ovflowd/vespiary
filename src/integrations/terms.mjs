import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import { validate } from '#api/validation.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import { invalid, forbidden, conflict } from '#core/errors.mjs';
import {
  connectionKind,
  localDefault,
  TERMS,
  settingsConnections,
} from '#web/lib/terms.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { FastifyRequest } from 'fastify' */

export const acceptance = z.object({
  challengeId: z.string().min(1),
  accepted: z.literal(true),
  termsVersion: z.string().min(1),
});

const settingsReviews = z.object({
  termsByKind: z.record(z.string(), acceptance).optional(),
});

/** @param {string|null} kind - Requested integration
 * @param {string} termsVersion - Version reviewed by the person
 * @returns {string} The recognized terms kind after checking the version.
 */
const verifyVersion = (kind, termsVersion) => {
  if (typeof kind !== 'string' || !Object.hasOwn(TERMS, kind)) {
    throw invalid('Missing integration terms');
  }
  const policy = TERMS[kind];
  if (termsVersion !== policy.version) {
    throw conflict(
      `Terms changed. Re-read ${policy.name} terms (version ${policy.version}). ${policy.terms ?? policy.notes}`,
      { kind, termsVersion: policy.version, ...policy }
    );
  }
  return kind;
};

/** What a review of terms adds to the request it goes with. */
const REVIEW_FIELDS = [
  'challengeId',
  'termsByKind',
  'accepted',
  'termsAccepted',
  'termsVersion',
];

/** A request's body without its review of terms, to look at it before the
 * review is used up.
 * @param {unknown} value - Incoming integration or settings request
 * @returns {unknown} The rest */
export const withoutTerms = value =>
  isPlainObject(value)
    ? Object.fromEntries(
        Object.entries(value).filter(([key]) => !REVIEW_FIELDS.includes(key))
      )
    : value;

/** The same, checked as the route will check it once the review is used up.
 * @template {z.ZodType} S
 * @param {S} schema - The route's body
 * @param {FastifyRequest} request - Authenticated request
 * @returns {z.output<S>} The body
 */
export const readWithoutTerms = (schema, request) =>
  validate(schema, withoutTerms(request.body), 'body');

/** Normalize the old acknowledgement spelling before strict validation.
 * @param {unknown} value - Incoming integration request
 * @returns {unknown} The payload to pass to the integration schema.
 */
export function termsBody(value) {
  if (value && typeof value === 'object' && 'termsAccepted' in value) {
    const { termsAccepted, ...body } = value;
    return { accepted: termsAccepted, ...body };
  }
  return value;
}

/** Separate the review fields from the integration input.
 * @param {FastifyRequest} request - Authenticated request
 * @param {string} path - Creation endpoint
 * @param {string} [existing] - Server-resolved kind for renewal
 * @returns {{challengeId: string, via: Auth['via'], kind: string, version:
 * string, person: string, personId: string | null, termsAccepted: true}}
 * Acceptance details bound to the authenticated caller.
 */
const readTerms = (request, path, existing) => {
  const auth = termsOwner(request);
  const { challengeId, accepted, termsVersion, ...body } = validate(
    acceptance.loose(),
    termsBody(request.body),
    'terms'
  );
  const kind = existing ?? connectionKind(path, body);
  const verified = verifyVersion(kind, termsVersion);
  request.body = body;
  return {
    challengeId,
    via: auth.via,
    kind: verified,
    version: termsVersion,
    person: auth.personName ?? auth.actor,
    personId: auth.personId ?? null,
    termsAccepted: accepted,
  };
};

/**
 * @param {Auth} auth - Personal session or local owner
 * @returns {string}
 * The key that binds a terms challenge to the caller's session.
 */
const sessionOf = auth =>
  JSON.stringify([auth.via, auth.personId, auth.sessionKey]);

export const challengeBody = z.strictObject({ kind: z.string().min(1) });

/** @param {Services} services - Daemon services
 * @param {FastifyRequest} request - Authenticated request
 * @returns {Promise<{ challengeId: string;
 * kind: string;
 * termsVersion: string;
 * expiresAt: number;
 * }>} The challenge and its expiry for the current terms version.
 */
export const issueTerms = (services, request) => {
  const auth = termsOwner(request);
  const { kind } = validate(challengeBody, request.body, 'body');
  if (!Object.hasOwn(TERMS, kind)) {
    throw invalid('Missing integration terms');
  }
  return services.terms.issue({
    kind,
    version: TERMS[kind].version,
    session: sessionOf(auth),
  });
};

/** Claim the challenge before any integration side effects.
 * @param {Services} services - Daemon services
 * @param {FastifyRequest} request - Authenticated request
 * @param {string} path - Creation endpoint
 * @param {string} [existing] - Server-resolved kind for renewal
 * @returns {Promise<ReturnType<typeof readTerms>>}
 * The claimed acceptance to record after the integration succeeds.
 */
export const requireTerms = async (services, request, path, existing) => {
  const receipt = readTerms(request, path, existing);
  await services.terms.consume(sessionOf(authOf(request)), [receipt]);
  return receipt;
};

/** Persist a receipt independently of audit retention.
 * @param {Pick<Services,'terms'>} services - Daemon services
 * @param {ReturnType<typeof readTerms>} receipt - Verified acceptance
 * @param {string} ref - Integration reference
 */
export const recordTerms = async (services, receipt, ref) => {
  verifyVersion(receipt.kind, receipt.version);
  await services.terms.record(receipt, ref);
};

/** @param {string} kind - Integration kind
 * @param {any} models - Patched providers
 * @param {any} current - Stored providers, if any
 * @returns {boolean | '' | null | undefined}
 * Whether a supported local provider has a newly selected default model.
 */
export const modelChanged = (kind, models, current) =>
  (kind === 'ollama' || kind === 'mlx') &&
  localDefault(models?.[kind]) &&
  localDefault(models[kind]) !== localDefault(current?.[kind]);

/** Check settings imports for new channels and local model selections.
 * @param {Services} services - Store
 * @param {FastifyRequest} request - Settings request
 * @param {Record<string,unknown>} value - Parsed patch
 * @param {string} [section] - Section for individual writes
 * @returns {Promise<() => Promise<void>>}
 * A callback that records the acceptances once the settings are saved.
 */
export const reviewSettings = async (services, request, value, section) => {
  const entries = settingsConnections(section ? { [section]: value } : value);
  /** @type {{receipt:ReturnType<typeof readTerms>,ref:string}[]} */
  const receipts = [];
  if (entries.length) {
    const { termsByKind: byKind } = validate(settingsReviews, value, 'terms');
    const current = await services.settings.getAll();
    const previous = settingsConnections(current);
    const models = /** @type {any} */ (section ? value : value.providers);
    const changed = entries.filter(
      ({ kind, ref }) =>
        byKind?.[kind] ||
        modelChanged(kind, models, current.providers) ||
        !previous.some(item => item.kind === kind && item.ref === ref)
    );
    // A replay of a successful patch can now look like an unchanged setting.
    const selected = !changed.length && value.challengeId ? entries : changed;
    /** @type {Map<string,ReturnType<typeof readTerms>>} */
    const reviewed = new Map();
    for (const { kind, ref } of selected) {
      let receipt = reviewed.get(kind);
      if (!receipt) {
        if (!byKind && reviewed.size) {
          throw invalid('Provide termsByKind for each integration');
        }
        request.body = byKind ? byKind[kind] : value;
        receipt = readTerms(request, '', kind);
        reviewed.set(kind, receipt);
      }
      receipts.push({ receipt, ref });
    }
    if (reviewed.size) {
      await services.terms.consume(sessionOf(authOf(request)), [
        ...reviewed.values(),
      ]);
    }
  }
  for (const key of REVIEW_FIELDS) {
    delete value[key];
  }
  return async () => {
    for (const { receipt, ref } of receipts) {
      await recordTerms(services, receipt, ref);
    }
  };
};

/**
 * @param {FastifyRequest} request - Caller
 * @returns {Auth} The authorized caller that owns the terms challenge.
 */
export const termsOwner = request => {
  const auth = authOf(request);
  if (
    auth.via === 'token' ||
    (auth.via === 'web' && (!auth.personId || !auth.sessionKey))
  ) {
    throw forbidden(
      'Accept terms in a personal session or through the local owner socket'
    );
  }
  return auth;
};

/** Bootstrap has no person present. Only replay previously seeded connections.
 * An account that was renamed or removed since must not keep the daemon down.
 * @param {Services} services - Local services
 * @param {BootstrapConfig['seed']} seed - Configuration
 * @returns {Promise<string[]>} The `provider/label` of each seeded account
 * that does not exist
 */
export const checkBootstrapTerms = async (services, seed) => {
  for (const [section, value] of Object.entries(seed.settings)) {
    if (settingsConnections({ [section]: value }).length) {
      const written = await services.settings.isWritten(section);
      if (!written) {
        throw invalid(
          'Review new integrations with vespiary init --config <file> before starting the daemon'
        );
      }
    }
  }
  const existing = await services.accounts.list();

  return seed.accounts
    .filter(
      spec =>
        !existing.some(
          item => item.label === spec.label && item.provider === spec.provider
        )
    )
    .map(({ provider, label }) => `${provider}/${label}`);
};

export { currentReceipt } from '#services/terms.mjs';
