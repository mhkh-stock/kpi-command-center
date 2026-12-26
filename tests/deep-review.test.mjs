// Deep-review regression tests (25 Dec 2026, pre-1.0.0): hostile /
// variant inputs probed by hand, locked in so they cannot regress.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/index.mjs';
import { createMemoryStore } from '../lib/store.mjs';
import { seedSample } from '../lib/seed-sample.mjs';

function fakeRes() {
  return {
    statusCode: null, headers: {}, body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(body = '') { this.body = body; },
    json() { return JSON.parse(this.body); },
  };
}
async function call(handler, method, url, { body, headers = {} } = {}) {
  const req = {
    method, url,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const res = fakeRes();
  await handler(req, res);
  return res;
}
async function seeded(env = {}) {
  const store = createMemoryStore();
  await store.init();
  const { dataset, kpis } = await seedSample(store);
  return { store, handler: createHandler({ store, env }), dataset, kpis };
}

test('deep review: __proto__/constructor CSV headers cannot pollute prototypes', async () => {
  const { handler } = await seeded();
  const up = await call(handler, 'POST', '/api/datasets', {
    body: { name: 'x', csv: '__proto__,amount\npolluted,5\nok,7' },
  });
  assert.equal(up.statusCode, 201, up.body);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.amount, undefined);
  const up2 = await call(handler, 'POST', '/api/datasets', {
    body: { name: 'y', csv: 'constructor,toString\n1,2' },
  });
  assert.equal(up2.statusCode, 201, up2.body);
});

test('deep review: duplicate KPI ids in compute are deduped (no duplicate run values)', async () => {
  const { handler, dataset, kpis } = await seeded();
  const res = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: dataset.id, kpi_ids: [kpis[0].id, kpis[0].id, kpis[0].id] },
  });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().results.length, 1);
});

test('deep review: oversized / invalid compute requests are honest 400s', async () => {
  const { handler, dataset, kpis } = await seeded();
  const huge = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: dataset.id, kpi_ids: Array(10_000).fill(1) },
  });
  assert.equal(huge.statusCode, 400);
  const badDate = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: dataset.id, kpi_ids: [kpis[0].id], from: '2026-13-40' },
  });
  assert.equal(badDate.statusCode, 400);
  const reversed = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: dataset.id, kpi_ids: [kpis[0].id], from: '2026-12-01', to: '2026-01-01' },
  });
  assert.equal(reversed.statusCode, 400);
});

test('deep review: formula-shaped KPI name exports as text, not a formula', async () => {
  const { handler } = await seeded();
  const up = await call(handler, 'POST', '/api/datasets', {
    body: { name: 'f', csv: 'date,v\n2026-01-01,3' },
  });
  const ds = up.json().dataset;
  const kpi = await call(handler, 'POST', '/api/kpis', {
    body: {
      dataset_id: ds.id, name: '=2+2', aggregation: 'sum',
      measure_column: 'v', date_column: 'date',
    },
  });
  assert.equal(kpi.statusCode, 201, kpi.body);
  const run = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: ds.id, kpi_ids: [kpi.json().kpi.id] },
  });
  assert.equal(run.statusCode, 201, run.body);
  const exp = await call(handler, 'GET', `/api/export?run_id=${run.json().run_id}&format=csv`);
  assert.equal(exp.statusCode, 200);
  assert.ok(exp.body.includes("'=2+2"), exp.body);
  assert.ok(!/(^|,)=2\+2(,|\r)/m.test(exp.body), exp.body);
});

test('deep review: NaN/Infinity cells profile as text, never as numbers', async () => {
  const { handler } = await seeded();
  const up = await call(handler, 'POST', '/api/datasets', {
    body: { name: 'n', csv: 'v\nNaN\nInfinity\n1e999' },
  });
  assert.equal(up.statusCode, 201, up.body);
  assert.equal(up.json().dataset.columns[0].inferred_type, 'text');
});

test('deep review: header-only CSV is a valid empty dataset; admin stays fail-closed', async () => {
  const { handler } = await seeded();
  const up = await call(handler, 'POST', '/api/datasets', {
    body: { name: 'empty', csv: 'a,b' },
  });
  assert.equal(up.statusCode, 201, up.body);
  assert.equal(up.json().dataset.row_count, 0);
  const del = await call(handler, 'DELETE', `/api/datasets/${up.json().dataset.id}`,
    { headers: { 'x-admin-code': '' } });
  assert.equal(del.statusCode, 503);
});
