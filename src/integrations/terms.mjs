import { z } from 'zod';

import { authOf, validate } from '#api/helpers.mjs';
import { invalid, forbidden, conflict } from '#core/errors.mjs';
import { connectionKind, TERMS, settingsConnections } from '#web/lib/terms.mjs';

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

/** Normalize the old acknowledgement spelling before strict validation.
 * @param {unknown} value - Incoming integration request */
export function termsBody(value) {
  if (value && typeof value === 'object' && 'termsAccepted' in value) {
    const { termsAccepted, ...body } = value;
    return { accepted: termsAccepted, ...body };
  }
  return value;
}

/** Separate the review fields from the integration input.
 * @param {import('fastify').FastifyRequest} request - Authenticated request
 * @param {string} path - Creation endpoint
 * @param {string} [existing] - Server-resolved kind for renewal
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

/** @param {import('#api/types.d.ts').Auth} auth - Personal session or local owner */
const sessionOf = auth =>
  JSON.stringify([auth.via, auth.personId, auth.sessionHash]);

export const challengeBody = z.strictObject({ kind: z.string().min(1) });

/** @param {import('#services/types.d.ts').Services} services - Daemon services
 * @param {import('fastify').FastifyRequest} request - Authenticated request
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
 * @param {import('#services/types.d.ts').Services} services - Daemon services
 * @param {import('fastify').FastifyRequest} request - Authenticated request
 * @param {string} path - Creation endpoint
 * @param {string} [existing] - Server-resolved kind for renewal
 */
export const requireTerms = async (services, request, path, existing) => {
  const receipt = readTerms(request, path, existing);
  await services.terms.consume(sessionOf(authOf(request)), [receipt]);
  return receipt;
};

/** Persist a receipt independently of audit retention.
 * @param {Pick<import('#services/types.d.ts').Services,'kv'>} services - Daemon services
 * @param {ReturnType<typeof readTerms>} receipt - Verified acceptance
 * @param {string} ref - Integration reference
 */
export const recordTerms = async (services, receipt, ref) => {
  verifyVersion(receipt.kind, receipt.version);
  const data = { ...receipt, at: Date.now() };
  await services.kv.set('integration.terms', `${receipt.kind}:${ref}`, data);
};

/** @param {string} kind - Integration kind
 * @param {any} models - Patched providers
 * @param {any} current - Stored providers
 */
const modelChanged = (kind, models, current) =>
  (kind === 'ollama' || kind === 'mlx') &&
  models?.[kind]?.model &&
  models[kind].model !== current[kind].model;

/** Check settings imports for new channels and local model selections.
 * @param {import('#services/types.d.ts').Services} services - Store
 * @param {import('fastify').FastifyRequest} request - Settings request
 * @param {Record<string,unknown>} value - Parsed patch
 * @param {string} [section] - Section for individual writes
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
  delete value.challengeId;
  delete value.termsByKind;
  delete value.accepted;
  delete value.termsAccepted;
  delete value.termsVersion;
  return async () => {
    for (const { receipt, ref } of receipts) {
      await recordTerms(services, receipt, ref);
    }
  };
};

/** @param {import('fastify').FastifyRequest} request - Caller */
export const termsOwner = request => {
  const auth = authOf(request);
  if (
    auth.via === 'token' ||
    (auth.via === 'web' && (!auth.personId || !auth.sessionHash))
  ) {
    throw forbidden(
      'Accept terms in a personal session or through the local owner socket'
    );
  }
  return auth;
};

/** Bootstrap has no person present. Only replay previously seeded connections.
 * @param {import('#services/types.d.ts').Services} services - Local services
 * @param {import('#config/types.d.ts').BootstrapConfig['seed']} seed - Configuration
 */
export const checkBootstrapTerms = async (services, seed) => {
  const message =
    'Review new integrations with vespiary init --config <file> before starting the daemon';
  if (seed.accounts.length) {
    const existing = await services.accounts.list();
    if (
      seed.accounts.some(
        spec =>
          !existing.some(
            item => item.label === spec.label && item.provider === spec.provider
          )
      )
    ) {
      throw invalid(message);
    }
  }
  for (const [section, value] of Object.entries(seed.settings)) {
    if (settingsConnections({ [section]: value }).length) {
      const written = await services.settings.isWritten(section);
      if (!written) {
        throw invalid(message);
      }
    }
  }
};

/** @param {import('#services/types.d.ts').Services} services - Store
 * @param {{kind:string,ref:string}} item - Integration
 */
export const currentReceipt = async (services, item) => {
  const receipt = await services.kv.get(
    'integration.terms',
    `${item.kind}:${item.ref}`
  );
  return receipt && receipt.version === TERMS[item.kind]?.version
    ? {
        person: receipt.person,
        at: receipt.at,
        version: receipt.version,
        kind: item.kind,
      }
    : null;
};
