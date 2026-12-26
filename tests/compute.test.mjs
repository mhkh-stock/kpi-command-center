import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketKey, computeKpi, computeKpis, isoWeekKey, parseDateCell, parseMeasureCell } from '../lib/compute.mjs';

const kpi = (over = {}) => ({
  id: 1, name: 'Revenue', aggregation: 'sum', measure_column: 'revenue',
  ratio_denominator_column: null, date_column: 'date', dimension_column: null,
  grain: 'month', target_value: null, unit: '', owner: '', description: '',
  ...over,
});
const rows = [
  { date: '2025-01-01', region: 'North', revenue: '100', orders: '4' },
  { date: '2025-01-15', region: 'South', revenue: '50', orders: '0' },
  { date: '2025-02-01', region: 'North', revenue: null, orders: '2' },
  { date: '2025-02-10', region: null, revenue: 'abc', orders: '3' },
  { date: 'not-a-date', region: 'North', revenue: '999', orders: '9' },
  { date: '2025-02-20', region: 'South', revenue: '25.5', orders: '1' },
];

test('sum: null/non-numeric measures skipped+counted, bad dates excluded+counted', () => {
  const r = computeKpi(rows, kpi());
  assert.equal(r.total, 175.5);
  assert.equal(r.diagnostics.rows_considered, 6);
  assert.equal(r.diagnostics.rows_included, 5);
  assert.equal(r.diagnostics.skipped_date, 1);
  assert.equal(r.diagnostics.skipped_measure, 2);
  assert.deepEqual(r.series.map((s) => [s.bucket, s.value]),
    [['2025-01', 150], ['2025-02', 25.5]]);
});

test('period bounds are inclusive; boundary days count', () => {
  const r = computeKpi(rows, kpi(), { from: '2025-01-15', to: '2025-02-01' });
  assert.equal(r.total, 50); // 01-15 in, 02-01 null measure, 01-01/02-10/02-20 out
  assert.equal(r.diagnostics.rows_included, 2);
  const empty = computeKpi(rows, kpi(), { from: '2026-01-01', to: '2026-01-31' });
  assert.equal(empty.total, null); // no data is not zero
  assert.deepEqual(empty.series, []);
});

test('count counts rows, avg/min/max skip bad measures', () => {
  assert.equal(computeKpi(rows, kpi({ aggregation: 'count', measure_column: null })).total, 5);
  assert.equal(computeKpi(rows, kpi({ aggregation: 'avg' })).total, 175.5 / 3);
  assert.equal(computeKpi(rows, kpi({ aggregation: 'min' })).total, 25.5);
  assert.equal(computeKpi(rows, kpi({ aggregation: 'max' })).total, 100);
  const none = computeKpi([{ date: '2025-01-01', revenue: null }], kpi({ aggregation: 'avg' }));
  assert.equal(none.total, null);
});

test('ratio = sum(num)/sum(den); zero denominator is null, never Infinity/NaN', () => {
  const aov = kpi({ aggregation: 'ratio', measure_column: 'revenue', ratio_denominator_column: 'orders' });
  const r = computeKpi(rows, aov);
  // Valid pairs only: (100,4),(50,0),(25.5,1) -> 175.5/5
  assert.equal(r.total, 35.1);
  assert.equal(r.diagnostics.skipped_measure, 2);
  const zeroDen = computeKpi(
    [{ date: '2025-01-01', revenue: '10', orders: '0' }], aov);
  assert.equal(zeroDen.total, null);
  const negDen = computeKpi(
    [{ date: '2025-01-01', revenue: '10', orders: '-4' }], aov);
  assert.equal(negDen.total, -2.5);
});

test('dimension breakdown: sorted, null group last labelled (null)', () => {
  const r = computeKpi(rows, kpi({ dimension_column: 'region' }));
  assert.deepEqual(r.breakdown.map((b) => [b.bucket, b.value]),
    [['North', 100], ['South', 75.5], ['(null)', null]]);
});

test('day grain buckets and deterministic ordering regardless of input order', () => {
  const shuffled = [...rows].reverse();
  const a = computeKpi(rows, kpi(), { grain: 'day' });
  const b = computeKpi(shuffled, kpi(), { grain: 'day' });
  assert.deepEqual(a.series, b.series);
  assert.deepEqual(a.series.map((s) => s.bucket),
    ['2025-01-01', '2025-01-15', '2025-02-01', '2025-02-10', '2025-02-20']);
});

