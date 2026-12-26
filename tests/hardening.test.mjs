// Hardening regression tests (21 Dec 2026 step, v0.4.0).
// Each test pins a real issue found in review: fail-open KPI edits,
// NUL bytes that Postgres would reject with a 500, spreadsheet
// formula-injection bypasses, unbounded profile/run payloads, and
// validator edges that contradicted their own error messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCsv, profileCsv } from '../lib/profile.mjs';
import { validateKpiDefinition } from '../lib/kpi-validator.mjs';
import { createMemoryStore } from '../lib/store.mjs';
import { createHandler, csvEscape } from '../api/index.mjs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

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
const CSV = 'date,region,revenue\n2025-01-01,North,100\n2025-01-02,South,50';
async function seeded(env = {}) {
  const store = createMemoryStore();
  const handler = createHandler({ store, env });
  const up = await call(handler, 'POST', '/api/datasets', { body: { name: 'Sales', csv: CSV } });
  assert.equal(up.statusCode, 201, up.body);
  return { store, handler, dataset: up.json().dataset };
}

// ---------------------------------------------------------- CSV input

test('CSV with NUL bytes is rejected cleanly (Postgres would 500)', () => {
  assert.throws(() => parseCsv('a,b\nx\u0000y,1'), /NUL/);
  assert.throws(() => parseCsv('a\u0000b,c\n1,2'), /NUL/);
});

test('profile display strings are truncated, not megabyte echoes', () => {
  const big = 'x'.repeat(100_000);
  const { columns } = profileCsv(`name,val\n${big},1`);
  assert.ok(columns[0].sample_values[0].length <= 201);
  assert.ok(columns[0].min_value.length <= 201);
  assert.ok(columns[0].max_value.length <= 201);
  assert.ok(columns[0].sample_values[0].endsWith('…'));
});

// ------------------------------------------------------- KPI validator

const COLS = [
  { name: 'rev', inferred_type: 'number', distinct_count: 10 },
  { name: 'region', inferred_type: 'text', distinct_count: 4 },
  { name: 'order_id', inferred_type: 'text', distinct_count: 50_000 },
];
const baseDef = { name: 'K', aggregation: 'sum', measure_column: 'rev' };

test('validator: empty-string target means no target (as its message says)', () => {
  for (const t of ['', '   ']) {
    const r = validateKpiDefinition({ ...baseDef, target_value: t }, COLS);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.value.target_value, null);
  }
});

test('validator: control characters rejected in description/unit/owner', () => {
  assert.equal(validateKpiDefinition(
    { ...baseDef, description: 'a\u0000b' }, COLS).ok, false);
  assert.equal(validateKpiDefinition(
    { ...baseDef, owner: 'x\u0001y' }, COLS).ok, false);
  assert.equal(validateKpiDefinition(
    { ...baseDef, unit: 'PK\u007fR' }, COLS).ok, false);
  // Newlines/tabs in notes stay legal.
  assert.equal(validateKpiDefinition(
    { ...baseDef, description: 'line1\nline2\tindented' }, COLS).ok, true);
});

test('validator: high-cardinality breakdown dimension is rejected', () => {
  const bad = validateKpiDefinition(
    { ...baseDef, dimension_column: 'order_id' }, COLS);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(' '), /distinct/);
  assert.equal(validateKpiDefinition(
    { ...baseDef, dimension_column: 'region' }, COLS).ok, true);
  // Unknown cardinality (older profiles) is not punished.
  assert.equal(validateKpiDefinition({ ...baseDef, dimension_column: 'region' },
    [{ name: 'rev', inferred_type: 'number' },
     { name: 'region', inferred_type: 'text' }]).ok, true);
});

// ------------------------------------------------------------- API auth

