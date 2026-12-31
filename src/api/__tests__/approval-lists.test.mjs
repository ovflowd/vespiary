import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { DECISION_KIND } from '#services/constants.mjs';
import { buildApi } from '#test/in-process-api.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { authOfSession, authOfToken } from '../auth/rights.mjs';
import { viewEach } from '../routes/approval-view.mjs';
import {
  addApproval,
  addCallers,
  addClient,
  addEveryKind,
  addEveryLanding,
  addJob,
  addLandings,
  addProject,
  EVERY_KIND,
  optionsOf,
  SIGNED_IN_CLIENT,
} from './fixtures/approval-lists.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { Auth } from '../types.d.ts' */
/** @import { Viewed } from '../routes/landing-view.mjs' */
/** @import { Api, Callers, Headers } from './fixtures/approval-lists.mjs' */

const ORIGIN = 'https://hive.example';
let address = 0;

/**
 * @param {Api} api - The API
 * @param {Headers | undefined} headers - Who asks
 * @param {string} path - Below `/api/v1`
 * @param {object} [payload] - What a POST sends
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const call = async (api, headers, path, payload) => {
  // Each from another address, to stay below the limit of requests.
  address += 1;
  const response = await api.server.app.inject({
    method: payload ? 'POST' : 'GET',
    url: `/api/v1${path}`,
    remoteAddress: `127.0.${(address >> 8) % 256}.${(address % 255) + 1}`,
    headers: {
      ...headers,
      origin: ORIGIN,
      ...(payload && { 'content-type': 'application/json' }),
    },
    ...(payload && { payload }),
  });

  return { status: response.statusCode, body: response.json() };
};

/**
 * @param {Api} api - The API
 * @param {Headers | undefined} headers - Who asks
 * @param {string} path - Below `/api/v1`
 * @returns {Promise<string[]>} The reads and transactions one request takes
 */
const queriesOf = async (api, headers, path) => {
  // What is read once per process is not of this request.
  await call(api, headers, path);
  /** @type {string[]} */
  const queries = [];
  const { store } = api;
  const { all, get, tx } = store;
  Object.assign(store, {
    /** @type {typeof all} */
    all: (sql, params) => {
      queries.push(sql);
      return all(sql, params);
    },
    /** @type {typeof get} */
    get: (sql, params) => {
      queries.push(sql);
      return get(sql, params);
    },
    /** @type {typeof tx} */
    tx: (fn, options) => {
      queries.push('BEGIN');
      return tx(fn, options);
    },
  });
  try {
    const { status } = await call(api, headers, path);
    assert.equal(status, 200, path);
  } finally {
    Object.assign(store, { all, get, tx });
  }

  return queries;
};

/**
 * @param {string} driver - The database
 * @returns {Promise<{ api: Api, callers: Callers }>} The API with everybody
 */
const prepare = async driver => {
  const api = await buildApi({ driver: /** @type {any} */ (driver) });
  await api.services.settings.update('dashboard', { origins: [ORIGIN] });
  for (const name of ['alpha', 'bravo']) {
    await addProject(api, name);
  }
  const callers = await addCallers(api);

  return { api, callers };
};

/**
 * @param {Api} api - The API
 * @param {Headers} headers - What a caller sends
 * @returns {Promise<Auth>} The caller, as their request is let in now
 */
const authOf = async ({ services }, { cookie, authorization }) => {
  if (authorization) {
    const token = await services.tokens.verify(authorization.slice(7));
    assert.ok(token);

    return authOfToken(token);
  }

  const session = await services.webSessions.verify(
    String(cookie?.split('=')[1]),
    { ttlMs: MINUTE_MS }
  );
  assert.ok(session);

  return authOfSession(session);
};

/** @typedef {Approval & Viewed & { may?: any }} Listed */

/**
 * @param {Api} api - The API
 * @param {Headers} headers - Who asks
 * @param {string} [state] - Only those in this state
 * @returns {Promise<Listed[]>} The approvals they are shown, none if they may
 * not even look
 */
const listedBy = async (api, headers, state = '&state=pending') => {
  const { body } = await call(api, headers, `/approvals?limit=1000${state}`);

  return body.approvals ?? [];
};

/**
 * Files one approval of every kind for each way to answer it, about a job and
 * about nothing, and one for each program that can have asked for it.
 *
 * @param {Api} api - The API
 * @param {string} job - The job
 * @param {Callers} callers - Some of them ask for what is dismissed, which no
 * token of theirs may do
 * @returns {Promise<{ ref: string, kind: string, act: string }[]>} What to
 * answer how
 */