test('ISO week grain across year boundary', () => {
  assert.equal(isoWeekKey('2025-12-29'), '2026-W01'); // Monday
  assert.equal(isoWeekKey('2023-01-01'), '2022-W52'); // Sunday
  assert.equal(isoWeekKey('2025-01-01'), '2025-W01');
  assert.equal(isoWeekKey('2020-12-31'), '2020-W53');
  assert.equal(bucketKey('2025-03-09', 'month'), '2025-03');
  const r = computeKpi([
    { date: '2025-12-28', revenue: '1' }, // 2025-W52
    { date: '2025-12-29', revenue: '2' }, // 2026-W01
    { date: '2026-01-04', revenue: '4' }, // 2026-W01
  ], kpi(), { grain: 'week' });
  assert.deepEqual(r.series.map((s) => [s.bucket, s.value]),
    [['2025-W52', 1], ['2026-W01', 6]]);
});

test('no date column: period not applied, no series, all rows count', () => {
  const r = computeKpi(rows, kpi({ date_column: null }),
    { from: '2025-01-01', to: '2025-01-31' });
  assert.equal(r.period_applied, false);
  assert.deepEqual(r.series, []);
  assert.equal(r.total, 1174.5); // includes the bad-date row: no date filter exists
  assert.equal(r.diagnostics.skipped_date, 0);
});

test('RAG vs target: green/amber/red, no target, zero and negative targets', () => {
  const at = (total, target) => computeKpi(
    [{ date: '2025-01-01', revenue: String(total) }], kpi({ target_value: target }));
  assert.equal(at(100, 100).rag, 'green');
  assert.equal(at(95, 100).rag, 'amber');
  assert.equal(at(90, 100).rag, 'amber');
  assert.equal(at(89, 100).rag, 'red');
  assert.equal(at(100, null).rag, null);
  assert.equal(at(100, 100).ratio_to_target, 1);
  assert.equal(at(5, 0).rag, 'green');
  assert.equal(at(5, 0).ratio_to_target, null); // never Infinity
  assert.equal(at(-95, -100).rag, 'green');
  assert.equal(at(-105, -100).rag, 'amber');
  assert.equal(at(-120, -100).rag, 'red');
});

test('strict date/measure parsing', () => {
  assert.equal(parseDateCell('2025-02-30'), null);
  assert.equal(parseDateCell('2025-2-3'), null);
  assert.equal(parseDateCell('2025-02-03T10:30:00'), '2025-02-03');
  assert.equal(parseDateCell(20250203), null);
  assert.equal(parseMeasureCell('1,000'), null);
  assert.equal(parseMeasureCell(' 12.5 '), 12.5);
  assert.equal(parseMeasureCell('1e3'), 1000);
  assert.equal(parseMeasureCell('NaN'), null);
  assert.equal(parseMeasureCell('Infinity'), null);
  assert.equal(parseMeasureCell(true), null);
  assert.equal(parseMeasureCell(7), 7);
  assert.equal(parseMeasureCell(Number.NaN), null);
});

test('invalid inputs throw instead of guessing', () => {
  assert.throws(() => computeKpi(rows, kpi({ aggregation: 'median' })), RangeError);
  assert.throws(() => computeKpi(rows, kpi(), { grain: 'quarter' }), RangeError);
  assert.throws(() => computeKpi(rows, kpi(), { from: '2025-13-01' }), RangeError);
  assert.throws(() => computeKpi(rows, kpi(), { from: '2025-02-01', to: '2025-01-01' }), RangeError);
  assert.throws(() => computeKpi('nope', kpi()), TypeError);
});

test('computeKpis keeps input order; -0 normalised', () => {
  const out = computeKpis([{ date: '2025-01-01', revenue: '-0' }],
    [kpi({ id: 2, name: 'B' }), kpi({ id: 1, name: 'A' })]);
  assert.deepEqual(out.map((r) => r.kpi_id), [2, 1]);
  assert.equal(Object.is(out[0].total, -0), false);
  assert.equal(out[0].total, 0);
});

test('avg of huge finite values does not overflow to null; tz-suffixed dates are not date cells', () => {
  const big = computeKpi(
    [{ date: '2025-01-01', revenue: '1e308' }, { date: '2025-01-02', revenue: '1e308' }],
    kpi({ aggregation: 'avg' }));
  assert.equal(big.total, 1e308);
  assert.equal(parseDateCell('2025-01-01T10:00:00Z'), null); // profile.mjs shape only
});
