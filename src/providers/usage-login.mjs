import { hash } from 'node:crypto';

import { z } from 'zod';

import { parseState, stagedLogin } from './copilot/login.mjs';
import { readLogin } from './login-home.mjs';

const files = new Map([
  ['claude', '.credentials.json'],
  ['codex', 'auth.json'],
  ['grok', 'auth.json'],
]);
const token = z.string().trim().min(1);

/**
 * @param {string} version - Login file revision for in-flight checks
 * @param {string} [subject] - Stable provider identity across token rotations
 */
const identity = (version, subject) => ({
  generation: hash('sha256', JSON.stringify([subject, version])),
  subscription: subject ? hash('sha256', subject) : undefined,
});

/**
 * @param {string} home - Private account directory
 * @param {string} provider - Supported CLI
 * @returns {Promise<{generation:string,subscription?:string,access:string,headers?:Record<string,string>}>} Private usage credential
 */
export const usageLogin = async (home, provider) => {
  const file = files.get(provider) ?? 'config.json';
  const { text, version } = await readLogin(home, file);
  const state = parseState(text);
  if (provider === 'claude') {
    const data = z
      .object({
        accessToken: token,
        accountId: token.optional(),
        userId: token.optional(),
        sub: token.optional(),
      })
      .parse(state.claudeAiOauth);
    return {
      ...identity(version, data.accountId ?? data.userId ?? data.sub),
      access: data.accessToken,
    };
  }
  if (provider === 'codex') {
    const data = z
      .object({ access_token: token, account_id: token.optional() })
      .parse(state.tokens);
    return {
      ...identity(version, data.account_id),
      access: data.access_token,
      headers: data.account_id
        ? { 'ChatGPT-Account-Id': data.account_id }
        : undefined,
    };
  }
  if (provider === 'grok') {
    // Only the production CLI's own OAuth scope, never a custom issuer.
    const scope = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
    const data = z
      .object({
        key: token,
        auth_mode: z.literal('oidc'),
        user_id: token,
        principal_type: z
          .string()
          .nullish()
          .refine(value => value !== 'Team'),
      })
      .parse(state[scope]);
    return {
      ...identity(version, data.user_id),
      access: data.key,
      headers: { 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-userid': data.user_id },
    };
  }
  const {
    loggedInUsers: [user],
    authTokens,
  } = stagedLogin.parse(state);
  return {
    ...identity(version, user.login),
    access: authTokens[`${user.host}:${user.login}:github`]?.token ?? '',
  };
};
