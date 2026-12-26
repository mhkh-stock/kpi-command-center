import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHandler, VERSION } from '../api/index.mjs';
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
    body: body === undefined ? undefined
      : typeof body === 'string' ? body : JSON.stringify(body),
  };
  const res = fakeRes();
  await handler(req, res);
  return res;
}

const CSV = [
  'date,region,revenue,orders',
  '2025-01-01,North,100,4',
  '2025-01-02,South,50,0',
  '2025-02-01,North,25,1',
].join('\n');

async function seededHandler(env = {}) {
  const store = createMemoryStore();
  const handler = createHandler({ store, env });
  const up = await call(handler, 'POST', '/api/datasets', { body: { name: 'Sales', csv: CSV } });
  assert.equal(up.statusCode, 201, up.body);
  return { store, handler, dataset: up.json().dataset };
}

test('health reports version + memory database honestly; version matches package.json', async () => {
  const handler = createHandler({ store: createMemoryStore(), env: {} });
  const res = await call(handler, 'GET', '/health');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, version: VERSION, database: 'memory', status: 'ok' });
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, VERSION);
  assert.match(pkg.dependencies.pg, /^\^8\./);
});

test('full flow: upload -> profile -> kpi -> compute -> runs -> export', async () => {
  const { handler, dataset } = await seededHandler();
  assert.equal(dataset.row_count, 3);
  assert.equal(dataset.is_sample, false);
  assert.match(dataset.content_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(dataset.columns.map((c) => [c.name, c.inferred_type]),
    [['date', 'date'], ['region', 'text'], ['revenue', 'number'], ['orders', 'number']]);

  const list = await call(handler, 'GET', '/api/datasets');
  assert.equal(list.json().datasets.length, 1);
  assert.equal(list.json().datasets[0].columns, undefined); // summaries carry no profile bulk

  const profile = await call(handler, 'GET', `/api/datasets/${dataset.id}/profile`);
  assert.equal(profile.statusCode, 200);
  assert.equal(profile.json().dataset.columns.length, 4);
  assert.equal((await call(handler, 'GET', '/api/datasets/999/profile')).statusCode, 404);

  const kpiRes = await call(handler, 'POST', '/api/kpis', {
    body: {
      dataset_id: dataset.id, name: 'Revenue', aggregation: 'sum',
      measure_column: 'revenue', date_column: 'date',
      dimension_column: 'region', grain: 'month', target_value: 200,
    },
  });
  assert.equal(kpiRes.statusCode, 201, kpiRes.body);
  const kpi = kpiRes.json().kpi;

  const dup = await call(handler, 'POST', '/api/kpis', {
    body: { dataset_id: dataset.id, name: 'Revenue', aggregation: 'count' },
  });
  assert.equal(dup.statusCode, 409);

  const compute = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: dataset.id, kpi_ids: [kpi.id], from: '2025-01-01', to: '2025-12-31', grain: 'month' },
  });
  assert.equal(compute.statusCode, 201, compute.body);
  const out = compute.json();
  assert.equal(out.results[0].total, 175);
  assert.equal(out.results[0].rag, 'red'); // 175 < 180 amber floor
  assert.deepEqual(out.results[0].series.map((s) => [s.bucket, s.value]),
    [['2025-01', 150], ['2025-02', 25]]);
  assert.deepEqual(out.results[0].breakdown.map((b) => [b.bucket, b.value]),
    [['North', 125], ['South', 50]]);

  const runs = await call(handler, 'GET', `/api/runs?dataset_id=${dataset.id}`);
  assert.equal(runs.json().runs.length, 1);
  assert.equal(runs.json().runs[0].value_count, 5); // total + 2 period + 2 dimension

  const exp = await call(handler, 'GET', `/api/export?run_id=${out.run_id}&format=csv`);
  assert.equal(exp.statusCode, 200);
  assert.match(exp.headers['content-type'], /text\/csv/);
  assert.match(exp.body, /kpi_name,bucket_kind,bucket,value/);
  assert.match(exp.body, /Revenue,total,total,175/);
  assert.match(exp.body, /Revenue,dimension,North,125/);
  assert.equal((await call(handler, 'GET', `/api/export?run_id=${out.run_id}&format=xlsx`)).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/export?run_id=999')).statusCode, 404);
});

