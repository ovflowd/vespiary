import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

/** @import { IncomingMessage, ServerResponse } from 'node:http' */

/**
 * @typedef {object} FakeRunner
 * @property {number} id - Its id
 * @property {string} name - Its name
 * @property {string} status - `online` or `offline`
 * @property {boolean} busy - Whether it runs a job
 * @property {{ name: string }[]} labels - Its labels
 * @property {string} scope - The API path it was registered under
 */

/**
 * @typedef {object} ForcedAnswer
 * @property {RegExp} match - `METHOD path` it applies to
 * @property {number} status - The status
 * @property {Record<string, string>} [headers] - Its headers
 * @property {unknown} [body] - Its body
 * @property {number} [times] - How often, once by default
 */

/**
 * @typedef {object} RouteInput
 * @property {string} scope - The scope path
 * @property {string} rest - The path after `/actions/runners`
 * @property {URL} url - The URL
 * @property {any} body - The body
 * @property {IncomingMessage} request - The request
 * @property {ServerResponse} response - The response
 */

/**
 * Reads a request body as JSON.
 *
 * @param {IncomingMessage} request - The request
 * @returns {Promise<any>} The body, or null
 */
const readBody = async request => {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString('utf8');

  return text ? JSON.parse(text) : null;
};

/**
 * Sends JSON.
 *
 * @param {ServerResponse} response - The response
 * @param {number} status - The status
 * @param {unknown} [body] - The body
 * @param {Record<string, string>} [headers] - Extra headers
 * @returns {void}
 */
const send = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    'content-type': 'application/json',
    ...headers,
  });
  response.end(body === undefined ? '' : JSON.stringify(body));
};

/**
 * A fake GitHub REST API for the runner endpoints Vespiary uses: App
 * installation tokens, runner groups, repository visibility, the fork pull
 * request setting, JIT configs, registration tokens, the runner list with
 * ETags, deletes that refuse busy runners, downloads and deprecations. Tests
 * force answers (403, 429, 422) and read every call. The fake runner
 * reports its state through `/_fake/runners/<id>`.
 *
 * @returns {Promise<ReturnType<typeof fakeGithubState> & { url: string,
 * close(): Promise<void> }>} The fake
 */
