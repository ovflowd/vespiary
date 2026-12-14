import { randomBytes } from "node:crypto";

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";

import { conflict, invalid, notFound, unauthenticated } from "../../core/errors.js";
import { audit, authOf, validate } from "../helpers.js";
import { createCeremonyStore } from "./ceremonies.js";
import { requireAdmin } from "./guard.js";
import {
  clearSessionCookies,
  dashboardBaseUrl,
  resolveRelyingParty,
  sessionIdOf,
  setSessionCookie,
} from "./relying-party.js";
import { createFailureThrottle } from "./throttle.js";

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '../../modules.js' */
/** @import { RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server' */
/** @import { WebAuthnCredential } from '../../services/web-sessions.js' */

const CEREMONY_TIMEOUT_MS = 120_000;
/** Public ceremony endpoints: generous for a human, tight for a script. */
const PUBLIC_LIMIT = { rateLimit: { max: 30, timeWindow: "1 minute" } };
const SECRET_LIMIT = { rateLimit: { max: 10, timeWindow: "1 minute" } };

const label = z.string().trim().min(1).max(100);
const code = z.string().trim().min(1).max(200);

const credentialJson = z.looseObject({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal("public-key"),
  response: z.looseObject({ clientDataJSON: z.string().min(1).max(16_384) }),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});

const registerOptionsBody = z.strictObject({
  label: label.optional(),
  setupCode: code.optional(),
  invite: code.optional(),
});

const ceremonyBody = z.strictObject({
  ceremonyId: z.string().min(1).max(200),
  response: credentialJson,
});

const sessionParams = z.strictObject({ id: z.string().regex(/^[0-9a-f]{64}$/, "a session id") });
const passkeyParams = z.strictObject({ id: z.string().min(1).max(1024) });

/**
 * @param {WebAuthnCredential} credential
 * @param {string | null | undefined} currentId
 */
const toPasskey = (credential, currentId) => ({
  id: credential.id,
  label: credential.userLabel,
  transports: credential.transports,
  aaguid: credential.aaguid,
  createdAt: credential.createdAt,
  lastUsedAt: credential.lastUsedAt,
  current: credential.id === currentId,
});

/**
 * Passkey-only authentication for the dashboard (§15): the first-run setup code, invites, WebAuthn registration and
 * sign-in ceremonies, sessions, and the admin views over them. Mounted under /api/v1.
 * @param {FastifyInstance} app
 * @param {ModuleContext} ctx
 */
