import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { limitsSchema } from '#config/sections/system.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import * as controls from '../controls.mjs';
import * as limits from '../limits.mjs';

it('caps job overrides and node defaults, and requires delegated cpuset', () => {
  const node = limitsSchema.parse({ cpuQuota: '350%', cpuCores: 2 });
  assert.equal(limits.jobCpu(node, {}).cpuQuota, '200%');
  const job = limits.jobCpu(node, { cores: 5, affinity: '0-2,4' });
  assert.equal(job.cpuQuota, '350%');
  assert.deepEqual(
    controls
      .delegated({ ...node, ...job }, 'cpu memory')
      .filter(x => x.startsWith('Allowed')),
    []
  );
  assert.deepEqual(controls.delegated({ ...node, ...job }, 'cpuset'), [
    'AllowedCPUs=0-2,4',
  ]);
});
it('reports actual job cgroup values even with a stale template or missing controllers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cpu-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requested = { cores: 3.5, affinity: '1-3' };
  const unknown = await controls.readCpu(null, requested);
  assert.equal(unknown.actualCores, null);
  assert.equal(unknown.actualAffinity, null);
  await writeFile(join(dir, 'cpu.max'), '200000 100000\n');
  await writeFile(join(dir, 'cpuset.cpus'), '1-3\n');
  await writeFile(join(dir, 'cpuset.cpus.effective'), '1-2\n');
  const reading = await controls.readCpu(dir, requested);
  assert.deepEqual(reading, {
    ...requested,
    actualCores: 2,
    actualAffinity: '1-2',
  });
});
it('subtracts active reservations from CPU offers', () => {
  const node = limitsSchema.parse({ cpuCores: 2, cpuQuota: '350%' });
  assert.deepEqual(
    limits.cpuOffer(node, 8, [{ metadata: { cpu: { cores: 9 } } }, {}]),
    {
      free: 2.5,
      defaultCores: 2,
      ceiling: 3.5,
    }
  );
});
it('reserves nothing for jobs without a limit', () => {
  const node = limitsSchema.parse({});
  assert.deepEqual(
    limits.cpuOffer(node, 2, [{}, {}, { reservedCores: null }]),
    {
      free: 2,
      defaultCores: null,
      ceiling: 2,
    }
  );
  const job = limits.jobCpu(node, undefined, 2, null);
  assert.deepEqual(job, {
    cores: null,
    cpuQuota: null,
    cpuAffinity: undefined,
  });
});
for (const driver of DRIVERS) {
  it(`snapshots project, check and job CPU settings and leases only what fits (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { projects, queue } = t.services;
    const cpu = { cores: 3, checkCores: 4, affinity: '1-4' };
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'path',
      source: '/srv/demo',
      providerOverrides: { cpu },
    });
    const input = { project: project.id, title: 'test', prompt: 'test' };
    const actor = { by: 'test' };
    const normal = await queue.enqueue(
      { ...input, metadata: { cpu: { cores: 9 } } },
      actor
    );
    assert.deepEqual(normal.metadata.cpu, { cores: 3, affinity: '1-4' });
    const small = await queue.enqueue({ ...input, cpu: { cores: 1.5 } }, actor);
    assert.deepEqual(small.metadata.cpu, { cores: 1.5, affinity: '1-4' });
    const lease = await queue.lease({
      nodeId: 'n1',
      cpu: { free: 2, ceiling: 4, defaultCores: 2 },
    });
    assert.equal(lease?.id, small.id);
    const capped = await queue.lease({
      nodeId: 'n1',
      cpu: { free: 2, ceiling: 2, defaultCores: 2 },
    });
    assert.equal(capped?.id, normal.id);
    const check = await queue.enqueue(
      { ...input, mode: 'ro', metadata: { checks: [['true']] } },
      { by: 'merge-queue' }
    );
    assert.equal(check.metadata.cpu.cores, 4);
    const repair = await queue.enqueue(
      { ...input, mode: 'rw', metadata: { checks: [['true']] } },
      { by: 'merge-queue' }
    );
    assert.equal(repair.metadata.cpu.cores, 3);
  });
  it(`opens and updates projects with legacy CPU overrides (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { projects } = t.services;
    const { id } = await projects.create({
      name: 'legacy',
      sourceKind: 'path',
      source: '/srv/demo',
    });
    const policy = { protectedBranches: ['main'] };
    for (const cpu of [null, 'fast', { cores: 2, custom: true }]) {
      await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
        JSON.stringify({ ...policy, cpu }),
        id,
      ]);
      const listed = await projects.list();
      assert.deepEqual(
        listed.find(row => row.id === id)?.providerOverrides,
        policy
      );
      const opened = await projects.get(id);
      assert.deepEqual(opened.providerOverrides, policy);
      await assert.rejects(
        projects.update(id, { providerOverrides: { ...policy, cpu } })
      );
      const replacement = { ...policy, cpu: { cores: 1 } };
      const updated = await projects.update(id, {
        providerOverrides: replacement,
      });
      assert.deepEqual(updated.providerOverrides, replacement);
    }
  });

  it(`rejects invalid affinities and quotas (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    for (const cpu of [
      { cores: 0 },
      { affinity: '4-2' },
      { affinity: '1\nUser=root' },
    ]) {
      await assert.rejects(
        t.services.projects.create({
          name: 'demo',
          sourceKind: 'path',
          source: '/srv/demo',
          providerOverrides: { cpu },
        })
      );
    }
  });
}

it('distinguishes unlimited CPU time and inherited CPUs from applied job limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cpu-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'cpu.max'), 'max 100000\n');
  await writeFile(join(dir, 'cpuset.cpus'), '\n');
  await writeFile(join(dir, 'cpuset.cpus.effective'), '0-7\n');
  const report = await controls.readCpu(dir, { cores: 2, affinity: '0-3' });
  assert.equal(report.unlimited, true);
  assert.equal(report.inherited, true);
  assert.equal(report.actualCores, null);
  assert.equal(report.actualAffinity, '0-7');
});

it('keeps already reserved CPU time when the node lowers its ceiling', () => {
  const node = limitsSchema.parse({ cpuQuota: '200%' });
  const offer = limits.cpuOffer(node, 8, [{ reservedCores: 3.5 }]);
  assert.equal(offer.free, 4.5);
});
