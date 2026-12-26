import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateKpiDefinition, validateComputeRequest } from '../lib/kpi-validator.mjs';

const COLUMNS = [
  { name: 'date', inferred_type: 'date' },
  { name: 'region', inferred_type: 'text' },
  { name: 'revenue', inferred_type: 'number' },
  { name: 'orders', inferred_type: 'number' },
  { name: 'active', inferred_type: 'boolean' },
];

test('accepts a governed sum KPI and normalises it', () => {
  const r = validateKpiDefinition({
    name: ' Total Revenue ', aggregation: 'sum', measure_column: 'revenue',
    date_column: 'date', dimension_column: 'region', grain: 'month',
    target_value: '1000', unit: 'PKR', owner: 'Hashir',
  }, COLUMNS);
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.value.name, 'Total Revenue');
  assert.equal(r.value.target_value, 1000);
  assert.equal(r.value.ratio_denominator_column, null);
});

test('accepts ratio and count shapes', () => {
  const ratio = validateKpiDefinition({
    name: 'AOV', aggregation: 'ratio', measure_column: 'revenue',
    ratio_denominator_column: 'orders',
  }, COLUMNS);
  assert.equal(ratio.ok, true, ratio.errors.join('; '));
  assert.equal(ratio.value.grain, 'month'); // default

  const count = validateKpiDefinition({ name: 'Rows', aggregation: 'count' }, COLUMNS);
  assert.equal(count.ok, true, count.errors.join('; '));
  assert.equal(count.value.measure_column, null);
});

test('rejects SQL injection attempts in every field', () => {
  const attempts = [
    { name: 'x', aggregation: 'sum; DROP TABLE datasets; --', measure_column: 'revenue' },
    { name: 'x', aggregation: 'sum', measure_column: 'revenue); DROP TABLE datasets; --' },
    { name: 'x', aggregation: 'sum', measure_column: "revenue' OR '1'='1" },
    { name: 'x', aggregation: 'ratio', measure_column: 'revenue',
      ratio_denominator_column: '(SELECT 1)' },
    { name: 'x', aggregation: 'sum', measure_column: 'revenue',
      date_column: 'date; DELETE FROM kpi_runs' },
    { name: 'x', aggregation: 'sum', measure_column: 'revenue', grain: 'month; --' },
  ];
  for (const def of attempts) {
    const r = validateKpiDefinition(def, COLUMNS);
    assert.equal(r.ok, false, JSON.stringify(def));
    assert.equal(r.value, null);
  }
});

test('rejects unknown columns and wrong types for roles', () => {
  const cases = [
    [{ name: 'x', aggregation: 'sum', measure_column: 'profit' }, /not a column/],
    [{ name: 'x', aggregation: 'sum', measure_column: 'region' }, /type text/],
    [{ name: 'x', aggregation: 'sum', measure_column: 'revenue', date_column: 'region' }, /must be date/],
    [{ name: 'x', aggregation: 'sum', measure_column: 'revenue', dimension_column: 'revenue' }, /must be text or boolean/],
  ];
  for (const [def, pattern] of cases) {
    const r = validateKpiDefinition(def, COLUMNS);
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), pattern);
  }
});

test('rejects broken formula shapes', () => {
  const cases = [
    { name: 'x', aggregation: 'ratio', measure_column: 'revenue' }, // no denominator
    { name: 'x', aggregation: 'ratio', measure_column: 'revenue', ratio_denominator_column: 'revenue' },
    { name: 'x', aggregation: 'count', measure_column: 'revenue' },
    { name: 'x', aggregation: 'avg' }, // no measure
    { name: 'x', aggregation: 'sum', measure_column: 'revenue', ratio_denominator_column: 'orders' },
    { name: '', aggregation: 'sum', measure_column: 'revenue' },
    { name: 'x'.repeat(81), aggregation: 'sum', measure_column: 'revenue' },
    { name: 'x', aggregation: 'median', measure_column: 'revenue' },
    { name: 'x', aggregation: 'sum', measure_column: 'revenue', target_value: 'abc' },
    { name: 'x', aggregation: 'sum', measure_column: 'revenue', target_value: Infinity },
  ];
  for (const def of cases) {
    assert.equal(validateKpiDefinition(def, COLUMNS).ok, false, JSON.stringify(def));
  }
});

test('boolean dimension is allowed; empty profile rejected', () => {
  const r = validateKpiDefinition({
    name: 'Rev by active', aggregation: 'sum', measure_column: 'revenue',
    dimension_column: 'active',
  }, COLUMNS);
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(validateKpiDefinition({ name: 'x', aggregation: 'count' }, []).ok, false);
  assert.equal(validateKpiDefinition(null, COLUMNS).ok, false);
});

test('compute request: valid, deduped, defaults', () => {
  const r = validateComputeRequest({ kpi_ids: [3, 3, 1], from: '2025-01-01', to: '2025-12-31' });
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual(r.value.kpi_ids, [3, 1]);
  assert.equal(r.value.grain, 'month');
});

test('compute request: rejects bad ids, dates, grain, reversed period', () => {
  const cases = [
    { kpi_ids: [] },
    { kpi_ids: ['1; DROP TABLE kpi_runs'] },
    { kpi_ids: [0] },
    { kpi_ids: [1.5] },
    { kpi_ids: Array.from({ length: 51 }, (_, i) => i + 1) },
    { kpi_ids: [1], from: '2025-13-01' },
    { kpi_ids: [1], from: '01/01/2025' },
    { kpi_ids: [1], from: '2025-12-31', to: '2025-01-01' },
    { kpi_ids: [1], grain: 'year' },
  ];
  for (const req of cases) {
    assert.equal(validateComputeRequest(req).ok, false, JSON.stringify(req));
  }
});
