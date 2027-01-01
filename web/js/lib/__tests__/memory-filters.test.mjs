import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  changeFilters,
  isFiltered,
  memoryCounts,
  memoryFilters,
  memoryParams,
  memoryQuery,
  writableScope,
} from '../memory-filters.mjs';

it('restores a job link, then releases its id on filter changes', () => {
  const link = memoryFilters(
    new URLSearchParams('scope=project&project=p&id=m&status=pending')
  );
  assert.equal(memoryQuery(link).id, 'm');
  const filtered = changeFilters(link, {
    search: 'test',
    tags: ['sales, EU', 'unit'],
  });
  assert.deepEqual(memoryQuery(filtered), {
    action: 'list',
    scope: 'project',
    projectId: 'p',
    status: 'pending',
    search: 'test',
    tags: ['sales, EU', 'unit'],
    id: undefined,
  });
  const all = changeFilters(filtered, { scope: 'all' });
  assert.equal(memoryQuery(all).scope, undefined);
  assert.equal(memoryQuery(all).projectId, undefined);
  assert.equal(
    memoryQuery(changeFilters(all, { scope: 'project' })).projectId,
    'p'
  );
  assert.equal(isFiltered(all), true);
  assert.equal(isFiltered(memoryFilters()), false);
  assert.deepEqual(
    memoryFilters(new URLSearchParams('scope=invalid&status=no')),
    memoryFilters()
  );
});

it('counts active scopes and pending suggestions across projects independently', () => {
  const groups = [
    { scope: 'person', status: 'active', count: 1 },
    { scope: 'project', projectId: 'p', status: 'active', count: 2 },
    { scope: 'project', projectId: 'q', status: 'active', count: 3 },
    { scope: 'project', projectId: 'q', status: 'pending', count: 4 },
    { scope: 'shared', status: 'pending', count: 1 },
  ];
  const projects = memoryFilters(new URLSearchParams('scope=project'));
  assert.equal(memoryQuery(projects).scope, 'project');
  assert.equal(memoryQuery(projects).projectId, undefined);
  assert.equal(memoryCounts(projects, groups).project, 5);
  assert.equal(memoryCounts(projects, groups).pending, 4);
  const filters = memoryFilters(new URLSearchParams('project=p'));
  assert.deepEqual(memoryCounts(filters, groups), {
    all: 6,
    shared: 0,
    project: 2,
    person: 1,
    pending: 5,
  });
  assert.equal(
    memoryCounts(changeFilters(filters, { scope: 'project' }), groups).pending,
    0
  );
  assert.equal(
    memoryCounts(changeFilters(filters, { scope: 'shared' }), groups).pending,
    1
  );
});

it('only suggests destinations the viewer can write', () => {
  assert.equal(writableScope('all', true, true), 'shared');
  assert.equal(writableScope('person', true, true), 'person');
  assert.equal(writableScope('project', true, true), 'project');
  assert.equal(writableScope('shared', false, true), null);
  assert.equal(writableScope('project', false, true), null);
  assert.equal(writableScope('person', true, false), null);
  assert.equal(writableScope('all', false, true), 'person');
  assert.equal(writableScope('all', false, false), null);
});

it('shares a filtered view without carrying over the old page or job link', () => {
  const previous = new URLSearchParams(
    'page=8&rows=25&id=m&scope=project&project=p'
  );
  const next = changeFilters(memoryFilters(previous), {
    status: 'pending',
    search: 'C++ & tests',
    tags: ['sales, EU', 'beta'],
  });
  const params = memoryParams(next, previous);
  assert.equal(params.has('page'), false);
  assert.equal(params.get('rows'), '25');
  assert.deepEqual(memoryFilters(new URLSearchParams(params.toString())), next);
});
