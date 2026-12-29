import { hash } from 'node:crypto';

/** @import { Project } from '#services/types.d.ts' */

/** Identify the setup selected for a review without storing its command.
 * @param {Pick<Project, 'setupCommand'|'reviewInstall'>} project - Review project
 * @returns {string} Setup fingerprint */
export const reviewSetup = ({ setupCommand, reviewInstall }) =>
  hash('sha256', JSON.stringify([setupCommand, reviewInstall]), 'hex');