test('PUT KPI edit is admin-gated and fail-closed like deletes', async () => {
  const noAdmin = await seeded({});
  const kpi1 = (await call(noAdmin.handler, 'POST', '/api/kpis', {
    body: { dataset_id: noAdmin.dataset.id, name: 'Rev', aggregation: 'count' },
  })).json().kpi;
  const res503 = await call(noAdmin.handler, 'PUT', `/api/kpis/${kpi1.id}`,
    { body: { name: 'Hacked', aggregation: 'count' } });
  assert.equal(res503.statusCode, 503, res503.body);

  const { handler, dataset } = await seeded({ ADMIN_CODE: 's3cret-code' });
  const kpi = (await call(handler, 'POST', '/api/kpis', {
    body: { dataset_id: dataset.id, name: 'Rev', aggregation: 'count' },
  })).json().kpi;
  assert.equal((await call(handler, 'PUT', `/api/kpis/${kpi.id}`,
    { body: { name: 'Hacked', aggregation: 'count' } })).statusCode, 401);
  const wrong = await call(handler, 'PUT', `/api/kpis/${kpi.id}`, {
    body: { name: 'Hacked', aggregation: 'count' },
    headers: { 'x-admin-code': 'wrong' },
  });
  assert.equal(wrong.statusCode, 401);
  assert.ok(!wrong.body.includes('s3cret-code'), 'admin code never echoed');
  const ok = await call(handler, 'PUT', `/api/kpis/${kpi.id}`, {
    body: { name: 'Rev v2', aggregation: 'count' },
    headers: { 'x-admin-code': 's3cret-code' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().kpi.name, 'Rev v2');
});

test('whitespace-only ADMIN_CODE counts as unconfigured (503)', async () => {
  const { handler, dataset } = await seeded({ ADMIN_CODE: '   ' });
  const res = await call(handler, 'DELETE', `/api/datasets/${dataset.id}`,
    { headers: { 'x-admin-code': '   ' } });
  assert.equal(res.statusCode, 503, res.body);
});

test('ids beyond Postgres int4 are a clean 400, not a database 500', async () => {
  const { handler } = await seeded({});
  assert.equal((await call(handler, 'GET',
    '/api/datasets/3000000000/profile')).statusCode, 400);
  assert.equal((await call(handler, 'GET',
    '/api/export?run_id=9999999999')).statusCode, 400);
});

// ------------------------------------------------- export formula guard

test('export neutralises formula injection incl. leading-space/pipe/BOM', async () => {
  const store = createMemoryStore();
  const handler = createHandler({ store, env: {} });
  const csv = [
    'region,rev',
    '" =2+5+cmd",10',
    '"|calc",20',
    '"%cmd",30',
    '"\ufeff=cmd",40',
    '"  @SUM(A1:A9)",50',
    'North,-5',
  ].join('\n');
  const ds = (await call(handler, 'POST', '/api/datasets',
    { body: { name: 'Evil', csv } })).json().dataset;
  const kpi = (await call(handler, 'POST', '/api/kpis', {
    body: {
      dataset_id: ds.id, name: 'Rev', aggregation: 'sum',
      measure_column: 'rev', dimension_column: 'region',
    },
  })).json().kpi;
  const run = (await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: ds.id, kpi_ids: [kpi.id] } })).json();
  const exp = await call(handler, 'GET', `/api/export?run_id=${run.run_id}`);
  assert.equal(exp.statusCode, 200, exp.body);
  // Ingestion trims cells, so leading-space/BOM payloads arrive
  // trimmed; pipe/percent payloads survive as-is. All must export
  // quote-prefixed, never raw.
  for (const payload of ['=2+5+cmd', '|calc', '%cmd', '=cmd', '@SUM(A1:A9)']) {
    assert.ok(exp.body.includes(`'${payload}`),
      `payload ${JSON.stringify(payload)} must be quote-prefixed:\n${exp.body}`);
    assert.ok(!exp.body.includes(`,${payload},`),
      `payload ${JSON.stringify(payload)} must not export raw`);
  }
  assert.ok(exp.body.includes(',North,-5,'), 'plain bucket + negative number untouched');
});

test('csvEscape guard holds even for untrimmed values (defence in depth)', () => {
  for (const payload of [' =2+5', '\t=2+5', '\ufeff=2+5', '  @SUM(A1)', '|calc', '%cmd', '+2+5', '-2+5']) {
    assert.equal(csvEscape(payload), `'${payload}`, JSON.stringify(payload));
  }
  assert.equal(csvEscape('North'), 'North');
  assert.equal(csvEscape(-5), '-5', 'real negative numbers stay numeric');
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape(null), '');
});

// ------------------------------------------------------------ abuse caps

