import { requireAdmin } from '#api/auth/guard.mjs';
import { invalid } from '#core/errors.mjs';

import { DETECT_REFRESH_FLOOR_MS } from './constants.mjs';
import { probeGrok } from './grok/probes.mjs';
/** @import {FastifyInstance} from 'fastify' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Settings} from '#config/types.d.ts' */
/** @import {Account} from '#services/types.d.ts' */
/** @import {ProviderAdapter,Detector,ProviderStatus} from './types.d.ts' */
/**
 * @param {FastifyInstance} app - API
 * @param {ModuleContext} ctx - Daemon
 */
export const registerGrokProbe = (app, ctx) => {
  app.post(
    '/providers/grok/probe',
    { preHandler: requireAdmin() },
    async () => {
      const providers = await ctx.services.settings.get('providers');
      const settings = providers.grok;
      if (!settings.enabled || settings.via === 'opencode') {
        throw invalid('Grok Build is disabled');
      }
      const { accounts } = ctx.services;
      const free = await accounts.candidates('grok');
      const account = free[0];
      if (account && account.authKind !== 'api_key') {
        return { result: 'auth' };
      }
      let key = settings.env.XAI_API_KEY;
      if (account) {
        const secret = await accounts.credential(account.id);
        if (!secret) {
          return { result: 'auth' };
        }
        key = secret;
      }
      if (!key) {
        return { result: 'auth' };
      }
      const result = await probeGrok(
        { PATH: process.env.PATH, XAI_API_KEY: key },
        settings.command
      );
      if (result !== 'limit') {
        await accounts.verifyRun(
          'grok',
          account?.id ?? null,
          result === 'success'
        );
      }
      return { result };
    }
  );
};
/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Detector} detector - Node detector
 */
export const providerStatus = (ctx, detector) => {
  /**
   * Detects a provider and its login with this node's enabled accounts.
   *
   * @param {ProviderAdapter} adapter - The provider
   * @param {Settings} all - Every settings section
   * @param
   * {{ accounts: Account[], force: boolean, admin: boolean }}
   * opts - The accounts, whether to skip the cache and whether an admin asks
   * @returns {Promise<ProviderStatus>} The detection and the login
   */
  const statusOf = async (adapter, all, { accounts, force, admin }) => {
    const status = await detector.status(adapter.id, all.providers, {
      accounts,
      home: ctx.paths.home,
      force,
      // A refresh runs the CLI in every login account's home, so only an
      // admin may set that off at will.
      refreshFloorMs: admin ? 0 : DETECT_REFRESH_FLOOR_MS,
    });

    const account = accounts.find(a => a.id === status.login.account?.id);
    const verified = await ctx.services.accounts.verified(
      adapter.id,
      account,
      all.swarm.verificationHours
    );
    if (
      status.login.authenticated === undefined &&
      verified &&
      account?.secret.set
    ) {
      return {
        ...status,
        login: { ...status.login, authenticated: true },
        detected: { ...status.detected, authenticated: true },
      };
    }
    return status;
  };

  return statusOf;
};
