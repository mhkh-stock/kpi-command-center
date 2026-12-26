import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StoreError, createMemoryStore, createPgStore, quoteIdentifier } from '../lib/store.mjs';

const columns = [
  { name: 'date', position: 0, inferred_type: 'date', null_count: 0, distinct_count: 2, min_value: '2025-01-01', max_value: '2025-01-02', sample_values: ['2025-01-01'] },
  { name: 'revenue', position: 1, inferred_type: 'number', null_count: 0, distinct_count: 2, min_value: '10', max_value: '20', sample_values: ['10'] },
];
const def = {
  name: 'Revenue', description: '', aggregation: 'sum', measure_column: 'revenue',
  ratio_denominator_column: null, date_column: 'date', dimension_column: null,
  grain: 'month', target_value: null, unit: '', owner: '',
};

test('memory store contract: dataset/kpi/run lifecycle + cascades', async () => {
  const store = createMemoryStore();
  await store.init();
  assert.deepEqual(await store.health(), { ok: true, kind: 'memory' });

  const ds = await store.createDataset({
    name: 'Sales', source: 'upload', is_sample: false, byte_size: 42,
    content_hash: 'a'.repeat(64), columns,
    rows: [{ date: '2025-01-01', revenue: '10' }, { date: '2025-01-02', revenue: '20' }],
  });
  assert.equal(ds.row_count, 2);
  assert.equal(ds.columns.length, 2);
  assert.equal((await store.listDatasets()).length, 1);
  assert.equal((await store.getDatasetRows(ds.id)).length, 2);
  assert.equal(await store.getDataset(999), null);
  assert.equal(await store.findSampleDataset(), null);

  const kpi = await store.createKpi(ds.id, def);
  await assert.rejects(() => store.createKpi(ds.id, def),
    (e) => e instanceof StoreError && e.code === 'duplicate');
  await assert.rejects(() => store.createKpi(999, def),
    (e) => e instanceof StoreError && e.code === 'not_found');
  const updated = await store.updateKpi(kpi.id, { ...def, name: 'Revenue v2' });
  assert.equal(updated.name, 'Revenue v2');
  assert.equal(await store.updateKpi(999, def), null);

  const run = await store.createRun({
    dataset_id: ds.id, period_from: '2025-01-01', period_to: '2025-01-31',
    grain: 'month',
    values: [{ kpi_id: kpi.id, bucket: 'total', bucket_kind: 'total', value: 30 }],
  });
  assert.equal((await store.listRuns(ds.id))[0].value_count, 1);
  assert.equal((await store.getRun(run.id)).values[0].kpi_name, 'Revenue v2');
  assert.equal(await store.getRun(999), null);

  // Returned objects are clones: mutating them cannot corrupt the store.
  const fetched = await store.getDataset(ds.id);
  fetched.columns[0].name = 'hacked';
  assert.equal((await store.getDataset(ds.id)).columns[0].name, 'date');

  assert.equal(await store.deleteDataset(ds.id), true);
  assert.equal(await store.deleteDataset(ds.id), false);
  assert.equal((await store.listKpis()).length, 0); // cascade
  assert.equal((await store.listRuns()).length, 0);
});

test('quoteIdentifier: whitelist only, quotes escaped', () => {
  assert.equal(quoteIdentifier('revenue', columns), '"revenue"');
  assert.equal(quoteIdentifier('we"ird', ['we"ird']), '"we""ird"');
  for (const evil of ['revenue; DROP TABLE datasets', 'revenue" OR "1"="1', 'missing', 42, null]) {
    assert.throws(() => quoteIdentifier(evil, columns),
      (e) => e instanceof StoreError && e.code === 'invalid');
  }
});

// Fake pg pool: records every query so tests can prove parameterisation
// (values in params, never interpolated into SQL text) without a server.
function fakePool(responder) {
  const calls = [];
  const client = {
    async query(text, params = []) {
      calls.push({ text, params });
      return responder(text, params);
    },
    release() {},
  };
  return {
    calls,
    async query(text, params = []) {
      calls.push({ text, params });
      return responder(text, params);
    },
    async connect() { return client; },
  };
}

test('pg store: lazy (no pg import needed to construct), bootstrap + parameterised queries', async () => {
  const pool = fakePool((text) => {
    if (text.startsWith('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
    if (text.startsWith('DELETE FROM datasets')) return { rows: [], rowCount: 1 };
    if (text.includes('FROM datasets WHERE id')) {
      return {
        rows: [{
          id: '7', name: 'Sales', source: 'upload', is_sample: false,
          row_count: 2, column_count: 2, byte_size: 42,
          content_hash: null, created_at: new Date('2026-12-19T00:00:00Z'),
        }], rowCount: 1,
      };
    }
    if (text.includes('FROM dataset_columns')) {
      return {
        rows: columns.map((c) => ({ ...c, position: String(c.position) })),
        rowCount: columns.length,
      };
    }
    return { rows: [], rowCount: 0 };
  });
  const store = createPgStore({ pool, schemaSql: 'CREATE TABLE IF NOT EXISTS x (id int);' });
  assert.equal(store.kind, 'postgres');
  await store.init();
  await store.init(); // idempotent: DDL sent once per process
  assert.equal(pool.calls.filter((c) => c.text.includes('CREATE TABLE')).length, 1);
  assert.deepEqual(await store.health(), { ok: true, kind: 'postgres' });

  const ds = await store.getDataset(7);
  assert.equal(ds.id, 7); // BIGINT string normalised to number
  assert.equal(ds.created_at, '2026-12-19T00:00:00.000Z');
  assert.equal(ds.columns[0].position, 0);

  assert.equal(await store.deleteDataset(7), true);
  const del = pool.calls.find((c) => c.text.startsWith('DELETE'));
  assert.match(del.text, /\$1/);
  assert.deepEqual(del.params, [7]);
  assert.ok(!del.text.includes('7'), 'value must not be interpolated into SQL');
});

test('pg store: unique violation maps to duplicate StoreError', async () => {
  const pool = fakePool(() => {
    const err = new Error('duplicate key');
    err.code = '23505';
    throw err;
  });
  const store = createPgStore({ pool, schemaSql: 'SELECT 1;' });
  await assert.rejects(() => store.createKpi(1, def),
    (e) => e instanceof StoreError && e.code === 'duplicate');
});

test('pg store without DATABASE_URL fails honestly, not silently', async () => {
  const store = createPgStore({ connectionString: '' });
  await assert.rejects(() => store.health(), /DATABASE_URL is not set/);
});
