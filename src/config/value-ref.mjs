import { readFile } from 'node:fs/promises';

import { invalid } from '#core/errors.mjs';

/**
 * Resolves `env:NAME` and `file:/path` indirections, used for secrets in
 * config.yaml and seed data; any other string is returned unchanged.
 *
 * @param {string} value - A literal, `env:NAME` or `file:/path`
 * @param {NodeJS.ProcessEnv} [env] - The environment `env:` reads
 * @returns {Promise<string>} The resolved value; a file loses one trailing
 * newline
 */
export const resolveValueRef = async (value, env = process.env) => {
  if (value.startsWith('env:')) {
    const name = value.slice('env:'.length);
    const resolved = env[name];

    if (resolved === undefined || resolved === '') {
      throw invalid(`environment variable ${name} is not set`);
    }

    return resolved;
  }

  if (!value.startsWith('file:')) {
    return value;
  }

  const path = value.slice('file:'.length);

  try {
    const text = await readFile(path, 'utf8');

    return text.replace(/\r?\n$/, '');
  } catch (error) {
    throw invalid(`cannot read ${path}`, undefined, error);
  }
};
