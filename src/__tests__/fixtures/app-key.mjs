import { generateKeyPairSync } from 'node:crypto';

/**
 * A fresh private key for a Git host application.
 *
 * @returns {string} The PKCS #8 PEM
 */
export const appKey = () =>
  generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
