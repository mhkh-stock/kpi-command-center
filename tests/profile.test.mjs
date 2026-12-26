import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, profileCsv, inferType, CsvError } from '../lib/profile.mjs';

test('parses plain CSV, trims cells, empty cell becomes null', () => {
  const { headers, rows } = parseCsv('date,region,revenue\n2025-01-01, North ,100.5\n2025-01-02,South,\n');
  assert.deepEqual(headers, ['date', 'region', 'revenue']);
  assert.deepEqual(rows, [['2025-01-01', 'North', '100.5'], ['2025-01-02', 'South', null]]);
});

test('quoted commas, escaped quotes, embedded newline', () => {
  const { rows } = parseCsv('name,note\n"Acme, Inc","said ""hi""\nthen left"\nBeta,plain\n');
  assert.deepEqual(rows[0], ['Acme, Inc', 'said "hi"\nthen left']);
  assert.deepEqual(rows[1], ['Beta', 'plain']);
});

test('CRLF, BOM and blank lines are handled', () => {
  const { headers, rows } = parseCsv('﻿a,b\r\n1,2\r\n\r\n3,4\r\n');
  assert.deepEqual(headers, ['a', 'b']);
  assert.equal(rows.length, 2);
});

test('duplicate headers rejected (case-insensitive)', () => {
  assert.throws(() => parseCsv('Revenue,revenue\n1,2\n'), CsvError);
  assert.throws(() => parseCsv('Revenue,revenue\n1,2\n'), /Duplicate header/);
});

test('empty header and empty input rejected', () => {
  assert.throws(() => parseCsv('a,,c\n1,2,3\n'), /Header 2 is empty/);
  assert.throws(() => parseCsv('   \n'), /empty/);
  assert.throws(() => parseCsv(''), /empty/);
});

test('ragged rows rejected with line number', () => {
  assert.throws(() => parseCsv('a,b,c\n1,2,3\n4,5\n'), /Line 3 has 2 field/);
  assert.throws(() => parseCsv('a,b\n1,2,3\n'), /Line 2 has 3 field/);
});

test('unterminated quote rejected', () => {
  assert.throws(() => parseCsv('a,b\n"oops,2\n'), /Unterminated quoted field/);
});

test('row cap enforced', () => {
  const csv = 'a\n' + '1\n'.repeat(5);
  assert.throws(() => parseCsv(csv, { maxRows: 3 }), /cap is 3/);
});

test('type inference: number, date, boolean, text, mixed, all-null', () => {
  assert.equal(inferType(['1', '-2.5', '3e4', '.5']), 'number');
  assert.equal(inferType(['2025-01-01', '2025-12-31']), 'date');
  assert.equal(inferType(['true', 'FALSE']), 'boolean');
  assert.equal(inferType(['North', 'South']), 'text');
  assert.equal(inferType(['1', 'two']), 'text');
  assert.equal(inferType(['2025-02-30']), 'text'); // not a real calendar date
  assert.equal(inferType(['NaN', 'Infinity']), 'text'); // never numbers here
  assert.equal(inferType([null, null]), 'text');
  assert.equal(inferType(['1,000']), 'text'); // thousands separators not guessed
});

test('profile: nulls, distinct, min/max, samples per type', () => {
  const { columns, row_count } = profileCsv(
    'date,region,revenue,active\n' +
    '2025-01-02,North,200,true\n' +
    '2025-01-01,South,,false\n' +
    '2025-01-03,North,50,true\n');
  assert.equal(row_count, 3);
  const byName = Object.fromEntries(columns.map((c) => [c.name, c]));
  assert.equal(byName.date.inferred_type, 'date');
  assert.equal(byName.date.min_value, '2025-01-01');
  assert.equal(byName.date.max_value, '2025-01-03');
  assert.equal(byName.region.distinct_count, 2);
  assert.deepEqual(byName.region.sample_values, ['North', 'South']);
  assert.equal(byName.revenue.inferred_type, 'number');
  assert.equal(byName.revenue.null_count, 1);
  assert.equal(byName.revenue.min_value, '50');
  assert.equal(byName.revenue.max_value, '200');
  assert.equal(byName.active.inferred_type, 'boolean');
  assert.equal(byName.active.min_value, 'false');
  assert.equal(byName.active.max_value, 'true');
  assert.equal(byName.date.position, 0);
});

test('profile: all-null column has null min/max and no samples', () => {
  const { columns } = profileCsv('a,b\n1,\n2,\n');
  assert.equal(columns[1].null_count, 2);
  assert.equal(columns[1].min_value, null);
  assert.deepEqual(columns[1].sample_values, []);
});

test('header-only CSV profiles to zero rows', () => {
  const { row_count, columns } = profileCsv('a,b\n');
  assert.equal(row_count, 0);
  assert.equal(columns.length, 2);
});
