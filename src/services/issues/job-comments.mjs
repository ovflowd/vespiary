import { newId } from '#core/ids.mjs';
import { scrubText } from '#core/scrub.mjs';

import { scrubActor } from '../logs/redaction.mjs';

/** @import {Job, ServiceDeps} from '../types.d.ts' */

/**
 * Paginate job discussion in reverse chronological order.
 * @param {ServiceDeps} deps - Job store
 * @returns {{ list: (job: Job, before?: string) => Promise<{ id: any, author:
 * any, text: any, createdAt: number }[]>, add: (job: Job, author: string, text:
 * string) => Promise<{ id: string, author: string, text: string, createdAt:
 * number }> }} Job discussion operations.
 */
export const createJobComments = ({ store, tx, clock }) => ({
  /**
   * Read recent comments for an already authorized job.
   * @param {Job} job - Job to read
   * @param {string} [before] - Pagination cursor
   * @returns {Promise<{ id: any, author: any, text: any, createdAt: number
   * }[]>} Up to 50 comments, newest first.
   */
  async list(job, before) {
    const rows = before
      ? store.all(
          'SELECT id, author, text, created_at FROM job_comments WHERE job_id = ? AND id < ? ORDER BY id DESC LIMIT 50',
          [job.id, before]
        )
      : store.all(
          'SELECT id, author, text, created_at FROM job_comments WHERE job_id = ? ORDER BY id DESC LIMIT 50',
          [job.id]
        );
    const found = await rows;
    return found.map(row => ({
      id: row.id,
      author: row.author,
      text: row.text,
      createdAt: Number(row.created_at),
    }));
  },

  /**
   * Save a message, scrub credentials and publish a scoped refresh event.
   * @param {Job} job - Authorized job
   * @param {string} author - Verified actor
   * @param {string} text - Message body
   * @returns {Promise<{ id: string, author: string, text: string, createdAt:
   * number }>} The comment as stored.
   */
  async add(job, author, text) {
    const createdAt = clock.now();
    const id = newId('jc', createdAt);
    const comment = {
      id,
      author: scrubActor(author).slice(0, 200),
      text: scrubText(text, 6000),
      createdAt,
    };
    await tx.run(async () => {
      await store.run(
        'INSERT INTO job_comments (id, job_id, author, text, created_at) VALUES (?, ?, ?, ?, ?)',
        [id, job.id, comment.author, comment.text, createdAt]
      );
      await tx.append(
        'job.updated',
        { kind: 'job', id: job.id },
        { jobIds: [job.id], projectIds: [job.projectId], to: 'comments' }
      );
    });
    return comment;
  },
});
