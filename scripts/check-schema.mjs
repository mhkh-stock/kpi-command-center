// Static sanity check for db/schema.sql — no database needed.
//
// This does NOT prove the SQL runs on Postgres (that proof comes at the
// Neon deploy step, 26 Dec). It proves the file still contains every
// table/column/constraint the design promises, so an accidental edit
// cannot silently drop part of the model. Run: node scripts/check-schema.mjs

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REQUIRED = {
  datasets: ['id', 'name', 'source', 'is_sample', 'row_count', 'column_count',
    'byte_size', 'content_hash', 'created_at'],
  dataset_columns: ['id', 'dataset_id', 'position', 'name', 'inferred_type',
    'null_count', 'distinct_count', 'min_value', 'max_value', 'sample_values'],
  dataset_rows: ['id', 'dataset_id', 'row_index', 'data'],
  kpi_definitions: ['id', 'dataset_id', 'name', 'description', 'aggregation',
    'measure_column', 'ratio_denominator_column', 'date_column',
    'dimension_column', 'grain', 'target_value', 'unit', 'owner',
    'created_at', 'updated_at'],
  kpi_runs: ['id', 'dataset_id', 'period_from', 'period_to', 'grain', 'created_at'],
  kpi_run_values: ['id', 'run_id', 'kpi_id', 'bucket', 'bucket_kind', 'value'],
};

export const REQUIRED_FRAGMENTS = [
  "source IN ('upload', 'sample')",
  'row_count BETWEEN 0 AND 50000',
  'byte_size BETWEEN 0 AND 5242880',
  "inferred_type IN ('number', 'date', 'text', 'boolean')",
  "'sum', 'count', 'avg', 'min', 'max', 'ratio'",
  "grain IN ('day', 'week', 'month')",
  "bucket_kind IN ('total', 'period', 'dimension')",
  'ON DELETE CASCADE',
  'UNIQUE (dataset_id, name)',
  'UNIQUE (run_id, kpi_id, bucket_kind, bucket)',
];

export function checkSchema(sql) {
  const problems = [];
  for (const [table, columns] of Object.entries(REQUIRED)) {
    const m = new RegExp(
      `CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(sql);
    if (!m) { problems.push(`missing CREATE TABLE IF NOT EXISTS ${table}`); continue; }
    for (const col of columns) {
      if (!new RegExp(`^\\s+${col}\\s`, 'm').test(m[1])) {
        problems.push(`${table} is missing column ${col}`);
      }
    }
  }
  for (const frag of REQUIRED_FRAGMENTS) {
    if (!sql.includes(frag)) problems.push(`missing required fragment: ${frag}`);
  }
  // Balanced parentheses outside strings/comments — crude but catches truncation.
  const stripped = sql.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''");
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth < 0) { problems.push('unbalanced parentheses (extra closing)'); break; }
  }
  if (depth !== 0) problems.push(`unbalanced parentheses (depth ${depth} at end)`);
  return problems;
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const sql = await readFile(join(here, '..', 'db', 'schema.sql'), 'utf8');
  const problems = checkSchema(sql);
  if (problems.length > 0) {
    console.error('schema.sql check FAILED:\n- ' + problems.join('\n- '));
    process.exit(1);
  }
  console.log(`schema.sql static check OK: ${Object.keys(REQUIRED).length} tables, ` +
    `${Object.values(REQUIRED).flat().length} required columns, ` +
    `${REQUIRED_FRAGMENTS.length} required constraints/fragments.`);
  console.log('Note: static check only — live Postgres proof comes at Neon deploy.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
