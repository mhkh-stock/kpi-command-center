import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  generateSampleRows, rowsToCsv, sampleTotals, SAMPLE_KPI_DEFINITIONS,
} from '../scripts/generate-sample.mjs';
import { profileCsv } from '../lib/profile.mjs';
import { validateKpiDefinition } from '../lib/kpi-validator.mjs';
import { checkSchema } from '../scripts/check-schema.mjs';

test('SAMPLE generator is deterministic (same seed, identical CSV)', () => {
  assert.equal(rowsToCsv(generateSampleRows()), rowsToCsv(generateSampleRows()));
  assert.notEqual(rowsToCsv(generateSampleRows(1)), rowsToCsv(generateSampleRows(2)));
});

test('SAMPLE shape: 12 months x 4 regions x 3 categories', () => {
  const rows = generateSampleRows();
  assert.equal(rows.length, 365 * 4 * 3);
  assert.equal(rows[0].date, '2025-01-01');
  assert.equal(rows[rows.length - 1].date, '2025-12-31');
  assert.equal(new Set(rows.map((r) => r.region)).size, 4);
  assert.equal(new Set(rows.map((r) => r.category)).size, 3);
});

test('SAMPLE row invariants reconcile', () => {
  for (const r of generateSampleRows()) {
    assert.ok(r.revenue > r.cost && r.cost > 0, JSON.stringify(r));
    assert.ok(Math.abs(r.gross_profit - (r.revenue - r.cost)) < 0.011);
    assert.ok(r.customers <= r.orders && r.orders < r.sessions);
    assert.ok(r.units >= r.orders && r.orders >= 1);
  }
});

test('SAMPLE headline totals (seeded, exact)', () => {
  const t = sampleTotals(generateSampleRows());
  assert.equal(t.row_count, 4380);
  assert.equal(t.orders, 212177);
  assert.equal(t.revenue, 23154706.72);
  assert.equal(t.cost, 15240187.01);
  assert.equal(t.gross_profit, 7914519.71);
  assert.equal(t.margin_pct, 34.18);
  assert.equal(t.avg_order_value, 109.13);
  assert.equal(t.conversion_pct, 3.71);
  // Totals recomputed independently from the CSV text must match.
  const { rows } = profileCsv(rowsToCsv(generateSampleRows()));
  const revIdx = 6;
  const csvRevenue = Math.round(rows.reduce((a, r) => a + Number(r[revIdx]), 0) * 100) / 100;
  assert.equal(csvRevenue, t.revenue);
});

test('SAMPLE CSV profiles with expected types', () => {
  const { columns, row_count } = profileCsv(rowsToCsv(generateSampleRows()));
  assert.equal(row_count, 4380);
  const types = Object.fromEntries(columns.map((c) => [c.name, c.inferred_type]));
  assert.deepEqual(types, {
    date: 'date', region: 'text', category: 'text', channel: 'text',
    orders: 'number', units: 'number', revenue: 'number', cost: 'number',
    gross_profit: 'number', customers: 'number', sessions: 'number',
  });
  assert.ok(columns.every((c) => c.null_count === 0));
});

test('every governed SAMPLE KPI passes the validator', () => {
  const { columns } = profileCsv(rowsToCsv(generateSampleRows()));
  assert.equal(SAMPLE_KPI_DEFINITIONS.length, 6);
  for (const kpi of SAMPLE_KPI_DEFINITIONS) {
    const r = validateKpiDefinition(kpi, columns);
    assert.equal(r.ok, true, `${kpi.name}: ${r.errors.join('; ')}`);
    assert.equal(kpi.owner, 'SAMPLE');
  }
});

test('schema.sql passes the static structure check', async () => {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.deepEqual(checkSchema(sql), []);
});

test('schema check catches a dropped table / constraint', () => {
  const broken = 'CREATE TABLE IF NOT EXISTS datasets (\n  id BIGSERIAL\n);';
  const problems = checkSchema(broken);
  assert.ok(problems.length > 5);
  assert.ok(problems.some((p) => p.includes('kpi_definitions')));
});