test('dataset and KPI creation caps refuse runaway anonymous growth', async () => {
  const store = createMemoryStore();
  const cappedDatasets = {
    ...store, listDatasets: async () => Array.from({ length: 500 }, (_, i) => ({ id: i })),
  };
  const h1 = createHandler({ store: cappedDatasets, env: {} });
  const res1 = await call(h1, 'POST', '/api/datasets', { body: { name: 'X', csv: CSV } });
  assert.equal(res1.statusCode, 409, res1.body);
  assert.match(res1.json().error, /cap/i);

  const { dataset } = await seeded({});
  const cappedKpis = {
    ...store,
    getDataset: async () => dataset,
    listKpis: async () => Array.from({ length: 500 }, (_, i) => ({ id: i })),
  };
  const h2 = createHandler({ store: cappedKpis, env: {} });
  const res2 = await call(h2, 'POST', '/api/kpis',
    { body: { dataset_id: dataset.id, name: 'K', aggregation: 'count' } });
  assert.equal(res2.statusCode, 409, res2.body);
  assert.match(res2.json().error, /cap/i);
});

test('compute refuses to write an unbounded run (bucket explosion)', async () => {
  const store = createMemoryStore();
  const handler = createHandler({ store, env: {} });
  const lines = ['date,rev'];
  const start = Date.UTC(1970, 0, 1);
  for (let i = 0; i < 21_000; i++) {
    lines.push(`${new Date(start + i * 86_400_000).toISOString().slice(0, 10)},1`);
  }
  const ds = (await call(handler, 'POST', '/api/datasets',
    { body: { name: 'Long', csv: lines.join('\n') } })).json().dataset;
  const kpi = (await call(handler, 'POST', '/api/kpis', {
    body: {
      dataset_id: ds.id, name: 'Rev', aggregation: 'sum',
      measure_column: 'rev', date_column: 'date',
    },
  })).json().kpi;
  const res = await call(handler, 'POST', '/api/compute',
    { body: { dataset_id: ds.id, kpi_ids: [kpi.id], grain: 'day' } });
  assert.equal(res.statusCode, 400, res.body.slice(0, 200));
  assert.match(res.json().error, /grain|period/i);
  const runs = await call(handler, 'GET', `/api/runs?dataset_id=${ds.id}`);
  assert.equal(runs.json().runs.length, 0, 'no partial run written');
});

test('listRuns is capped at the latest 200 (memory + pg SQL)', async () => {
  const store = createMemoryStore();
  const ds = await store.createDataset({
    name: 'S', source: 'upload', is_sample: false, byte_size: 1,
    content_hash: null, columns: [], rows: [],
  });
  for (let i = 0; i < 205; i++) {
    await store.createRun({ dataset_id: ds.id, grain: 'month', values: [] });
  }
  const runs = await store.listRuns(ds.id);
  assert.equal(runs.length, 200);
  assert.equal(runs[0].id, 205, 'newest first');
  assert.match(read('../lib/store.mjs'), /LIMIT 200/);
  assert.match(read('../lib/store.mjs'), /LIMIT 500/);
});

// ------------------------------------------------------- frontend static

test('frontend hardening: CSP, maxlength sync, dimension filter, size guard', () => {
  const cfg = JSON.parse(read('../vercel.json'));
  const headers = Object.fromEntries(
    cfg.headers.flatMap((h) => h.headers.map((x) => [x.key, x.value])));
  assert.match(headers['Content-Security-Policy'] ?? '', /default-src 'self'/);
  assert.match(headers['Content-Security-Policy'] ?? '', /frame-ancestors 'none'/);

  const html = read('../public/index.html');
  assert.match(html, /id="kpi-name" maxlength="80"/);
  assert.match(html, /id="kpi-unit" maxlength="20"/);

  const js = read('../public/app.js');
  assert.ok(js.includes("types: ['text', 'boolean']"),
    'dimension select only offers validator-legal types');
  assert.ok(js.includes('5 * 1024 * 1024'), 'client-side 5 MiB upload guard');
  assert.ok(!/headers: \{[^}]*\},\s*\.\.\.options/.test(js),
    'api() must not let options.headers clobber Content-Type');

  // label{display:flex} / .button{display:inline-block} would
  // otherwise override the hidden attribute (denominator field and
  // export link showing when they should not).
  assert.match(read('../public/styles.css'), /\[hidden\]\{display:none!important\}/);
});