export async function registerAuthRoutes(app, ctx) {
  const { services, config, clock, log } = ctx;
  const { webSessions } = services;
  const ceremonies = createCeremonyStore({ kv: services.kv, clock });
  const setupThrottle = createFailureThrottle({ clock, what: "setup code attempts" });

  const dashboardSettings = () => services.settings.get("dashboard");
  const sessionTtlMs = async () => {
    const dashboard = await dashboardSettings();
    return dashboard.sessionTtlHours * 3_600_000;
  };

  /**
   * @param {FastifyRequest} request
   * @param {string} value
   */
  const checkSetupCode = async (request, value) => {
    setupThrottle.check(request.ip);
    const valid = await webSessions.verifySetupCode(value);
    if (!valid) {
      setupThrottle.fail(request.ip);
      throw unauthenticated("the setup code is wrong or expired: get a new one with `vespiary setup-code`");
    }
  };

  /**
   * Starts a session for the passkey that just signed in or registered, replacing any session cookie the browser
   * already carried (no session fixation).
   * @param {FastifyRequest} request
   * @param {FastifyReply} reply
   * @param {string} credentialId
   */
  const startSession = async (request, reply, credentialId) => {
    const previous = sessionIdOf(request);
    if (previous) await webSessions.revoke(previous);
    const ttlMs = await sessionTtlMs();
    const session = await webSessions.create({
      credentialId,
      ttlMs,
      ip: request.ip ?? null,
      userAgent: request.headers["user-agent"] ?? null,
    });
    setSessionCookie(request, reply, session.sessionId, ttlMs);
    return session.expiresAt;
  };

  app.get("/auth/state", async (request, reply) => {
    const setup = await webSessions.setupState();
    const instance = await services.settings.get("instance");
    const dashboard = await dashboardSettings();
    const auth = request.auth;
    /** @type {{ expiresAt: number } | null} */
    let session = null;
    if (auth?.via === "web") {
      const sessionId = /** @type {string} */ (sessionIdOf(request));
      const ttlMs = await sessionTtlMs();
      const current = await webSessions.verify(sessionId, { ttlMs });
      if (current) {
        session = { expiresAt: current.expiresAt };
        setSessionCookie(request, reply, sessionId, current.expiresAt - clock.now());
      }
    }
    reply.header("cache-control", "no-store");
    return {
      setup: { completed: setup.completed, codeActive: setup.codeActive },
      authenticated: Boolean(auth && auth.role !== "node"),
      user: auth
        ? { actor: auth.actor, via: auth.via, role: auth.role, credentialId: auth.credentialId ?? null }
        : null,
      session,
      instance: { name: instance.name, rpName: dashboard.rpName },
    };
  });

  app.post("/auth/setup/check", { config: SECRET_LIMIT }, async (request) => {
    const body = validate(z.strictObject({ code }), request.body, "body");
    await checkSetupCode(request, body.code);
    const state = await webSessions.setupState();
    return { ok: true, expiresAt: state.codeExpiresAt };
  });

  app.post("/auth/invites/check", { config: SECRET_LIMIT }, async (request) => {
    const body = validate(z.strictObject({ code }), request.body, "body");
    const invite = await webSessions.checkInvite(body.code);
    if (!invite) throw notFound("this invite link is invalid or has expired: ask for a new one");
    return invite;
  });

  app.post("/auth/register/options", { config: PUBLIC_LIMIT }, async (request) => {
    const body = validate(registerOptionsBody, request.body, "body");
    const dashboard = await dashboardSettings();
    const relyingParty = resolveRelyingParty(request, dashboard);
    const setup = await webSessions.setupState();

    /** @type {'setup' | 'invite' | 'session'} */
    let purpose;
    let secret = null;
    let passkeyLabel = body.label ?? null;
    if (body.setupCode !== undefined) {
      if (setup.completed) throw conflict("setup is already complete: sign in, or use an invite link");
      await checkSetupCode(request, body.setupCode);
      purpose = "setup";
      secret = body.setupCode;
    } else if (body.invite !== undefined) {
      const invite = await webSessions.checkInvite(body.invite);
      if (!invite) throw unauthenticated("this invite link is invalid or has expired: ask for a new one");
      purpose = "invite";
      secret = body.invite;
      passkeyLabel ??= invite.label;
    } else if (request.auth?.role === "admin") {
      purpose = "session";
    } else {
      throw unauthenticated(
        setup.completed ? "sign in first, or use an invite link" : "enter the setup code to register the first passkey",
      );
    }
    passkeyLabel ??= "passkey";

    const instance = await services.settings.get("instance");
    const existing = await webSessions.listCredentials();
    const options = await generateRegistrationOptions({
      rpName: dashboard.rpName,
      rpID: relyingParty.rpId,
      userName: `${passkeyLabel} @ ${instance.name}`,
      userDisplayName: passkeyLabel,
      userID: new Uint8Array(randomBytes(16)),
      attestationType: "none",
      timeout: CEREMONY_TIMEOUT_MS,
      excludeCredentials: existing.map((credential) => ({ id: credential.id, transports: credential.transports })),
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    });
    const ceremonyId = await ceremonies.begin({
      kind: "register",
      challenge: options.challenge,
      rpId: relyingParty.rpId,
      origins: relyingParty.origins,
      purpose,
      secret,
      label: passkeyLabel,
    });
    return { ceremonyId, options };
  });

  app.post("/auth/register/verify", { config: PUBLIC_LIMIT }, async (request, reply) => {
    const body = validate(ceremonyBody, request.body, "body");
    const dashboard = await dashboardSettings();
    resolveRelyingParty(request, dashboard);
    const ceremony = await ceremonies.take(body.ceremonyId, "register");
    if (!ceremony) throw invalid("this registration expired or was already used: start again");

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: /** @type {RegistrationResponseJSON} */ (/** @type {unknown} */ (body.response)),
        expectedChallenge: ceremony.challenge,
        expectedOrigin: ceremony.origins,
        expectedRPID: ceremony.rpId,
        requireUserVerification: true,
      });
    } catch (error) {
      request.log.info({ err: error }, "passkey registration rejected");
      throw invalid(`the passkey could not be verified: ${/** @type {Error} */ (error).message}`);
    }
    if (!verification.verified) throw invalid("the passkey could not be verified");
    const { credential, aaguid } = verification.registrationInfo;
    const known = await webSessions.getCredential(credential.id);
    if (known) throw conflict("this passkey is already registered");

    const passkeyLabel = ceremony.label ?? "passkey";
    if (ceremony.purpose === "setup") {
      const state = await webSessions.setupState();
      if (state.completed) throw conflict("setup was completed meanwhile: sign in instead");
      const stillValid = await webSessions.verifySetupCode(/** @type {string} */ (ceremony.secret));
      if (!stillValid) throw unauthenticated("the setup code expired: get a new one with `vespiary setup-code`");
    } else if (ceremony.purpose === "invite") {
      const consumed = await webSessions.consumeInvite(/** @type {string} */ (ceremony.secret));
      if (!consumed) throw unauthenticated("this invite link was used meanwhile or has expired");
    } else if (request.auth?.role !== "admin") {
      throw unauthenticated("your session ended: sign in again to add a passkey");
    }

    const transports = Array.isArray(body.response.response.transports)
      ? body.response.response.transports.filter((item) => typeof item === "string")
      : (credential.transports ?? []);
    const added = await webSessions.addCredential({
      id: credential.id,
      userLabel: passkeyLabel,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports,
      aaguid: aaguid === "00000000-0000-0000-0000-000000000000" ? null : aaguid,
    });
    if (ceremony.purpose === "setup") {
      await webSessions.completeSetup();
      setupThrottle.reset();
      log.info({ passkey: passkeyLabel }, "first passkey registered: setup is closed");
    }
    const actor = request.auth?.role === "admin" ? request.auth.actor : `passkey:${passkeyLabel}`;
    await services.audit.record({
      actor,
      via: request.auth?.via ?? "web",
      action: "auth.passkey.add",
      target: added.id,
      data: { label: passkeyLabel, purpose: ceremony.purpose },
    });

    const signIn = ceremony.purpose !== "session" || request.auth?.via !== "web";
    let expiresAt = null;
    if (signIn) expiresAt = await startSession(request, reply, added.id);
    reply.status(201);
    return { passkey: toPasskey(added, added.id), signedIn: signIn, expiresAt };
  });

  app.post("/auth/login/options", { config: PUBLIC_LIMIT }, async (request) => {
    const dashboard = await dashboardSettings();
    const relyingParty = resolveRelyingParty(request, dashboard);
    const options = await generateAuthenticationOptions({
      rpID: relyingParty.rpId,
      userVerification: "required",
      timeout: CEREMONY_TIMEOUT_MS,
    });
    const ceremonyId = await ceremonies.begin({
      kind: "login",
      challenge: options.challenge,
      rpId: relyingParty.rpId,
      origins: relyingParty.origins,
      purpose: null,
      secret: null,
      label: null,
    });
    return { ceremonyId, options };
  });

  app.post("/auth/login/verify", { config: PUBLIC_LIMIT }, async (request, reply) => {
    const body = validate(ceremonyBody, request.body, "body");
    const dashboard = await dashboardSettings();
    resolveRelyingParty(request, dashboard);
    const ceremony = await ceremonies.take(body.ceremonyId, "login");
    if (!ceremony) throw invalid("this sign-in expired or was already used: try again");
    const stored = await webSessions.getCredential(body.response.id);
    if (!stored) throw unauthenticated("this passkey is not registered here");

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: /** @type {AuthenticationResponseJSON} */ (/** @type {unknown} */ (body.response)),
        expectedChallenge: ceremony.challenge,
        expectedOrigin: ceremony.origins,
        expectedRPID: ceremony.rpId,
        credential: {
          id: stored.id,
          publicKey: new Uint8Array(stored.publicKey),
          counter: stored.counter,
          transports: /** @type {any} */ (stored.transports),
        },
        requireUserVerification: true,
      });
    } catch (error) {
      request.log.info({ err: error, credentialId: stored.id }, "passkey sign-in rejected");
      throw unauthenticated("the passkey could not be verified");
    }
    if (!verification.verified) throw unauthenticated("the passkey could not be verified");
    await webSessions.touchCredential(stored.id, verification.authenticationInfo.newCounter);
    const expiresAt = await startSession(request, reply, stored.id);
    await services.audit.record({
      actor: `passkey:${stored.userLabel}`,
      via: "web",
      action: "auth.login",
      target: stored.id,
      data: { ip: request.ip ?? null },
    });
    return { signedIn: true, expiresAt, passkey: { id: stored.id, label: stored.userLabel } };
  });

  app.post("/auth/logout", async (request, reply) => {
    const sessionId = sessionIdOf(request);
    if (sessionId) await webSessions.revoke(sessionId);
    if (request.auth?.via === "web") {
      await services.audit.record({
        actor: request.auth.actor,
        via: "web",
        action: "auth.logout",
        target: request.auth.credentialId ?? null,
        data: {},
      });
    }
    clearSessionCookies(request, reply);
    reply.status(204);
  });

  app.post("/auth/setup-code", { preHandler: requireAdmin() }, async (request, reply) => {
    const created = await webSessions.createSetupCode();
    if (!created) throw conflict("setup is already complete: add passkeys with `vespiary auth invite` instead");
    setupThrottle.reset();
    await audit(services, request, "auth.setup-code", null, { expiresAt: created.expiresAt });
    reply.header("cache-control", "no-store");
    reply.status(201);
    return created;
  });

  app.get("/auth/passkeys", { preHandler: requireAdmin() }, async (request) => {
    const credentials = await webSessions.listCredentials();
    return { passkeys: credentials.map((credential) => toPasskey(credential, request.auth?.credentialId)) };
  });

  app.delete("/auth/passkeys/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(passkeyParams, request.params, "params");
    const auth = authOf(request);
    const credential = await webSessions.getCredential(id);
    if (!credential) throw notFound(`passkey ${id} not found`);
    if (auth.via === "web") {
      const all = await webSessions.listCredentials();
      if (all.length === 1) {
        throw conflict("this is the last passkey: add another one first, or remove it with `vespiary auth revoke`");
      }
    }
    await webSessions.removeCredential(id);
    await audit(services, request, "auth.passkey.remove", id, { label: credential.userLabel });
    if (auth.via === "web" && auth.credentialId === id) clearSessionCookies(request, reply);
    reply.status(204);
  });

  app.get("/auth/sessions", { preHandler: requireAdmin() }, async (request) => {
    const sessions = await webSessions.list();
    return {
      sessions: sessions.map((session) => ({
        id: session.idHash,
        label: session.userLabel,
        credentialId: session.credentialId,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        lastSeenAt: session.lastSeenAt,
        ip: session.ip,
        userAgent: session.userAgent,
        current: session.idHash === request.auth?.sessionHash,
      })),
    };
  });

  app.delete("/auth/sessions/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(sessionParams, request.params, "params");
    const removed = await webSessions.revokeByHash(id);
    if (!removed) throw notFound("session not found or already ended");
    await audit(services, request, "auth.session.revoke", id.slice(0, 16));
    if (request.auth?.sessionHash === id) clearSessionCookies(request, reply);
    reply.status(204);
  });

  app.post("/auth/sessions/revoke-all", { preHandler: requireAdmin() }, async (request, reply) => {
    const revoked = await webSessions.revokeAll();
    await audit(services, request, "auth.session.revoke-all", null, { revoked });
    if (request.auth?.via === "web") clearSessionCookies(request, reply);
    return { revoked };
  });

  app.get("/auth/invites", { preHandler: requireAdmin() }, async () => {
    const invites = await webSessions.listInvites();
    return { invites };
  });

  app.delete("/auth/invites/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(z.strictObject({ id: z.string().regex(/^[0-9a-f]{16}$/) }), request.params, "params");
    const removed = await webSessions.revokeInvite(id);
    if (!removed) throw notFound(`no open invite ${id}`);
    await audit(services, request, "auth.invite.revoke", id);
    return { id, revoked: true };
  });

  app.post("/auth/invites", { preHandler: requireAdmin() }, async (request, reply) => {
    const body = validate(
      z.strictObject({ label, ttlHours: z.number().int().min(1).max(720).default(24) }),
      request.body,
      "body",
    );
    const invite = await webSessions.createInvite({ label: body.label, ttlMs: body.ttlHours * 3_600_000 });
    const instance = await services.settings.get("instance");
    const dashboard = await dashboardSettings();
    const base = dashboardBaseUrl(request, instance, dashboard, config.listen.port);
    await audit(services, request, "auth.invite.create", null, { label: invite.label, ttlHours: body.ttlHours });
    reply.header("cache-control", "no-store");
    reply.status(201);
    return { ...invite, url: `${base}/#/invite/${invite.code}` };
  });
}