const fileForAnswers = async (api, job, { people, tokens }) => {
  const wanted = [
    ...EVERY_KIND.flatMap(kind =>
      ['dismiss', 'deny', 'cancel'].map(act => ({ kind, act, detail: {} }))
    ),
    ...['dismiss', 'choose'].map(act => ({
      kind: DECISION_KIND,
      act,
      detail: { options: [{ label: 'Stop', consequence: 'Ends it.' }] },
    })),
  ];
  const programs = [
    tokens['token of the owner'],
    tokens['token for one project'],
    tokens['admin token'],
    't_gone',
    SIGNED_IN_CLIENT,
    'oauth:oc_gone',
  ];
  const asked = [];
  for (const { act, ...columns } of wanted) {
    for (const place of [job, null]) {
      const asker = people[place ? 'lands in one project' : 'owner'];
      const { ref } = await addApproval(api, {
        ...columns,
        job_id: place,
        ...(act === 'dismiss' && { requester_id: asker }),
      });
      asked.push({ ref, act, kind: columns.kind });
    }
  }
  for (const program of programs) {
    for (const by of ['requester_id', 'escalated_by']) {
      const { ref } = await addApproval(api, {
        kind: 'gate',
        job_id: job,
        [by]: program,
      });
      asked.push({ ref, act: 'dismiss', kind: `gate, ${by} ${program}` });
    }
  }

  return asked;
};