export const startFakeGithub = async () => {
  const state = fakeGithubState();
  /**
   * Handles a request, answering 500 when the fake itself fails.
   *
   * @param {IncomingMessage} request - The request
   * @param {ServerResponse} response - The response
   * @returns {Promise<void>}
   */
  const handle = async (request, response) => {
    try {
      await state.handle(request, response);
    } catch (error) {
      send(response, 500, { message: String(error) });
    }
  };
  const server = createServer((request, response) => {
    void handle(request, response);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  state.baseUrl = url;

  return Object.assign(state, {
    url,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  });
};

/**
 * The fake's state and request handler.
 *
 * @returns {{ baseUrl: string;
 * runners: Map<number, FakeRunner>;
 * nextId: number;
 * groups: { id: number;
 * name: string;
 * allows_public_repositories: boolean;
 * }[];
 * repos: Record<string, { private: boolean;
 * visibility: string;
 * }>;
 * forkPrs: boolean;
 * deleteBusy: boolean;
 * forced: ForcedAnswer[];
 * calls: { method: string;
 * path: string;
 * auth: string | null;
 * }[];
 * jitBodies: {name: string, runner_group_id: number, work_folder: string,
 * labels: string[]}[];
 * jitConfigs: string[];
 * downloads: {os: string, architecture: string, download_url: string,
 * filename: string, sha256_checksum?: string}[];
 * archive: Buffer;
 * deprecatesAt: number | null;
 * installationTokens: number;
 * force(answer: ForcedAnswer): void;
 * count(match: RegExp): number;
 * handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
 * route({ method, path, url, body, request, response }: { method: string;
 * path: string;
 * url: URL;
 * body: ReturnType<typeof JSON.parse>;
 * request: IncomingMessage;
 * response: ServerResponse;
 * }): void;
 * runnerRoutes({ method, path, url, body, request, response }: { method:
 * string;
 * path: string;
 * url: URL;
 * body: ReturnType<typeof JSON.parse>;
 * request: IncomingMessage;
 * response: ServerResponse;
 * }): void;
 * mint({ scope, body, response }: RouteInput): void;
 * registrationToken({ response }: RouteInput): void;
 * list({ scope, url, request, response }: RouteInput): void;
 * remove({ rest, response }: RouteInput): void;
 * listDownloads({ response }: RouteInput): void;
 * deprecation({ response }: RouteInput): void;
 * }}
 */
const fakeGithubState = () => {
  const self = {
    baseUrl: '',
    /** @type {Map<number, FakeRunner>} */
    runners: new Map(),
    nextId: 100,
    groups: [
      { id: 1, name: 'Default', allows_public_repositories: false },
      { id: 7, name: 'ci', allows_public_repositories: false },
    ],
    /** @type {Record<string, { private: boolean, visibility: string }>} */
    repos: {},
    forkPrs: false,
    deleteBusy: true,
    /** @type {ForcedAnswer[]} */
    forced: [],
    /** @type {{ method: string, path: string, auth: string | null }[]} */
    calls: [],
    /** @type {any[]} */
    jitBodies: [],
    /** @type {string[]} */
    jitConfigs: [],
    /** @type {any[]} */
    downloads: [],
    archive: /** @type {Buffer} */ (Buffer.alloc(0)),
    /** @type {number | null} */
    deprecatesAt: null,
    installationTokens: 0,

    /**
     * Answers the next matching requests with a forced answer.
     *
     * @param {ForcedAnswer} answer - The answer
     * @returns {void}
     */
    force(answer) {
      self.forced.push({ times: 1, ...answer });
    },

    /**
     * The calls whose `METHOD path` matches.
     *
     * @param {RegExp} match - The pattern
     * @returns {number} How many
     */
    count(match) {
      return self.calls.filter(call =>
        match.test(`${call.method} ${call.path}`)
      ).length;
    },

    /**
     * Handles one request.
     *
     * @param {IncomingMessage} request - The request
     * @param {ServerResponse} response - The response
     * @returns {Promise<void>}
     */
    async handle(request, response) {
      const method = request.method ?? 'GET';
      const url = new URL(request.url ?? '/', 'http://fake');
      const path = url.pathname;
      const body = await readBody(request);

      if (!path.startsWith('/_fake/') && path !== '/download/runner.tar.gz') {
        self.calls.push({
          method,
          path: `${path}${url.search}`,
          auth: request.headers.authorization ?? null,
        });
      }

      const forced = self.forced.find(
        item => (item.times ?? 0) > 0 && item.match.test(`${method} ${path}`)
      );

      if (forced) {
        forced.times = (forced.times ?? 1) - 1;
        send(response, forced.status, forced.body ?? {}, forced.headers);

        return;
      }

      self.route({ method, path, url, body, request, response });
    },

    /**
     * Routes one request after forced answers.
     *
     * @param {{ method: string, path: string, url: URL, body: any,
     * request: IncomingMessage, response: ServerResponse }} input - The
     * request
     * @returns {void}
     */
    route({ method, path, url, body, request, response }) {
      let match;

      if (method === 'GET' && path === '/') {
        send(response, 200, {});
      } else if ((match = /^\/_fake\/runners\/(\d+)$/.exec(path))) {
        const runner = self.runners.get(Number(match[1]));

        if (method === 'DELETE') {
          self.runners.delete(Number(match[1]));
        } else if (runner) {
          Object.assign(runner, body);
        }

        send(response, 204);
      } else if (path === '/download/runner.tar.gz') {
        response.writeHead(200, { 'content-type': 'application/gzip' });
        response.end(self.archive);
      } else if (/^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
        self.installationTokens += 1;
        send(response, 201, {
          token: `ghs_fakeinstallationtoken${self.installationTokens}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      } else if (path.endsWith('/installation')) {
        send(response, 200, { id: 4242 });
      } else if ((match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path))) {
        const repo = self.repos[`${match[1]}/${match[2]}`];

        send(response, repo ? 200 : 404, repo ?? { message: 'Not Found' });
      } else if (path.endsWith('/actions/runner-groups')) {
        send(response, 200, {
          total_count: self.groups.length,
          runner_groups: self.groups,
        });
      } else if (path.endsWith('/fork-pr-workflows-private-repos')) {
        send(response, 200, {
          run_workflows_from_fork_pull_requests: self.forkPrs,
        });
      } else {
        self.runnerRoutes({ method, path, url, body, request, response });
      }
    },

    /**
     * The `.../actions/runners...` endpoints.
     *
     * @param {{ method: string, path: string, url: URL, body: any,
     * request: IncomingMessage, response: ServerResponse }} input - The
     * request
     * @returns {void}
     */
    runnerRoutes({ method, path, url, body, request, response }) {
      const match =
        /^(\/(?:orgs\/[^/]+|repos\/[^/]+\/[^/]+))\/actions\/runners(.*)$/.exec(
          path
        );

      if (!match) {
        send(response, 404, { message: 'Not Found' });

        return;
      }

      const [, scope = '', rest = ''] = match;

      const handler = [
        ['POST', /^\/generate-jitconfig$/, self.mint],
        ['POST', /^\/registration-token$/, self.registrationToken],
        ['GET', /^$/, self.list],
        ['DELETE', /^\/\d+$/, self.remove],
        ['GET', /^\/downloads$/, self.listDownloads],
        ['GET', /^\/deprecations\//, self.deprecation],
      ].find(
        ([verb, pattern]) =>
          verb === method && /** @type {RegExp} */ (pattern).test(rest)
      )?.[2];

      if (typeof handler === 'function') {
        handler({ scope, rest, url, body, request, response });
      } else {
        send(response, 404, { message: 'Not Found' });
      }
    },

    /**
     * POST generate-jitconfig: a runner and its encoded config.
     *
     * @param {RouteInput} input - The request
     * @returns {void}
     */
    mint({ scope, body, response }) {
      const id = self.nextId++;
      const runner = {
        id,
        name: body.name,
        status: 'offline',
        busy: false,
        labels: body.labels.map((/** @type {string} */ name) => ({ name })),
        scope,
      };
      const encoded = Buffer.from(
        JSON.stringify({ runnerId: id, name: body.name, api: self.baseUrl })
      ).toString('base64');

      self.runners.set(id, runner);
      self.jitBodies.push(body);
      self.jitConfigs.push(encoded);
      send(response, 201, { runner, encoded_jit_config: encoded });
    },

    /**
     * POST registration-token.
     *
     * @param {RouteInput} input - The request
     * @returns {void}
     */
    registrationToken({ response }) {
      send(response, 201, { token: 'AREGISTRATIONTOKENFAKE0001' });
    },

    /**
     * GET the runners of a scope, with an ETag.
     *
     * @param {RouteInput} input - The request
     * @returns {void}
     */
    list({ scope, url, request, response }) {
      const runners = [...self.runners.values()].filter(
        runner => runner.scope === scope
      );
      const page = Number(url.searchParams.get('page') ?? 1);
      const size = Number(url.searchParams.get('per_page') ?? 30);
      const list = runners.slice((page - 1) * size, page * size);
      const etag = `"${createHash('sha1').update(JSON.stringify(list)).digest('hex')}"`;

      if (request.headers['if-none-match'] === etag) {
        send(response, 304, undefined, { etag });

        return;
      }

      send(
        response,
        200,
        { total_count: runners.length, runners: list },
        { etag }
      );
    },

    /**
     * DELETE a runner: 422 while busy, as GitHub may answer.
     *
     * @param {RouteInput} input - The request
     * @returns {void}
     */
    remove({ rest, response }) {
      const runner = self.runners.get(Number(rest.slice(1)));

      if (!runner) {
        send(response, 404, { message: 'Not Found' });
      } else if (runner.busy && self.deleteBusy) {
        send(response, 422, { message: 'Job still running' });
      } else {
        self.runners.delete(runner.id);
        send(response, 204);
      }
    },

    /**
     * GET downloads.
     *
     * @param {RouteInput} input - The request
     * @returns {void}
     */
    listDownloads({ response }) {
      send(response, 200, self.downloads);
    },

    /**
     * GET a version's end-of-life dates.
     *
     * @param {RouteInput} input - The request
     * @returns {void}
     */
    deprecation({ response }) {
      if (self.deprecatesAt === null) {
        send(response, 404, { message: 'Not Found' });

        return;
      }

      const at = new Date(self.deprecatesAt).toISOString();

      send(response, 200, {
        registration_deprecates_at: at,
        runtime_deprecates_at: at,
      });
    },
  };

  return self;
};
