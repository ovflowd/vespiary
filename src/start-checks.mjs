import { deployedProblems, RECOVERY } from '#security/deployed-hooks.mjs';

/** @import { ModuleContext } from './types.d.ts' */

/**
 * Logs a problem found at start and raises an alert about this node, which
 * ends when the next start no longer finds it.
 *
 * @param {ModuleContext} ctx - Daemon services
 * @param {string} kind - The alert's kind
 * @param {string} text - What is wrong and what to do
 */
const report = async ({ services, log, nodeId }, kind, text) => {
  log.error(text);
  await services.eventsLog.append('alert', {
    subject: { kind: 'node', id: nodeId },
    data: { level: 'error', kind, text },
  });
};

/**
 * Finds hooks that need repair, and a master key that does not open every
 * stored secret, as after restoring only the database: credentials entered
 * meanwhile are lost once the original key is back.
 *
 * @param {ModuleContext} ctx - Daemon services
 */
export const checkStart = async ctx => {
  const { paths, config, services } = ctx;
  const problems = await deployedProblems(
    paths.home,
    null,
    config.executor.agentUser
  );
  for (const problem of problems) {
    await report(ctx, 'hooks', [problem, RECOVERY].join(' '));
  }

  const opens = await services.secrets.opens();
  if (!opens) {
    const { masterKey } = config;
    const place = 'file' in masterKey ? masterKey.file : masterKey.env;
    await report(
      ctx,
      'master_key',
      `This master key does not open every stored secret. Put the original key back at ${place} and restart. If it is lost or already there, enter the credentials that stopped working again.`
    );
  }
};
