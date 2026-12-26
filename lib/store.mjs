// Data-access layer for KPI Command Center.
//
// One interface, two implementations (dependency injection: the API
// handler receives a store, it never constructs one itself except in
// the default Vercel export):
//
//   store.kind                       'memory' | 'postgres'
//   store.init()                     bootstrap (schema for postgres)
//   store.health()                   -> { ok, kind }
//   store.listDatasets()             -> dataset summaries (no rows)
//   store.getDataset(id)             -> summary + columns | null
//   store.findSampleDataset()        -> summary + columns | null
//   store.createDataset(input)       -> summary + columns
//     input: { name, source, is_sample, byte_size, content_hash,
//              columns (profile), rows (array of objects) }
//   store.deleteDataset(id)          -> boolean (cascades)
//   store.getDatasetRows(id)         -> array of row objects
//   store.listKpis(datasetId?)       -> KPI definitions
//   store.getKpi(id)                 -> definition | null
//   store.createKpi(datasetId, def)  -> definition (throws duplicate)
//   store.updateKpi(id, def)         -> definition | null (throws dup)
//   store.deleteKpi(id)              -> boolean
//   store.createRun(input)           -> run with values
//     input: { dataset_id, period_from, period_to, grain,
//              values: [{ kpi_id, bucket, bucket_kind, value }] }
//   store.listRuns(datasetId?)       -> run summaries + value_count
//   store.getRun(id)                 -> run + values (with kpi_name)
//
// - Memory store: tests + local SAMPLE mode ONLY. It is not production
//   persistence; data dies with the process. The API reports
//   database:'memory' in /health so this is never hidden.
// - Postgres store: Neon in production. `pg` is imported lazily, so
//   tests/local runs need no install and no network. Every value goes
//   through $n parameters; the SQL text is fixed in this file. No
//   client-supplied identifier ever reaches SQL: KPI computation runs
//   in lib/compute.mjs over fetched rows, so dynamic identifiers are
//   not needed at all. quoteIdentifier() below is the only sanctioned
//   path if SQL-side aggregation is added later — whitelist-checked
//   against the dataset profile, then double-quoted with "" escaping.

import { readFile } from 'node:fs/promises';

export class StoreError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'StoreError';
    this.code = code; // 'duplicate' | 'not_found' | 'invalid'
  }
}

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const nowIso = () => new Date().toISOString();

/**
 * Quote an identifier ONLY if it is in the whitelist (dataset profile
 * column names). Throws otherwise — injection-shaped names die here.
 */
