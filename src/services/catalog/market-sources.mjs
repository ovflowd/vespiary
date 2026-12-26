import { z } from 'zod';

import { invalid } from '#core/errors.mjs';

import bundle from './bundled-skills.json' with { type: 'json' };
import { inspectIndex, refresh } from './hub-index.mjs';

/**
 * Verify the shipped snapshot exactly like a remote publication.
 * @returns {ReturnType<typeof inspectIndex>} The verified entries of the
 * bundled publication.
 */
export const bundledSkills = () =>
  inspectIndex(
    {
      name: 'vespiary',
      url: 'offline',
      key: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAKFQKmePV4imqC6UV6H1cpKKeVapRjxn1NvDQRi0T6Qc=\n-----END PUBLIC KEY-----',
    },
    JSON.stringify(bundle)
  );

const publication = z.object({
  server: z.object({
    name: z.string().min(1).max(255),
    description: z.string().max(2048),
    version: z.string().max(100),
    remotes: z
      .array(z.object({ type: z.string(), url: z.string().max(2048) }))
      .optional(),
    packages: z
      .array(
        z.object({
          identifier: z.string().max(255),
          registryType: z.string().max(50),
        })
      )
      .optional(),
  }),
});

/** Directory metadata must never become an approved launch command.
 * @param {Record<string,boolean>} [sources] - Owner preferences
 * @returns {Promise<z.infer<typeof publication>['server'][]>} The well-formed
 * servers of the first registry page.
 */
export async function registryPage(sources) {
  if (sources?.registry === false) {
    throw invalid('Registry disabled');
  }
  const text = await refresh({
    name: 'registry',
    url: 'https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&limit=50',
  });
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('Invalid MCP Registry response');
  }
  const page = z
    .object({ servers: z.array(z.unknown()).max(50) })
    .safeParse(value);
  if (!page.success) {
    throw invalid('Invalid MCP Registry response');
  }
  return page.data.servers.flatMap(row => {
    const result = publication.safeParse(row);
    return result.success ? [result.data.server] : [];
  });
}
