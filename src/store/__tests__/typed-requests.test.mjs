import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

for (const driver of DRIVERS) {
  it(`links old worker requests by token or pruned executor label (${driver})`, async t => {
    const { store, cleanup } = await createTestStore(driver, {
      migrate: false,
    });
    t.after(cleanup);
    await migrate(store, {
      migrations: MIGRATIONS.filter(m => m.id < '033_typed_requests'),
    });
    await store.run(
      `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank,
       state, max_attempts, created_by, created_at, updated_at)
       VALUES ('j_old','demo','t','t','agent','codex','ro',1,'succeeded',1,'user',1,1)`
    );
    await store.run(
      `INSERT INTO api_tokens (id, label, role, token_hash, scope, created_at)
       VALUES ('worker','custom','agent','hash','job:j_old',1),
              ('human','test','admin','hash2',NULL,1)`
    );
    await store.run(
      `INSERT INTO requests (id,title,text,source,from_label,account_ref,status,created_at,updated_at)
       VALUES ('a','t','t','mcp','custom','token:worker','open',1,1),
              ('b','t','t','mcp','reviewer via token:job j_old','token:gone','open',1,1),
              ('c','t','t','mcp','token:job j_old','token:human','open',1,1),
              ('d','t','t','cli','token:job j_old','token:gone','open',1,1),
              ('e','t','t','mcp','token:job j_old via token:human','token:gone','open',1,1)`
    );
    await migrate(store);
    const rows = await store.all(
      'SELECT job_id,kind FROM requests ORDER BY id'
    );
    assert.ok(rows.every(row => row.kind === 'question'));
    assert.deepEqual(
      rows.map(row => row.job_id),
      ['j_old', 'j_old', null, 'j_old', null]
    );
  });
}

for (const driver of DRIVERS) {
  it(`recovers known principals and repairs pending escalations (${driver})`, async t => {
    const { store, cleanup } = await createTestStore(driver, {
      migrate: false,
    });
    t.after(cleanup);
    await migrate(store, {
      migrations: MIGRATIONS.filter(m => m.id < '034_request_principal'),
    });
    await store.run(
      `INSERT INTO requests (id,title,text,source,from_label,person_id,account_ref,status,created_at,updated_at,approval_ref)
       VALUES ('a','t','t','web','Owner','original','Owner','open',1,1,'ABCD'),
              ('b','t','t','cli','token:label',NULL,'token:verified','open',1,1,NULL),
              ('c','t','t','mcp','label',NULL,'token:claimed','open',1,1,NULL)`
    );
    await store.run(
      `INSERT INTO approvals (id,ref,kind,summary,requested_by,requester_id,state,created_at,expires_at)
       VALUES ('a1','ABCD','request','Publish?','Orchestrator','orch','pending',1,100)`
    );
    await migrate(store);
    const rows = await store.all(
      'SELECT requester_id FROM requests ORDER BY id'
    );
    assert.deepEqual(
      rows.map(row => row.requester_id),
      ['original', 'verified', null]
    );
    const approval = await store.get(
      "SELECT requester_id,escalated_by FROM approvals WHERE ref='ABCD'"
    );
    assert.equal(approval?.requester_id, 'original');
    assert.equal(approval.escalated_by, 'orch');
  });
}

for (const driver of DRIVERS) {
  it(`backfills queues without reopening answered or closed threads (${driver})`, async t => {
    const { store, cleanup } = await createTestStore(driver, {
      migrate: false,
    });
    t.after(cleanup);
    await migrate(store, {
      migrations: MIGRATIONS.filter(m => m.id < '035_request_waiting'),
    });
    await store.run(
      `INSERT INTO requests (id,title,text,kind,source,from_label,status,created_at,updated_at,revision,answered_revision)
       VALUES ('a','t','What is the status?','question','web','Owner','open',1,1,1,NULL),
              ('b','t','Can I get a token?','question','mcp','Agent','open',1,1,1,NULL),
              ('c','t','Ship?','approval','mcp','Agent','open',1,1,1,NULL),
              ('d','t','Question?','question','mcp','Agent','open',1,1,1,1),
              ('e','t','Done','info','mcp','Agent','closed',1,1,1,NULL)`
    );
    await migrate(store);
    const rows = await store.all('SELECT waiting_on FROM requests ORDER BY id');
    assert.deepEqual(
      rows.map(row => row.waiting_on),
      ['agent', 'human', 'human', 'none', 'none']
    );
  });
}

for (const driver of DRIVERS) {
  for (const version of ['033', '035']) {
    it(`repairs legacy MCP approvals after migration ${version} (${driver})`, async t => {
      const { store, cleanup } = await createTestStore(driver, {
        migrate: false,
      });
      t.after(cleanup);
      await migrate(store, {
        migrations: MIGRATIONS.filter(m => m.id < '034_request_principal'),
      });
      await store.run(
        `INSERT INTO requests (id,title,text,kind,source,from_label,account_ref,status,created_at,updated_at,approval_ref)
         VALUES ('known','t','t','approval','mcp','cli:mcp','other','open',1,1,'ABCD'),
                ('unknown','t','t','approval','mcp','token:operator','token:claimed','open',1,1,'EFGH'),
                ('direct','t','t','approval','mcp','token:direct','custom','open',1,1,'IJKL')`
      );
      await store.run(
        `INSERT INTO approvals (id,ref,kind,summary,requested_by,requester_id,state,created_at,expires_at)
         VALUES ('a1','ABCD','request','Publish?','Orchestrator','orch','pending',1,100),
                ('a2','EFGH','request','Publish?','Orchestrator','orch','pending',1,100),
                ('a3','IJKL','request','Publish?','token:direct','direct-token','pending',1,100)`
      );
      await store.run(
        `INSERT INTO audit (id,at,actor,via,action,target)
         VALUES ('one',1,'cli:mcp','mcp','request.post','known'),
                ('two',1,'token:operator','mcp','request.post','unknown')`
      );
      await store.run(
        `INSERT INTO api_tokens (id,label,role,token_hash,created_at)
         VALUES ('claimed','operator','admin','hash',1)`
      );
      await store.run(
        `INSERT INTO events (at,type,node_id,subject_kind,subject_id,data)
         VALUES (1,'request.posted','node','request','direct','{"kind":"approval"}')`
      );
      if (version === '035') {
        await migrate(store, {
          migrations: MIGRATIONS.filter(m => m.id < '036'),
        });
      }
      await migrate(store);
      const known = await store.get(
        "SELECT requester_id,escalated_by,state FROM approvals WHERE ref='ABCD'"
      );
      assert.deepEqual(
        { ...known },
        {
          requester_id: 'cli',
          escalated_by: 'orch',
          state: 'pending',
        }
      );
      const direct = await store.get(
        "SELECT requester_id,escalated_by,state FROM approvals WHERE ref='IJKL'"
      );
      assert.deepEqual(
        { ...direct },
        {
          requester_id: 'direct-token',
          escalated_by: null,
          state: 'pending',
        }
      );
      const withdrawn = await store.get(
        `SELECT a.state,r.status,r.waiting_on,r.requester_id,replies.text
         FROM approvals a JOIN requests r ON r.approval_ref=a.ref
         LEFT JOIN replies ON replies.request_id=r.id WHERE a.ref='EFGH'`
      );
      assert.equal(withdrawn?.state, 'cancelled');
      assert.equal(withdrawn.status, 'closed');
      assert.equal(withdrawn.waiting_on, 'none');
      assert.equal(withdrawn.requester_id, null);
      assert.match(withdrawn.text, /post a new request/i);
    });
  }
}