export function quoteIdentifier(name, allowedColumns) {
  const allowed = new Set((allowedColumns ?? []).map((c) => (typeof c === 'string' ? c : c.name)));
  if (typeof name !== 'string' || !allowed.has(name)) {
    throw new StoreError(`Identifier "${String(name).slice(0, 60)}" is not a whitelisted column.`, 'invalid');
  }
  return `"${name.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------- memory

export function createMemoryStore() {
  let nextDatasetId = 1;
  let nextKpiId = 1;
  let nextRunId = 1;
  const datasets = new Map(); // id -> { summary fields, columns, rows }
  const kpis = new Map(); // id -> definition
  const runs = new Map(); // id -> { ...run, values }

  const summary = (d) => {
    const { rows, ...rest } = d;
    return clone(rest);
  };
  const assertNoDuplicateKpi = (datasetId, name, exceptId = null) => {
    for (const k of kpis.values()) {
      if (k.dataset_id === datasetId && k.name === name && k.id !== exceptId) {
        throw new StoreError(
          `A KPI named "${name}" already exists on this dataset.`, 'duplicate');
      }
    }
  };

  return {
    kind: 'memory',
    async init() {},
    async health() { return { ok: true, kind: 'memory' }; },

    async listDatasets() {
      return [...datasets.values()]
        .sort((a, b) => b.id - a.id)
        .slice(0, 500) // newest 500; matches the API creation cap
        .map((d) => { const s = summary(d); delete s.columns; return s; });
    },
    async getDataset(id) {
      const d = datasets.get(id);
      return d ? summary(d) : null;
    },
    async findSampleDataset() {
      for (const d of datasets.values()) if (d.is_sample) return summary(d);
      return null;
    },
    async createDataset(input) {
      const d = {
        id: nextDatasetId++,
        name: input.name,
        source: input.source ?? 'upload',
        is_sample: Boolean(input.is_sample),
        row_count: input.rows.length,
        column_count: input.columns.length,
        byte_size: input.byte_size ?? 0,
        content_hash: input.content_hash ?? null,
        created_at: nowIso(),
        columns: clone(input.columns),
        rows: clone(input.rows),
      };
      datasets.set(d.id, d);
      return summary(d);
    },
    async deleteDataset(id) {
      if (!datasets.delete(id)) return false;
      for (const [kid, k] of kpis) if (k.dataset_id === id) kpis.delete(kid);
      for (const [rid, r] of runs) if (r.dataset_id === id) runs.delete(rid);
      return true;
    },
    async getDatasetRows(id) {
      const d = datasets.get(id);
      return d ? clone(d.rows) : [];
    },

    async listKpis(datasetId = null) {
      return [...kpis.values()]
        .filter((k) => datasetId === null || k.dataset_id === datasetId)
        .sort((a, b) => a.id - b.id)
        .map(clone);
    },
    async getKpi(id) {
      const k = kpis.get(id);
      return k ? clone(k) : null;
    },
    async createKpi(datasetId, def) {
      if (!datasets.has(datasetId)) {
        throw new StoreError(`Dataset ${datasetId} does not exist.`, 'not_found');
      }
      assertNoDuplicateKpi(datasetId, def.name);
      const k = {
        id: nextKpiId++, dataset_id: datasetId, ...clone(def),
        created_at: nowIso(), updated_at: nowIso(),
      };
      kpis.set(k.id, k);
      return clone(k);
    },
    async updateKpi(id, def) {
      const existing = kpis.get(id);
      if (!existing) return null;
      assertNoDuplicateKpi(existing.dataset_id, def.name, id);
      const k = {
        ...existing, ...clone(def), id, dataset_id: existing.dataset_id,
        created_at: existing.created_at, updated_at: nowIso(),
      };
      kpis.set(id, k);
      return clone(k);
    },
    async deleteKpi(id) { return kpis.delete(id); },

    async createRun(input) {
      if (!datasets.has(input.dataset_id)) {
        throw new StoreError(`Dataset ${input.dataset_id} does not exist.`, 'not_found');
      }
      const run = {
        id: nextRunId++,
        dataset_id: input.dataset_id,
        period_from: input.period_from ?? null,
        period_to: input.period_to ?? null,
        grain: input.grain ?? 'month',
        created_at: nowIso(),
        values: clone(input.values ?? []),
      };
      runs.set(run.id, run);
      return clone(run);
    },
    async listRuns(datasetId = null) {
      return [...runs.values()]
        .filter((r) => datasetId === null || r.dataset_id === datasetId)
        .sort((a, b) => b.id - a.id)
        .slice(0, 200) // latest 200 runs; history stays bounded
        .map((r) => {
          const { values, ...rest } = clone(r);
          return { ...rest, value_count: values.length };
        });
    },
    async getRun(id) {
      const r = runs.get(id);
      if (!r) return null;
      const out = clone(r);
      out.values = out.values.map((v) => ({
        ...v,
        kpi_name: kpis.get(v.kpi_id)?.name ?? null,
      }));
      return out;
    },
  };
}

// -------------------------------------------------------------- postgres

const toInt = (v) => (v === null || v === undefined ? null : Number(v));
const toNum = (v) => (v === null || v === undefined ? null : Number(v));
const toIso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);
const toDay = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};

function mapDataset(r) {
  return {
    id: toInt(r.id), name: r.name, source: r.source,
    is_sample: Boolean(r.is_sample), row_count: toInt(r.row_count),
    column_count: toInt(r.column_count), byte_size: toInt(r.byte_size),
    content_hash: r.content_hash ?? null, created_at: toIso(r.created_at),
  };
}
function mapColumn(r) {
  return {
    name: r.name, position: toInt(r.position), inferred_type: r.inferred_type,
    null_count: toInt(r.null_count), distinct_count: toInt(r.distinct_count),
    min_value: r.min_value ?? null, max_value: r.max_value ?? null,
    sample_values: r.sample_values ?? [],
  };
}
function mapKpi(r) {
  return {
    id: toInt(r.id), dataset_id: toInt(r.dataset_id), name: r.name,
    description: r.description ?? '', aggregation: r.aggregation,
    measure_column: r.measure_column ?? null,
    ratio_denominator_column: r.ratio_denominator_column ?? null,
    date_column: r.date_column ?? null,
    dimension_column: r.dimension_column ?? null,
    grain: r.grain, target_value: toNum(r.target_value),
    unit: r.unit ?? '', owner: r.owner ?? '',
    created_at: toIso(r.created_at), updated_at: toIso(r.updated_at),
  };
}
function mapRun(r) {
  return {
    id: toInt(r.id), dataset_id: toInt(r.dataset_id),
    period_from: toDay(r.period_from), period_to: toDay(r.period_to),
    grain: r.grain, created_at: toIso(r.created_at),
  };
}

const KPI_COLUMNS = `id, dataset_id, name, description, aggregation,
  measure_column, ratio_denominator_column, date_column, dimension_column,
  grain, target_value, unit, owner, created_at, updated_at`;

function translatePgError(err) {
  if (err && err.code === '23505') { // unique_violation
    return new StoreError(
      'That name already exists on this dataset (unique constraint).', 'duplicate');
  }
  if (err && err.code === '23503') { // foreign_key_violation
    return new StoreError('Referenced dataset or KPI does not exist.', 'not_found');
  }
  return err;
}

/**
 * Postgres store. Options:
 * - connectionString (default process.env.DATABASE_URL)
 * - pool: injected pool (tests); otherwise `pg` is dynamically imported
 * - schemaSql: injected DDL (tests); otherwise db/schema.sql is read
 * NOT live-tested against Neon yet — that proof comes at deploy
 * (26 Dec). SQL here is parameterised and unit-tested with a fake pool.
 */
export function createPgStore(options = {}) {
  let pool = options.pool ?? null;
  let initPromise = null;

  async function getPool() {
    if (pool) return pool;
    const connectionString = options.connectionString ?? process.env.DATABASE_URL;
    if (!connectionString) {
      throw new StoreError(
        'DATABASE_URL is not set; Postgres store cannot start.', 'invalid');
    }
    const pg = await import('pg'); // lazy: tests need no install
    pool = new pg.default.Pool({ connectionString, max: 3 });
    return pool;
  }

  async function query(text, params = []) {
    const p = await getPool();
    try {
      return await p.query(text, params);
    } catch (err) {
      throw translatePgError(err);
    }
  }

  async function withTransaction(fn) {
    const p = await getPool();
    const client = typeof p.connect === 'function' ? await p.connect() : p;
    try {
      await client.query('BEGIN');
      const out = await fn(async (text, params = []) => {
        try { return await client.query(text, params); }
        catch (err) { throw translatePgError(err); }
      });
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* keep original */ }
      throw err;
    } finally {
      if (typeof client.release === 'function') client.release();
    }
  }

  const store = {
    kind: 'postgres',

    async init() {
      if (!initPromise) {
        initPromise = (async () => {
          const sql = options.schemaSql
            ?? await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
          await query(sql); // idempotent DDL, no parameters
        })().catch((err) => { initPromise = null; throw err; });
      }
      return initPromise;
    },
    async health() {
      await query('SELECT 1 AS ok');
      return { ok: true, kind: 'postgres' };
    },

    async listDatasets() {
      const { rows } = await query(
        `SELECT id, name, source, is_sample, row_count, column_count,
                byte_size, content_hash, created_at
           FROM datasets ORDER BY id DESC LIMIT 500`);
      return rows.map(mapDataset);
    },
    async getDataset(id) {
      const { rows } = await query(
        `SELECT id, name, source, is_sample, row_count, column_count,
                byte_size, content_hash, created_at
           FROM datasets WHERE id = $1`, [id]);
      if (rows.length === 0) return null;
      const cols = await query(
        `SELECT name, position, inferred_type, null_count, distinct_count,
                min_value, max_value, sample_values
           FROM dataset_columns WHERE dataset_id = $1 ORDER BY position`, [id]);
      return { ...mapDataset(rows[0]), columns: cols.rows.map(mapColumn) };
    },
    async findSampleDataset() {
      const { rows } = await query(
        'SELECT id FROM datasets WHERE is_sample = TRUE ORDER BY id LIMIT 1');
      return rows.length === 0 ? null : store.getDataset(toInt(rows[0].id));
    },
    async createDataset(input) {
      return withTransaction(async (q) => {
        const { rows } = await q(
          `INSERT INTO datasets
             (name, source, is_sample, row_count, column_count, byte_size, content_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id, name, source, is_sample, row_count, column_count,
                     byte_size, content_hash, created_at`,
          [input.name, input.source ?? 'upload', Boolean(input.is_sample),
           input.rows.length, input.columns.length,
           input.byte_size ?? 0, input.content_hash ?? null]);
        const dataset = mapDataset(rows[0]);
        for (const c of input.columns) {
          await q(
            `INSERT INTO dataset_columns
               (dataset_id, position, name, inferred_type, null_count,
                distinct_count, min_value, max_value, sample_values)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
            [dataset.id, c.position, c.name, c.inferred_type, c.null_count,
             c.distinct_count, c.min_value, c.max_value,
             JSON.stringify(c.sample_values ?? [])]);
        }
        const CHUNK = 500;
        for (let start = 0; start < input.rows.length; start += CHUNK) {
          const slice = input.rows.slice(start, start + CHUNK);
          const params = [];
          const tuples = slice.map((row, i) => {
            params.push(dataset.id, start + i, JSON.stringify(row));
            const b = i * 3;
            return `($${b + 1}, $${b + 2}, $${b + 3}::jsonb)`;
          });
          await q(
            `INSERT INTO dataset_rows (dataset_id, row_index, data)
             VALUES ${tuples.join(', ')}`, params);
        }
        return { ...dataset, columns: clone(input.columns) };
      });
    },
    async deleteDataset(id) {
      const { rowCount } = await query('DELETE FROM datasets WHERE id = $1', [id]);
      return rowCount > 0;
    },
    async getDatasetRows(id) {
      const { rows } = await query(
        `SELECT data FROM dataset_rows
          WHERE dataset_id = $1 ORDER BY row_index`, [id]);
      return rows.map((r) => r.data);
    },

    async listKpis(datasetId = null) {
      const { rows } = datasetId === null
        ? await query(`SELECT ${KPI_COLUMNS} FROM kpi_definitions ORDER BY id`)
        : await query(
            `SELECT ${KPI_COLUMNS} FROM kpi_definitions
              WHERE dataset_id = $1 ORDER BY id`, [datasetId]);
      return rows.map(mapKpi);
    },
    async getKpi(id) {
      const { rows } = await query(
        `SELECT ${KPI_COLUMNS} FROM kpi_definitions WHERE id = $1`, [id]);
      return rows.length === 0 ? null : mapKpi(rows[0]);
    },
    async createKpi(datasetId, def) {
      const { rows } = await query(
        `INSERT INTO kpi_definitions
           (dataset_id, name, description, aggregation, measure_column,
            ratio_denominator_column, date_column, dimension_column,
            grain, target_value, unit, owner)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING ${KPI_COLUMNS}`,
        [datasetId, def.name, def.description ?? '', def.aggregation,
         def.measure_column, def.ratio_denominator_column, def.date_column,
         def.dimension_column, def.grain, def.target_value,
         def.unit ?? '', def.owner ?? '']);
      return mapKpi(rows[0]);
    },
    async updateKpi(id, def) {
      const { rows } = await query(
        `UPDATE kpi_definitions SET
           name = $2, description = $3, aggregation = $4,
           measure_column = $5, ratio_denominator_column = $6,
           date_column = $7, dimension_column = $8, grain = $9,
           target_value = $10, unit = $11, owner = $12, updated_at = now()
         WHERE id = $1
         RETURNING ${KPI_COLUMNS}`,
        [id, def.name, def.description ?? '', def.aggregation,
         def.measure_column, def.ratio_denominator_column, def.date_column,
         def.dimension_column, def.grain, def.target_value,
         def.unit ?? '', def.owner ?? '']);
      return rows.length === 0 ? null : mapKpi(rows[0]);
    },
    async deleteKpi(id) {
      const { rowCount } = await query(
        'DELETE FROM kpi_definitions WHERE id = $1', [id]);
      return rowCount > 0;
    },

    async createRun(input) {
      return withTransaction(async (q) => {
        const { rows } = await q(
          `INSERT INTO kpi_runs (dataset_id, period_from, period_to, grain)
           VALUES ($1, $2, $3, $4)
           RETURNING id, dataset_id, period_from, period_to, grain, created_at`,
          [input.dataset_id, input.period_from ?? null,
           input.period_to ?? null, input.grain ?? 'month']);
        const run = mapRun(rows[0]);
        const values = input.values ?? [];
        const CHUNK = 500;
        for (let start = 0; start < values.length; start += CHUNK) {
          const slice = values.slice(start, start + CHUNK);
          const params = [];
          const tuples = slice.map((v, i) => {
            params.push(run.id, v.kpi_id, String(v.bucket).slice(0, 200),
              v.bucket_kind, v.value);
            const b = i * 5;
            return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5})`;
          });
          await q(
            `INSERT INTO kpi_run_values (run_id, kpi_id, bucket, bucket_kind, value)
             VALUES ${tuples.join(', ')}`, params);
        }
        return { ...run, values: clone(values) };
      });
    },
    async listRuns(datasetId = null) {
      const sql = `SELECT r.id, r.dataset_id, r.period_from, r.period_to,
                          r.grain, r.created_at, COUNT(v.id)::int AS value_count
                     FROM kpi_runs r
                     LEFT JOIN kpi_run_values v ON v.run_id = r.id
                    ${datasetId === null ? '' : 'WHERE r.dataset_id = $1'}
                    GROUP BY r.id ORDER BY r.id DESC LIMIT 200`;
      const { rows } = datasetId === null ? await query(sql) : await query(sql, [datasetId]);
      return rows.map((r) => ({ ...mapRun(r), value_count: toInt(r.value_count) }));
    },
    async getRun(id) {
      const { rows } = await query(
        `SELECT id, dataset_id, period_from, period_to, grain, created_at
           FROM kpi_runs WHERE id = $1`, [id]);
      if (rows.length === 0) return null;
      const vals = await query(
        `SELECT v.kpi_id, k.name AS kpi_name, v.bucket, v.bucket_kind, v.value
           FROM kpi_run_values v
           JOIN kpi_definitions k ON k.id = v.kpi_id
          WHERE v.run_id = $1
          ORDER BY v.kpi_id, v.bucket_kind, v.bucket`, [id]);
      return {
        ...mapRun(rows[0]),
        values: vals.rows.map((v) => ({
          kpi_id: toInt(v.kpi_id), kpi_name: v.kpi_name, bucket: v.bucket,
          bucket_kind: v.bucket_kind, value: toNum(v.value),
        })),
      };
    },
  };
  return store;
}