test('text/csv upload path + upload validation and caps', async () => {
  const handler = createHandler({ store: createMemoryStore(), env: {} });
  const ok = await call(handler, 'POST', '/api/datasets?name=Raw', {
    body: CSV, headers: { 'content-type': 'text/csv' },
  });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal(ok.json().dataset.name, 'Raw');

  assert.equal((await call(handler, 'POST', '/api/datasets',
    { body: { name: '', csv: CSV } })).statusCode, 400);
  assert.equal((await call(handler, 'POST', '/api/datasets',
    { body: { name: 'X', csv: '' } })).statusCode, 400);
  const ragged = await call(handler, 'POST', '/api/datasets',
    { body: { name: 'X', csv: 'a,b\n1' } });
  assert.equal(ragged.statusCode, 400);
  assert.match(ragged.json().error, /ragged/);
  const tooManyCols = await call(handler, 'POST', '/api/datasets', {
    body: { name: 'X', csv: Array.from({ length: 101 }, (_, i) => `c${i}`).join(',') },
  });
  assert.equal(tooManyCols.statusCode, 400);
  assert.match(tooManyCols.json().error, /cap is 100/);
  const badJson = await call(handler, 'POST', '/api/datasets', { body: '{nope' });
  assert.equal(badJson.statusCode, 400);
});

test('injection-shaped KPI definitions are rejected by the whitelist', async () => {
  const { handler, dataset } = await seededHandler();
  for (const evil of [
    { name: 'E1', aggregation: 'sum', measure_column: 'revenue; DROP TABLE datasets;--' },
    { name: 'E2', aggregation: 'sum', measure_column: '(SELECT 1)' },
    { name: 'E3', aggregation: 'sum; DELETE', measure_column: 'revenue' },
    { name: 'E4', aggregation: 'sum', measure_column: 'region' }, // text measure
    { name: 'E5', aggregation: 'ratio', measure_column: 'revenue', ratio_denominator_column: 'revenue' },
  ]) {
    const res = await call(handler, 'POST', '/api/kpis',
      { body: { dataset_id: dataset.id, ...evil } });
    assert.equal(res.statusCode, 400, `${evil.name}: ${res.body}`);
    assert.ok(Array.isArray(res.json().errors));
  }
  const kpis = await call(handler, 'GET', `/api/kpis?dataset_id=${dataset.id}`);
  assert.equal(kpis.json().kpis.length, 0); // nothing slipped in
  assert.equal((await call(handler, 'POST', '/api/kpis',
    { body: { dataset_id: 999, name: 'X', aggregation: 'count' } })).statusCode, 404);
});

test('PUT (admin) validates, cannot move dataset, 404s honestly', async () => {
  const { handler, dataset } = await seededHandler({ ADMIN_CODE: 's3cret-code' });
  const admin = { headers: { 'x-admin-code': 's3cret-code' } };
  const created = (await call(handler, 'POST', '/api/kpis', {
    body: { dataset_id: dataset.id, name: 'Orders', aggregation: 'sum', measure_column: 'orders' },
  })).json().kpi;
  const put = await call(handler, 'PUT', `/api/kpis/${created.id}`, {
    body: { name: 'Orders v2', aggregation: 'count' }, ...admin,
  });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(put.json().kpi.name, 'Orders v2');
  assert.equal(put.json().kpi.measure_column, null);
  assert.equal((await call(handler, 'PUT', `/api/kpis/${created.id}`, {
    body: { dataset_id: dataset.id + 1, name: 'X', aggregation: 'count' }, ...admin,
  })).statusCode, 400);
  assert.equal((await call(handler, 'PUT', '/api/kpis/999',
    { body: { name: 'X', aggregation: 'count' }, ...admin })).statusCode, 404);
  assert.equal((await call(handler, 'PUT', `/api/kpis/${created.id}`, {
    body: { name: 'X', aggregation: 'sum', measure_column: 'nope' }, ...admin,
  })).statusCode, 400);
});

test('admin fail-closed: no ADMIN_CODE -> 503, wrong -> 401, right -> deletes', async () => {
  const noAdmin = await seededHandler({});
  const res503 = await call(noAdmin.handler, 'DELETE', `/api/datasets/${noAdmin.dataset.id}`,
    { headers: { 'x-admin-code': 'anything' } });
  assert.equal(res503.statusCode, 503);
  assert.match(res503.json().error, /ADMIN_CODE/);

  const { handler, dataset } = await seededHandler({ ADMIN_CODE: 's3cret-code' });
  const kpi = (await call(handler, 'POST', '/api/kpis', {
    body: { dataset_id: dataset.id, name: 'Revenue', aggregation: 'count' },
  })).json().kpi;
  assert.equal((await call(handler, 'DELETE', `/api/kpis/${kpi.id}`)).statusCode, 401);
  assert.equal((await call(handler, 'DELETE', `/api/kpis/${kpi.id}`,
    { headers: { 'x-admin-code': 'wrong' } })).statusCode, 401);
  assert.equal((await call(handler, 'DELETE', `/api/kpis/${kpi.id}`,
    { headers: { 'x-admin-code': 's3cret-code' } })).statusCode, 200);
  assert.equal((await call(handler, 'DELETE', `/api/kpis/${kpi.id}`,
    { headers: { 'x-admin-code': 's3cret-code' } })).statusCode, 404);
  const del = await call(handler, 'DELETE', `/api/datasets/${dataset.id}`,
    { headers: { 'x-admin-code': 's3cret-code' } });
  assert.equal(del.statusCode, 200);
  assert.equal((await call(handler, 'GET', '/api/datasets')).json().datasets.length, 0);
});