for (const driver of DRIVERS) {
  describe(`The queries of a list of approvals (${driver})`, () => {
    /** @type {Record<string, (api: Api, number: number) => Promise<unknown>>} */
    const filed = {
      requests: async (api, number) => {
        const gone = { requester_id: 't_gone', escalated_by: 'oauth:oc_gone' };
        for (let i = 0; i < number; i++) {
          const kind = EVERY_KIND[i % EVERY_KIND.length];
          const job = await addJob(api, i % 2 ? 'alpha' : 'bravo');
          await addApproval(api, { kind, job_id: job, ...(i % 3 && gone) });
        }
      },
      decisions: async (api, number) => {
        for (let i = 0; i < number; i++) {
          const job = await addJob(api, 'alpha');
          const other = await addJob(api, 'bravo');
          await addApproval(api, {
            kind: DECISION_KIND,
            job_id: job,
            detail: optionsOf(job, other),
          });
        }
      },
      landings: (api, number) =>
        addLandings(
          api,
          'alpha',
          Array.from({ length: number }, () => ({ author: 'person:pe_1' }))
        ),
    };

    for (const [what, file] of Object.entries(filed)) {
      it(`are as many for 50 ${what} as for 10`, async () => {
        const { api, callers } = await prepare(driver);
        await using _ = api;
        const paths = [
          '/approvals?view=summary&state=pending',
          '/notifications',
        ];
        const readers = [
          'owner',
          'lands in one project',
          'token for one project',
          'orchestrator token',
        ];
        /** @returns {Promise<Record<string, string[]>>} By caller and page */
        const measure = async () => {
          /** @type {Record<string, string[]>} */
          const counts = {};
          for (const who of readers) {
            for (const path of paths) {
              const headers = callers.headers[who];
              const queries = await queriesOf(api, headers, path);
              counts[`${who} ${path}`] = queries;
            }
          }
          return counts;
        };

        await file(api, 10);
        const few = await measure();
        await file(api, 40);
        const many = await measure();

        const { body } = await call(
          api,
          callers.headers.owner,
          '/approvals?state=pending'
        );
        assert.equal(body.approvals.length, 50);
        for (const [asked, queries] of Object.entries(many)) {
          assert.equal(queries.length, few[asked]?.length, asked);
        }
      });
    }

    it('grow by one for each more merge queue that landings wait in', async () => {
      const { api, callers } = await prepare(driver);
      await using _ = api;
      const path = '/approvals?view=summary&state=pending';
      await addLandings(api, 'alpha', [{}]);
      const one = await queriesOf(api, callers.headers.owner, path);

      for (const name of ['bravo', 'charlie', 'delta', 'echo']) {
        if (name !== 'bravo') {
          await addProject(api, name);
        }
        await addLandings(api, name, [{}]);
      }

      const five = await queriesOf(api, callers.headers.owner, path);
      assert.equal(five.length, one.length + 4);
    });
  });

  describe(`What a list of approvals offers (${driver})`, () => {
    /** @type {Api} */
    let api;
    /** @type {Callers} */
    let callers;
    before(async () => {
      ({ api, callers } = await prepare(driver));
    });
    after(() => api[Symbol.asyncDispose]());

    it('is what the answer itself then allows, for everybody', async () => {
      const place = await addJob(api, 'alpha');
      await addClient(api, callers.people);
      const seen = { yes: 0, no: 0, hidden: 0 };

      for (const [who, headers] of Object.entries(callers.headers)) {
        const asked = await fileForAnswers(api, place, callers);
        const listed = await listedBy(api, headers);
        for (const { ref, kind, act } of asked) {
          const answer = await call(
            api,
            headers,
            `/approvals/${ref}/${act}`,
            act === 'choose' ? { option: 'Stop' } : {}
          );
          const may = listed.find(row => row.ref === ref)?.may;
          const said = `${who}: ${act} ${kind}, ${JSON.stringify(answer.body)}`;
          if (!may) {
            assert.ok([401, 403, 404].includes(answer.status), said);
            seen.hidden += 1;
            continue;
          }
          const offered =
            act === 'choose' ? may.options.includes('Stop') : may[act];
          // What it is about can still be in the way, but not who they are.
          assert.equal(answer.status !== 403, offered, said);
          seen[offered ? 'yes' : 'no'] += 1;
        }
        await api.store.run('DELETE FROM approvals');
      }

      for (const [answer, number] of Object.entries(seen)) {
        assert.ok(number > 100, `${answer}: ${number}`);
      }
    });

    it('is the same as for each approval alone, and the inbox has what somebody may answer', async () => {
      await addEveryKind(api, callers);
      await addEveryLanding(api, callers.people);
      const now = api.clock.now();

      for (const [who, headers] of Object.entries(callers.headers)) {
        const approvals = await listedBy(api, headers, '');
        if (!approvals.length) {
          continue;
        }
        for (const approval of approvals.filter((_, i) => i % 7 === 0)) {
          const alone = await call(api, headers, `/approvals/${approval.ref}`);
          assert.deepEqual(alone.body, approval, who);
        }
        if (!callers.people[who]) {
          continue;
        }
        const inbox = await call(
          api,
          headers,
          '/notifications?kind=approval&limit=500'
        );
        const open = approvals.filter(
          ({ may, expiresAt }) =>
            expiresAt > now && (may?.deny || may?.options.length)
        );
        assert.deepEqual(
          inbox.body.items
            .map((/** @type {{ ref: string }} */ item) => item.ref)
            .toSorted(),
          open.map(({ ref }) => ref).toSorted(),
          who
        );
      }
    });

    it('lets no token answer what another of its owner asked for, an older one with a role', async () => {
      const fresh = await prepare(driver);
      await using own = fresh.api;
      const { headers, people } = fresh.callers;
      const { tokens } = own.services;
      const older = await tokens.create({
        label: 'CI',
        role: 'admin',
        ownerId: people.owner,
      });
      const others = await tokens.createFor({
        personId: String(people['second owner']),
        label: 'phone',
        permissions: ['owner'],
      });
      const asked = await call(
        own,
        { authorization: `Bearer ${older.token}` },
        '/approvals',
        { kind: 'git.push', summary: 'Push' }
      );
      assert.equal(asked.status, 201, JSON.stringify(asked.body));

      for (const [who, sent, allowed] of /** @type {const} */ ([
        ['their token', headers['token of the owner'], false],
        ['the owner in person', headers.owner, true],
        [
          'a token of another owner',
          { authorization: `Bearer ${others.token}` },
          true,
        ],
      ])) {
        const [listed] = await listedBy(own, sent ?? {});
        assert.equal(listed?.may.dismiss, allowed, who);
      }

      for (const act of ['approve', 'deny', 'dismiss']) {
        const path = `/approvals/${asked.body.ref}/${act}`;
        const answer = await call(own, headers['token of the owner'], path, {});
        assert.equal(answer.status, 403, act);
        assert.match(
          answer.body.error.message,
          /another of your programs/,
          act
        );
      }
      const answer = await call(
        own,
        { authorization: `Bearer ${others.token}` },
        `/approvals/${asked.body.ref}/approve`,
        {}
      );
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    });

    it('has the options of a decision that act where somebody may choose', async () => {
      const fresh = await prepare(driver);
      await using own = fresh.api;
      const here = await addJob(own, 'alpha');
      const there = await addJob(own, 'bravo');
      await addApproval(own, {
        kind: DECISION_KIND,
        job_id: here,
        detail: optionsOf(here, there),
      });
      const steered = ['Stop', 'Ask', 'Cancel here'];
      const elsewhere = ['Cancel there', 'Cancel gone'];
      const expected = {
        'sees one project': [],
        'token for one project': [...steered, 'Extend', 'Land'],
        'lands in one project': [...steered, 'Extend', 'Land'],
        'narrow token of the owner': [
          ...steered,
          'Cancel there',
          'Extend',
          'Land',
        ],
        'manages every project': [...steered, ...elsewhere, 'Extend', 'Land'],
      };

      for (const [who, options] of Object.entries(expected)) {
        const [decision] = await listedBy(
          own,
          fresh.callers.headers[who] ?? {}
        );
        assert.deepEqual(decision?.may.options, options, who);
      }
    });

    it('names who turned a landing down, and one that cannot be judged leaves the others as they are', async () => {
      const fresh = await prepare(driver);
      await using own = fresh.api;
      const owner = fresh.callers.headers.owner ?? {};
      await addEveryLanding(own, fresh.callers.people);

      const landings = await listedBy(own, owner);

      const held = landings.filter(({ turnedDown }) => turnedDown);
      assert.deepEqual(
        held.map(({ turnedDown, landingDenied }) => [
          turnedDown,
          landingDenied,
        ]),
        ['alpha', 'bravo'].map(() => [
          ['Oscar', 'cli'],
          'Oscar turned this down. Withdraw that before you approve.',
        ])
      );

      const broken = landings.find(({ counted }) => counted);
      assert.ok(broken);
      await addApproval(own, {
        kind: DECISION_KIND,
        state: 'approved',
        job_id: broken.jobId,
        answered: 'null',
      });
      const since = await listedBy(own, owner);

      const { counted: _counted, needed: _needed, ...rest } = broken;
      const unknown =
        'Vespiary cannot tell who can approve this. Its log says why.';
      assert.deepEqual(
        since,
        landings.map(row =>
          row === broken ? { ...rest, landingDenied: unknown } : row
        )
      );
    });

    it('goes by the rights somebody has once the Git host answered about a review', async () => {
      const fresh = await prepare(driver);
      await using own = fresh.api;
      const who = 'manages every project';
      const auth = await authOf(own, fresh.callers.headers[who] ?? {});
      const { services } = own;
      const job = await addJob(own, 'alpha');
      await addApproval(own, { kind: 'gate', job_id: job });
      const review = await addApproval(own, {
        kind: 'approval',
        job_id: job,
        requested_by: 'review-autopilot',
      });
      await addApproval(own, { kind: 'request', job_id: job });
      const pending = await services.approvals.list({ state: 'pending' });
      /** @type {typeof services.approvals.reviewOffer} */
      const reviewOffer = async approval => {
        const offer = await services.approvals.reviewOffer(approval);
        await services.people.update(String(fresh.callers.people[who]), {
          groups: [{ group: 'read', projects: null }],
        });
        return offer;
      };
      const approvals = { ...services.approvals, reviewOffer };
      const slow = { ...own, services: { ...services, approvals } };

      for (const list of [
        pending.filter(({ id }) => id === review.id),
        pending,
      ]) {
        await services.people.update(String(fresh.callers.people[who]), {
          groups: [{ group: 'admin', projects: null }],
        });
        /** @type {number[]} */
        const offered = [];
        for (const ctx of [own, slow]) {
          const viewed = await viewEach(
            /** @type {ModuleContext} */ (/** @type {unknown} */ (ctx)),
            auth,
            list
          );
          offered.push(viewed.filter(({ may }) => may?.dismiss).length);
        }
        assert.deepEqual(offered, [list.length, 0]);
      }
    });

    it('opens the inbox of a program although a decision has no options', async () => {
      const fresh = await prepare(driver);
      await using own = fresh.api;
      for (const detail of [{}, { options: null }, 'text']) {
        await addApproval(own, { kind: DECISION_KIND, detail });
      }

      for (const who of ['admin token', 'orchestrator token']) {
        const { status, body } = await call(
          own,
          fresh.callers.headers[who],
          '/notifications?kind=approval'
        );
        assert.equal(status, 200, who);
        assert.equal(body.items.length, 3, who);
      }
    });

    it('goes by the rights of now for who lost them since the request came in', async () => {
      const { approvals, people, tokens } = api.services;
      const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (api));
      const pending = await approvals.list({ state: 'pending', limit: 1000 });
      /** @type {Record<string, () => Promise<unknown>>} */
      const losses = {
        'manages every project': () =>
          people.update(String(callers.people['manages every project']), {
            groups: [{ group: 'read', projects: null }],
          }),
        'second owner': () =>
          people.remove(String(callers.people['second owner'])),
        'token for one project': () =>
          tokens.revoke(String(callers.tokens['token for one project'])),
      };

      for (const [who, lose] of Object.entries(losses)) {
        const auth = await authOf(api, callers.headers[who] ?? {});
        const offered = async () => {
          const viewed = await viewEach(ctx, auth, pending);
          return viewed.filter(({ may }) => may?.dismiss);
        };
        const earlier = await offered();
        assert.ok(earlier.length > 5, who);

        await lose();

        const since = await offered();
        assert.deepEqual(since, [], who);
        await assert.rejects(
          approvals.dismiss(String(earlier[0]?.id), {
            by: auth.actor,
            via: auth.via,
            principal: auth.principal,
            roles: ['owner'],
          }),
          { code: 'E_FORBIDDEN' },
          who
        );
      }
    });
  });
}
