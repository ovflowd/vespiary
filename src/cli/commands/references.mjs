import { choice, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readValueArg } from '../input.mjs';

/** @import {Command} from 'commander' */
/** @import {Io} from '../types.d.ts' */

/**
 * Resolve and search the same reference directory as the dashboard.
 * @param {Io} io - CLI streams
 * @param {Command} program - Root command
 */
export const registerReferenceCommands = (io, program) => {
  const references = program
    .command('references')
    .description('forge issues, pull requests and people');
  const resolve = references
    .command('resolve')
    .argument('<ref>', 'reference or web URL')
    .option('-p, --project <name>', 'project for bare issue numbers')
    .description('resolve a forge reference or mention profile');
  bind(io, clientOptions(resolve), async (ctx, ref) => {
    const client = await ctx.client();
    const response = await client.get('/references/resolve', {
      ref,
      project: ctx.opts.project,
    });
    ctx.out.result(response, ({ item }) => {
      if (item) {
        ctx.out.line(`${item.title}  ${item.url}`);
      }
    });
  });
  const search = references
    .command('search')
    .argument('[query]', 'query (default: recent references)')
    .option('-p, --project <name>', 'restrict forge results to one project')
    .option('--repo <path>', 'repository path')
    .option(
      '--kind <kind>',
      'reference type',
      choice(['issue', 'pull', 'person'], 'kind')
    )
    .description('search issues, pull requests and people');
  bind(io, clientOptions(search), async (ctx, q = '') => {
    const client = await ctx.client();
    const response = await client.get('/references/search', {
      q,
      project: ctx.opts.project,
      repo: ctx.opts.repo,
      kind: ctx.opts.kind,
    });
    ctx.out.result(response, ({ items }) => {
      for (const item of items) {
        ctx.out.line(`${item.title}  ${item.url}`);
      }
    });
  });
};

/**
 * Read or contribute to a job's discussion.
 * @param {Io} io - CLI streams
 * @param {Command} jobs - Jobs command
 */
export const registerJobDiscussion = (io, jobs) => {
  const list = jobs
    .command('comments')
    .argument('<id>', 'job ID')
    .option('--before <id>', 'older page')
    .description('read job comments');
  bind(io, clientOptions(list), async (ctx, id) => {
    const client = await ctx.client();
    const response = await client.get(`/jobs/${enc(id)}/comments`, {
      before: ctx.opts.before,
    });
    ctx.out.result(response, ({ comments }) => {
      for (const comment of comments) {
        ctx.out.line(`${comment.author}  ${comment.text}`);
      }
    });
  });
  const add = jobs
    .command('comment')
    .argument('<id>', 'job ID')
    .argument('[text]', 'comment, - or @file')
    .description('post a job comment');
  bind(io, clientOptions(add), async (ctx, id, input = '-') => {
    const text = await readValueArg(ctx.io, input);
    const client = await ctx.client();
    const response = await client.post(`/jobs/${enc(id)}/comments`, { text });
    ctx.out.result(response, () => ctx.out.success('Comment posted.'));
  });
};