test('compute validation: bad ids, foreign KPI, bad period, caps', async () => {
  const { handler, dataset } = await seededHandler();
  const other = (await call(handler, 'POST', '/api/datasets',
    { body: { name: 'Other', csv: CSV } })).json().dataset;
  const foreign = (await call(handler, 'POST', '/api/kpis', {
    body: { dataset_id: other.id, name: 'Revenue', aggregation: 'count' },
  })).json().kpi;
  assert.equal((await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: dataset.id, kpi_ids: [foreign.id] } })).statusCode, 400);
  assert.equal((await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: dataset.id, kpi_ids: [] } })).statusCode, 400);
  assert.equal((await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: dataset.id, kpi_ids: [1], from: '2025-02-01', to: '2025-01-01' } })).statusCode, 400);
  assert.equal((await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: 999, kpi_ids: [1] } })).statusCode, 404);
  assert.equal((await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: dataset.id, kpi_ids: Array.from({ length: 51 }, (_, i) => i + 1) } })).statusCode, 400);
});

test('405 with Allow, 404 unknown route, body cap 413', async () => {
  const handler = createHandler({ store: createMemoryStore(), env: {} });
  const m = await call(handler, 'DELETE', '/api/datasets');
  assert.equal(m.statusCode, 405);
  assert.match(m.headers.allow, /GET/);
  assert.equal((await call(handler, 'GET', '/api/nope')).statusCode, 404);
  const huge = await call(handler, 'POST', '/api/datasets', {
    body: JSON.stringify({ name: 'X', csv: 'a\n' + '1\n'.repeat(3_200_000) }),
  });
  assert.equal(huge.statusCode, 413);
});

test('seedSample: labelled SAMPLE, headline totals, idempotent', async () => {
  const store = createMemoryStore();
  const first = await seedSample(store);
  assert.equal(first.seeded, true);
  assert.equal(first.dataset.is_sample, true);
  assert.equal(first.dataset.source, 'sample');
  assert.match(first.dataset.name, /SAMPLE/);
  assert.equal(first.dataset.row_count, 4380);
  assert.equal(first.kpis.length, 6);

  const second = await seedSample(store);
  assert.equal(second.seeded, false);
  assert.equal(second.dataset.id, first.dataset.id);
  assert.equal((await store.listDatasets()).length, 1);

  const handler = createHandler({ store, env: {} });
  const revenue = first.kpis.find((k) => k.name === 'Total Revenue');
  const compute = await call(handler, 'POST', '/api/compute', {
    body: { dataset_id: first.dataset.id, kpi_ids: [revenue.id], grain: 'month' },
  });
  assert.equal(compute.statusCode, 201, compute.body);
  const result = compute.json().results[0];
  assert.ok(Math.abs(result.total - 23154706.72) < 0.01, `total ${result.total}`);
  assert.equal(result.series.length, 12);
  assert.equal(compute.json().is_sample, true);
});

test('export neutralises formula-shaped KPI names; (null) dimension collision disambiguated', async () => {
  const handler = createHandler({ store: createMemoryStore(), env: {} });
  const csv = ['date,region,revenue', '2025-01-01,(null),10', '2025-01-02,,20'].join('\n');
  const ds = (await call(handler, 'POST', '/api/datasets',
    { body: { name: 'Edge', csv } })).json().dataset;
  const kpi = (await call(handler, 'POST', '/api/kpis', {
    body: {
      dataset_id: ds.id, name: '=2+2', aggregation: 'sum',
      measure_column: 'revenue', date_column: 'date', dimension_column: 'region',
    },
  })).json().kpi;
  const compute = await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: ds.id, kpi_ids: [kpi.id] } });
  assert.equal(compute.statusCode, 201, compute.body);
  const exp = await call(handler, 'GET', `/api/export?run_id=${compute.json().run_id}`);
  assert.match(exp.body, /'=2\+2,total,total,30/); // text, not a formula
  assert.match(exp.body, /dimension,\(null\),10/);
  assert.match(exp.body, /dimension,\(null\) #2,20/); // unique bucket, no UNIQUE clash
});
