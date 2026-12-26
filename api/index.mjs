// KPI Command Center API — Vercel-style handler.
//
// Routes (DESIGN.md):
//   GET    /health
//   GET    /api/datasets            POST /api/datasets (CSV upload)
//   GET    /api/datasets/:id/profile
//   DELETE /api/datasets/:id        (admin)
//   GET    /api/kpis?dataset_id=    POST /api/kpis
//   PUT    /api/kpis/:id (admin)    DELETE /api/kpis/:id (admin)
//   POST   /api/compute             (writes run + values)
//   GET    /api/runs?dataset_id=
//   GET    /api/export?run_id=&format=csv
//
// Security shape:
// - Admin is fail-closed: without ADMIN_CODE in env, destructive
//   routes return 503; a wrong/missing x-admin-code header returns
//   401. Comparison is constant-time (SHA-256 digests compared with
//   timingSafeEqual); the code is never logged or echoed.
// - No free-text SQL anywhere: KPI definitions pass the whitelist
//   validator, the store parameterises every value, computation is
//   pure JS over fetched rows (lib/compute.mjs).
// - Body size cap, JSON errors with honest messages, 405 with Allow.
//
// createHandler({ store, env }) is the testable factory; the default
// export builds the production store (Postgres when DATABASE_URL is
// set, otherwise in-memory SAMPLE-local mode — reported honestly in
// /health as database:'memory', never silently in production dress)
// and seeds the SAMPLE workspace once per process.

import { createHash, timingSafeEqual } from 'node:crypto';
import { CsvError, MAX_BYTES, profileCsv } from '../lib/profile.mjs';
import { validateComputeRequest, validateKpiDefinition } from '../lib/kpi-validator.mjs';
import { computeKpis } from '../lib/compute.mjs';
import { StoreError, createMemoryStore, createPgStore } from '../lib/store.mjs';
import { seedSample } from '../lib/seed-sample.mjs';

export const VERSION = '1.0.0';
// 5 MiB CSV cap + JSON envelope headroom.
export const MAX_BODY_BYTES = MAX_BYTES + 1024 * 1024;
// Abuse caps for anonymous creation (demo stays open, runaway growth
// does not): generous ceilings no legit workspace should hit.
export const MAX_DATASETS = 500;
export const MAX_KPIS_PER_DATASET = 500;
export const MAX_RUN_VALUES = 20_000;

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function send(res, status, body, contentType = 'application/json; charset=utf-8', headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(body);
}
const sendJson = (res, status, obj, headers) =>
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8', headers);
const sendError = (res, status, message, extra = {}, headers) =>
  sendJson(res, status, { error: message, ...extra }, headers);

async function readBody(req, cap = MAX_BODY_BYTES) {
  if (req.body !== undefined && req.body !== null) {
    const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8')
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text, 'utf8') > cap) {
      throw new HttpError(413, `Request body exceeds the ${cap} byte cap.`);
    }
    return text;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > cap) throw new HttpError(413, `Request body exceeds the ${cap} byte cap.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req) {
  const text = await readBody(req);
  if (text.trim() === '') return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'JSON body must be an object.');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

function parseId(raw, label = 'id') {
  if (!/^\d+$/.test(String(raw ?? ''))) {
    throw new HttpError(400, `${label} must be a positive integer.`);
  }
  const id = Number(raw);
  // Cap at Postgres int4 max: a bigger id can never exist, and passing
  // it to a query would surface as a database 500 instead of a 400.
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new HttpError(400, `${label} must be a positive integer.`);
  }
  return id;
}

function optionalDatasetId(url) {
  const raw = url.searchParams.get('dataset_id');
  return raw === null ? null : parseId(raw, 'dataset_id');
}

function requireAdmin(req, env) {
  const expected = env?.ADMIN_CODE;
  if (!expected || typeof expected !== 'string' || expected.trim() === '') {
    throw new HttpError(503,
      'Admin actions are disabled: ADMIN_CODE is not configured on the server.');
  }
  const given = req.headers?.['x-admin-code'] ?? req.headers?.['X-Admin-Code'] ?? '';
  const a = createHash('sha256').update(String(given), 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  if (!timingSafeEqual(a, b)) {
    throw new HttpError(401, 'Admin code is missing or incorrect.');
  }
}

export function csvEscape(v) { // exported for direct unit tests
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Spreadsheet formula injection: a KPI/dimension named "=cmd" must
  // export as text, not as a formula Excel would run. Check after
  // leading whitespace/BOM too (" =cmd", "\ufeff=cmd" still execute
  // in some spreadsheets), and cover the DDE pipe/percent starters.
  if (typeof v === 'string'
      && /^[=+\-@\t\r|%]/.test(s.replace(/^[\s\ufeff]+/, ''))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Run-value buckets must fit VARCHAR-ish 200 chars and be unique per
// (kpi, kind): a literal "(null)" dimension value collides with the
// null-group label, and long dimension values collide after
// truncation. Disambiguate deterministically with " #n" suffixes.
function uniqueBucket(raw, seen) {
  let bucket = String(raw).slice(0, 200);
  if (!seen.has(bucket)) { seen.add(bucket); return bucket; }
  for (let n = 2; ; n++) {
    const suffix = ` #${n}`;
    bucket = String(raw).slice(0, 200 - suffix.length) + suffix;
    if (!seen.has(bucket)) { seen.add(bucket); return bucket; }
  }
}

