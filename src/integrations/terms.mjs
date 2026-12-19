import { z } from 'zod';

import { authOf, validate } from '#api/helpers.mjs';
import { invalid, forbidden, conflict } from '#core/errors.mjs';
import { connectionKind, TERMS, settingsConnections } from '#web/lib/terms.mjs';

export const acceptance = z.object({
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

/** Consume the acknowledgement before validating the remaining service fields.
 * @param {import('fastify').FastifyRequest} request - Authenticated request
 * @param {string} path - Creation endpoint
 * @param {string} [existing] - Server-resolved kind for renewal
 */
export const requireTerms = (request, path, existing) => {
  const auth = termsOwner(request);
  const {
    accepted,
    termsVersion,
    termsAccepted: _legacy,
    ...body
  } = validate(
    acceptance.loose(),
    request.body &&
      typeof request.body === 'object' &&
      'termsAccepted' in request.body
      ? { accepted: request.body.termsAccepted, ...request.body }
      : request.body,
    'terms'
  );
  const kind = existing ?? connectionKind(path, body);
  const verified = verifyVersion(kind, termsVersion);
  request.body = body;
  return {
    via: auth.via,
    kind: verified,
    version: termsVersion,
    person: auth.personName ?? auth.actor,
    personId: auth.personId ?? null,
    termsAccepted: accepted,
  };
};

/** Persist a receipt independently of audit retention.
 * @param {Pick<import('#services/types.d.ts').Services,'kv'|'audit'>} services - Daemon services
 * @param {ReturnType<typeof requireTerms>} receipt - Verified acceptance
 * @param {string} ref - Integration reference
 */
export const recordTerms = async (services, receipt, ref) => {
  verifyVersion(receipt.kind, receipt.version);
  const data = { ...receipt, at: Date.now() };
  await services.audit.record({
    actor: receipt.personId ?? receipt.person,
    via: receipt.via,
    action: 'integration.terms',
    target: ref,
    data,
  });
  await services.kv.set('integration.terms', `${receipt.kind}:${ref}`, data);
};

/** Check settings imports for new channels and local model selections.
 * @param {import('#services/types.d.ts').Services} services - Store
 * @param {import('fastify').FastifyRequest} request - Settings request
 * @param {Record<string,unknown>} value - Parsed patch
 * @param {string} [section] - Section for individual writes
 */
export const reviewSettings = async (services, request, value, section) => {
  const entries = settingsConnections(section ? { [section]: value } : value);
  /** @type {{receipt:ReturnType<typeof requireTerms>,ref:string}[]} */
  const receipts = [];
  if (entries.length) {
    const { termsByKind: byKind } = validate(settingsReviews, value, 'terms');
    const current = await services.settings.getAll();
    const previous = settingsConnections(current);
    for (const { kind, ref } of entries) {
      const models = /** @type {any} */ (section ? value : value.providers);
      const changed =
        (kind === 'ollama' || kind === 'mlx') &&
        models?.[kind]?.model &&
        models[kind].model !== current.providers[kind].model;
      if (
        !changed &&
        previous.some(item => item.kind === kind && item.ref === ref)
      ) {
        continue;
      }
      if (!byKind && receipts.some(item => item.receipt.kind !== kind)) {
        throw invalid('Provide termsByKind for each integration');
      }
      request.body = byKind ? byKind[kind] : value;
      receipts.push({ receipt: requireTerms(request, '', kind), ref });
    }
  }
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
  if (auth.via === 'token' || (auth.via === 'web' && !auth.personId)) {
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