export function createHandler({ store, env = process.env } = {}) {
  if (!store) throw new TypeError('createHandler needs a store.');

  async function createDataset(req, url) {
    const contentType = String(req.headers?.['content-type'] ?? '');
    let name;
    let csv;
    if (contentType.includes('text/csv')) {
      csv = await readBody(req);
      name = url.searchParams.get('name') ?? '';
    } else {
      const body = await readJson(req);
      name = body.name;
      csv = body.csv;
    }
    name = typeof name === 'string' ? name.trim() : '';
    if (name.length < 1 || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new HttpError(400,
        'Dataset name must be 1–120 characters with no control characters.');
    }
    if (typeof csv !== 'string' || csv.trim() === '') {
      throw new HttpError(400, 'Provide CSV text in the "csv" field (or a text/csv body).');
    }
    if ((await store.listDatasets()).length >= MAX_DATASETS) {
      throw new HttpError(409,
        `Dataset cap reached (${MAX_DATASETS}); an admin must delete old datasets first.`);
    }
    let profiled;
    try {
      profiled = profileCsv(csv); // enforces row/column/byte caps
    } catch (err) {
      if (err instanceof CsvError) throw new HttpError(400, err.message);
      throw err;
    }
    const rows = profiled.rows.map((cells) =>
      Object.fromEntries(profiled.headers.map((h, i) => [h, cells[i]])));
    const dataset = await store.createDataset({
      name,
      source: 'upload',
      is_sample: false,
      byte_size: Buffer.byteLength(csv, 'utf8'),
      content_hash: createHash('sha256').update(csv, 'utf8').digest('hex'),
      columns: profiled.columns,
      rows,
    });
    return dataset;
  }

  async function createOrUpdateKpi(req, existingId = null) {
    const body = await readJson(req);
    const defInput = body.definition && typeof body.definition === 'object'
      ? body.definition
      : body;
    let dataset;
    if (existingId === null) {
      const datasetId = parseId(body.dataset_id ?? defInput.dataset_id, 'dataset_id');
      dataset = await store.getDataset(datasetId);
      if (!dataset) throw new HttpError(404, `Dataset ${datasetId} does not exist.`);
    } else {
      const existing = await store.getKpi(existingId);
      if (!existing) throw new HttpError(404, `KPI ${existingId} does not exist.`);
      const claimed = body.dataset_id ?? defInput.dataset_id;
      if (claimed !== undefined && claimed !== null
          && Number(claimed) !== existing.dataset_id) {
        throw new HttpError(400, 'A KPI cannot move to a different dataset.');
      }
      dataset = await store.getDataset(existing.dataset_id);
      if (!dataset) throw new HttpError(404, `Dataset ${existing.dataset_id} does not exist.`);
    }
    const { ok, errors, value } = validateKpiDefinition(defInput, dataset.columns);
    if (!ok) throw new HttpError(400, 'KPI definition is invalid.', { errors });
    if (existingId === null
        && (await store.listKpis(dataset.id)).length >= MAX_KPIS_PER_DATASET) {
      throw new HttpError(409,
        `KPI cap reached for this dataset (${MAX_KPIS_PER_DATASET}); ` +
        'an admin must delete old definitions first.');
    }
    try {
      return existingId === null
        ? await store.createKpi(dataset.id, value)
        : await store.updateKpi(existingId, value);
    } catch (err) {
      if (err instanceof StoreError && err.code === 'duplicate') {
        throw new HttpError(409, err.message);
      }
      throw err;
    }
  }

  async function compute(req) {
    const body = await readJson(req);
    const datasetId = parseId(body.dataset_id, 'dataset_id');
    const dataset = await store.getDataset(datasetId);
    if (!dataset) throw new HttpError(404, `Dataset ${datasetId} does not exist.`);
    const { ok, errors, value } = validateComputeRequest(body);
    if (!ok) throw new HttpError(400, 'Compute request is invalid.', { errors });

    const kpis = [];
    const missing = [];
    for (const id of value.kpi_ids) {
      const kpi = await store.getKpi(id);
      if (!kpi || kpi.dataset_id !== datasetId) missing.push(id);
      else kpis.push(kpi);
    }
    if (missing.length > 0) {
      throw new HttpError(400,
        `KPI id(s) ${missing.join(', ')} do not exist on dataset ${datasetId}.`);
    }

    const rows = await store.getDatasetRows(datasetId);
    const results = computeKpis(rows, kpis, {
      from: value.from, to: value.to, grain: value.grain,
    });
    const values = [];
    for (const r of results) {
      values.push({ kpi_id: r.kpi_id, bucket: 'total', bucket_kind: 'total', value: r.total });
      const seenPeriod = new Set();
      for (const s of r.series) {
        values.push({
          kpi_id: r.kpi_id, bucket: uniqueBucket(s.bucket, seenPeriod),
          bucket_kind: 'period', value: s.value,
        });
      }
      const seenDimension = new Set();
      for (const b of r.breakdown) {
        values.push({
          kpi_id: r.kpi_id, bucket: uniqueBucket(b.bucket, seenDimension),
          bucket_kind: 'dimension', value: b.value,
        });
      }
    }
    if (values.length > MAX_RUN_VALUES) {
      // Bucket explosion (e.g. day grain over decades): refuse before
      // writing a giant run; the fix is a coarser grain/shorter period.
      throw new HttpError(400,
        `This compute would produce ${values.length} values (cap ${MAX_RUN_VALUES}); ` +
        'use a coarser grain or a shorter period.');
    }
    const run = await store.createRun({
      dataset_id: datasetId,
      period_from: value.from,
      period_to: value.to,
      grain: value.grain,
      values,
    });
    return {
      run_id: run.id,
      dataset_id: datasetId,
      is_sample: dataset.is_sample,
      period: { from: value.from, to: value.to },
      grain: value.grain,
      results,
    };
  }

  async function exportCsv(url) {
    const format = url.searchParams.get('format') ?? 'csv';
    if (format !== 'csv') {
      throw new HttpError(400,
        `Export format "${format.slice(0, 40)}" is not supported; use format=csv.`);
    }
    const runId = parseId(url.searchParams.get('run_id'), 'run_id');
    const run = await store.getRun(runId);
    if (!run) throw new HttpError(404, `Run ${runId} does not exist.`);
    const header = ['run_id', 'dataset_id', 'kpi_id', 'kpi_name', 'bucket_kind',
      'bucket', 'value', 'period_from', 'period_to', 'grain'];
    const lines = [header.join(',')];
    for (const v of run.values) {
      lines.push([
        run.id, run.dataset_id, v.kpi_id, v.kpi_name, v.bucket_kind, v.bucket,
        v.value, run.period_from, run.period_to, run.grain,
      ].map(csvEscape).join(','));
    }
    return { runId, text: lines.join('\r\n') + '\r\n' };
  }

  // Route table: [pattern, { METHOD: handler }] — a path match with a
  // wrong method is an honest 405, not a 404.
  const routes = [
    [/^\/health$/, {
      GET: async (req, res) => {
        try {
          const health = await store.health();
          sendJson(res, 200, {
            ok: true, version: VERSION, database: health.kind, status: 'ok',
          });
        } catch {
          sendJson(res, 503, {
            ok: false, version: VERSION, database: store.kind, status: 'unavailable',
          });
        }
      },
    }],
    [/^\/api\/datasets$/, {
      GET: async (req, res) => sendJson(res, 200, { datasets: await store.listDatasets() }),
      POST: async (req, res, url) => sendJson(res, 201, { dataset: await createDataset(req, url) }),
    }],
    [/^\/api\/datasets\/([^/]+)\/profile$/, {
      GET: async (req, res, url, [id]) => {
        const dataset = await store.getDataset(parseId(id, 'dataset id'));
        if (!dataset) throw new HttpError(404, `Dataset ${id} does not exist.`);
        sendJson(res, 200, { dataset });
      },
    }],
    [/^\/api\/datasets\/([^/]+)$/, {
      DELETE: async (req, res, url, [id]) => {
        requireAdmin(req, env);
        const datasetId = parseId(id, 'dataset id');
        if (!(await store.deleteDataset(datasetId))) {
          throw new HttpError(404, `Dataset ${datasetId} does not exist.`);
        }
        sendJson(res, 200, { deleted: true, id: datasetId });
      },
    }],
    [/^\/api\/kpis$/, {
      GET: async (req, res, url) =>
        sendJson(res, 200, { kpis: await store.listKpis(optionalDatasetId(url)) }),
      POST: async (req, res) => sendJson(res, 201, { kpi: await createOrUpdateKpi(req) }),
    }],
    [/^\/api\/kpis\/([^/]+)$/, {
      // Editing a governed definition is admin-gated like deleting
      // one; creating new datasets/KPIs stays open for the demo.
      PUT: async (req, res, url, [id]) => {
        requireAdmin(req, env);
        sendJson(res, 200, { kpi: await createOrUpdateKpi(req, parseId(id, 'kpi id')) });
      },
      DELETE: async (req, res, url, [id]) => {
        requireAdmin(req, env);
        const kpiId = parseId(id, 'kpi id');
        if (!(await store.deleteKpi(kpiId))) {
          throw new HttpError(404, `KPI ${kpiId} does not exist.`);
        }
        sendJson(res, 200, { deleted: true, id: kpiId });
      },
    }],
    [/^\/api\/compute$/, {
      POST: async (req, res) => sendJson(res, 201, await compute(req)),
    }],
    [/^\/api\/runs$/, {
      GET: async (req, res, url) =>
        sendJson(res, 200, { runs: await store.listRuns(optionalDatasetId(url)) }),
    }],
    [/^\/api\/export$/, {
      GET: async (req, res, url) => {
        const { runId, text } = await exportCsv(url);
        send(res, 200, text, 'text/csv; charset=utf-8', {
          'Content-Disposition': `attachment; filename="kpi-run-${runId}.csv"`,
        });
      },
    }],
  ];

  return async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname.length > 1 && url.pathname.endsWith('/')
        ? url.pathname.slice(0, -1)
        : url.pathname;
      const method = String(req.method ?? 'GET').toUpperCase();
      for (const [pattern, methods] of routes) {
        const m = pattern.exec(path);
        if (!m) continue;
        const fn = methods[method];
        if (!fn) {
          sendError(res, 405, `Method ${method} is not allowed on ${path}.`, {},
            { Allow: Object.keys(methods).join(', ') });
          return;
        }
        await fn(req, res, url, m.slice(1));
        return;
      }
      sendError(res, 404, `No route for ${method} ${path}.`);
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.message, err.extra);
      } else if (err instanceof StoreError && err.code === 'duplicate') {
        sendError(res, 409, err.message);
      } else if (err instanceof StoreError && err.code === 'not_found') {
        sendError(res, 404, err.message);
      } else {
        // Honest but not leaky: no stack, no env, no admin code.
        console.error('kpi-command-center api error:', err?.message ?? err);
        sendError(res, 500, 'Internal server error.');
      }
    }
  };
}

// ------------------------------------------------------- default export

let defaultHandlerPromise = null;

function buildDefaultHandler() {
  if (!defaultHandlerPromise) {
    defaultHandlerPromise = (async () => {
      const store = process.env.DATABASE_URL
        ? createPgStore()
        : createMemoryStore(); // local SAMPLE mode; /health says so
      await store.init();
      await seedSample(store);
      return createHandler({ store, env: process.env });
    })().catch((err) => {
      defaultHandlerPromise = null; // retry on next request, don't wedge
      throw err;
    });
  }
  return defaultHandlerPromise;
}

export default async function handler(req, res) {
  try {
    const fn = await buildDefaultHandler();
    await fn(req, res);
  } catch (err) {
    console.error('kpi-command-center startup error:', err?.message ?? err);
    sendError(res, 503, 'Service is starting up or its database is unavailable.');
  }
}
