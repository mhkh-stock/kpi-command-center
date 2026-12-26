// Pure KPI computation over in-memory rows.
//
// Rows are plain objects (column name -> string | number | boolean |
// null), exactly as stored in dataset_rows JSONB / produced from CSV.
// KPI definitions are the validated value shape from
// lib/kpi-validator.mjs — this module trusts that shape but still
// refuses unknown aggregations/grains rather than guessing.
//
// Semantics (documented, tested):
// - Period filter applies only when the KPI has a date_column; from/to
//   are inclusive YYYY-MM-DD bounds. Rows whose date cell is missing or
//   not a strict ISO date are excluded and counted (skipped_date).
//   Without a date_column, period_applied is false and all rows count.
// - Measure cells that are null/empty/non-numeric/non-finite are
//   skipped and counted (skipped_measure), never treated as 0.
// - ratio = sum(numerator) / sum(denominator) over rows where BOTH
//   cells are valid numbers; zero denominator (or no valid rows)
//   yields null — never Infinity/NaN.
// - Empty aggregation set: count = 0; sum/avg/min/max/ratio = null
//   (SQL-like: no data is not zero data).
// - Period buckets: day YYYY-MM-DD, month YYYY-MM, week ISO-8601
//   YYYY-Www (ISO week-year, so 2025-12-29 -> 2026-W01). Only buckets
//   containing included rows appear, sorted chronologically.
// - Dimension breakdown: one entry per distinct value, sorted by value
//   (codepoint order) with the null group last, labelled "(null)".
// - RAG vs target assumes higher-is-better (v1 has no direction flag):
//   green >= target, amber >= target - 10% of |target|, else red.
//   No target or null total -> rag null.
// - No rounding: raw finite numbers out; -0 is normalised to 0.

import { AGGREGATIONS, GRAINS } from './kpi-validator.mjs';
import { isNumberValue } from './profile.mjs';

const DATE_CELL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$/; // same shape profile.mjs calls a date
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Strict ISO date cell -> 'YYYY-MM-DD' or null. Rejects 2025-02-30. */
export function parseDateCell(value) {
  if (typeof value !== 'string') return null;
  const m = DATE_CELL_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d] = m;
  const dt = new Date(Date.UTC(+y, +mo - 1, +d));
  if (dt.getUTCFullYear() !== +y || dt.getUTCMonth() !== +mo - 1 || dt.getUTCDate() !== +d) {
    return null;
  }
  return `${y}-${mo}-${d}`;
}

function assertDay(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !DAY_RE.test(value) || parseDateCell(value) !== value) {
    throw new RangeError(`${label} must be a valid YYYY-MM-DD date or null.`);
  }
  return value;
}

/** Numeric cell -> finite number, or null when missing/non-numeric. */
export function parseMeasureCell(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '' || !isNumberValue(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null; // null, boolean, object, undefined: not a measure
}

/** ISO-8601 week bucket key 'YYYY-Www' for a 'YYYY-MM-DD' day. */
export function isoWeekKey(day) {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  // Shift to the Thursday of this week; its year is the ISO week-year.
  const dow = (date.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  date.setUTCDate(date.getUTCDate() - dow + 3);
  const isoYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const fdow = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - fdow + 3);
  const week = 1 + Math.round((date - firstThursday) / (7 * 24 * 3600 * 1000));
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

export function bucketKey(day, grain) {
  if (grain === 'day') return day;
  if (grain === 'month') return day.slice(0, 7);
  if (grain === 'week') return isoWeekKey(day);
  throw new RangeError(`Grain must be one of: ${GRAINS.join(', ')}.`);
}

const cleanZero = (n) => (n === 0 ? 0 : n);

/**
 * Aggregate one group of rows for a KPI.
 * Returns { value, rows, skipped_measure }.
 */
function aggregate(rows, kpi) {
  const agg = kpi.aggregation;
  if (agg === 'count') return { value: rows.length, rows: rows.length, skipped_measure: 0 };

  let skipped = 0;
  if (agg === 'ratio') {
    let num = 0;
    let den = 0;
    let used = 0;
    for (const row of rows) {
      const n = parseMeasureCell(row[kpi.measure_column]);
      const d = parseMeasureCell(row[kpi.ratio_denominator_column]);
      if (n === null || d === null) { skipped++; continue; }
      num += n; den += d; used++;
    }
    const value = used === 0 || den === 0 ? null : cleanZero(num / den);
    return { value: value !== null && Number.isFinite(value) ? value : null, rows: rows.length, skipped_measure: skipped };
  }

  const values = [];
  for (const row of rows) {
    const n = parseMeasureCell(row[kpi.measure_column]);
    if (n === null) { skipped++; continue; }
    values.push(n);
  }
  if (values.length === 0) return { value: null, rows: rows.length, skipped_measure: skipped };
  let value;
  if (agg === 'sum') value = values.reduce((a, b) => a + b, 0);
  else if (agg === 'avg') {
    // Incremental mean: sum/length overflows for huge finite values.
    value = 0;
    values.forEach((v, i) => { value += (v - value) / (i + 1); });
  } else if (agg === 'min') value = values.reduce((a, b) => Math.min(a, b), Infinity);
  else if (agg === 'max') value = values.reduce((a, b) => Math.max(a, b), -Infinity);
  else throw new RangeError(`Aggregation must be one of: ${AGGREGATIONS.join(', ')}.`);
  return {
    value: Number.isFinite(value) ? cleanZero(value) : null,
    rows: rows.length,
    skipped_measure: skipped,
  };
}

function ragFor(total, target) {
  if (total === null || target === null || target === undefined) {
    return { rag: null, ratio_to_target: null };
  }
  const ratio = target !== 0 ? cleanZero(total / target) : null;
  let rag;
  if (total >= target) rag = 'green';
  else if (total >= target - 0.1 * Math.abs(target)) rag = 'amber';
  else rag = 'red';
  return { rag, ratio_to_target: ratio !== null && Number.isFinite(ratio) ? ratio : null };
}

/**
 * Compute one KPI over rows.
 * @param {Array<object>} rows
 * @param {object} kpi validated definition (validator value shape;
 *   may also carry id/dataset_id, passed through untouched)
 * @param {{from?:string|null,to?:string|null,grain?:string}} [options]
 * @returns {{kpi_id, name, aggregation, grain, period_applied, total,
 *   target_value, rag, ratio_to_target,
 *   series: Array<{bucket,value,rows,skipped_measure}>,
 *   breakdown: Array<{bucket,value,rows,skipped_measure}>,
 *   diagnostics: {rows_considered, rows_included, skipped_date,
 *                 skipped_measure}}}
 */
export function computeKpi(rows, kpi, options = {}) {
  if (!Array.isArray(rows)) throw new TypeError('Rows must be an array of objects.');
  if (!kpi || typeof kpi !== 'object') throw new TypeError('KPI definition must be an object.');
  if (!AGGREGATIONS.includes(kpi.aggregation)) {
    throw new RangeError(`Aggregation must be one of: ${AGGREGATIONS.join(', ')}.`);
  }
  const grain = options.grain ?? kpi.grain ?? 'month';
  if (!GRAINS.includes(grain)) throw new RangeError(`Grain must be one of: ${GRAINS.join(', ')}.`);
  const from = assertDay(options.from ?? null, 'Period start');
  const to = assertDay(options.to ?? null, 'Period end');
  if (from && to && from > to) throw new RangeError('Period start must be on or before period end.');

  const periodApplied = Boolean(kpi.date_column);
  const included = []; // { row, day|null }
  let skippedDate = 0;
  for (const row of rows) {
    const safeRow = row && typeof row === 'object' ? row : {};
    if (!periodApplied) { included.push({ row: safeRow, day: null }); continue; }
    const day = parseDateCell(safeRow[kpi.date_column]);
    if (day === null) { skippedDate++; continue; }
    if (from && day < from) continue;
    if (to && day > to) continue;
    included.push({ row: safeRow, day });
  }

  const totalAgg = aggregate(included.map((e) => e.row), kpi);

  // Period series (only meaningful with a date column).
  const series = [];
  if (periodApplied) {
    const byBucket = new Map();
    for (const e of included) {
      const key = bucketKey(e.day, grain);
      if (!byBucket.has(key)) byBucket.set(key, []);
      byBucket.get(key).push(e.row);
    }
    for (const key of [...byBucket.keys()].sort()) {
      const a = aggregate(byBucket.get(key), kpi);
      series.push({ bucket: key, value: a.value, rows: a.rows, skipped_measure: a.skipped_measure });
    }
  }

  // Dimension breakdown over the same included rows.
  const breakdown = [];
  if (kpi.dimension_column) {
    const byDim = new Map(); // key string|null -> rows
    for (const e of included) {
      const raw = e.row[kpi.dimension_column];
      const key = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')
        ? null
        : String(raw);
      if (!byDim.has(key)) byDim.set(key, []);
      byDim.get(key).push(e.row);
    }
    const keys = [...byDim.keys()].sort((a, b) => {
      if (a === null) return 1;
      if (b === null) return -1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const key of keys) {
      const a = aggregate(byDim.get(key), kpi);
      breakdown.push({
        bucket: key ?? '(null)',
        value: a.value,
        rows: a.rows,
        skipped_measure: a.skipped_measure,
      });
    }
  }

  const target = typeof kpi.target_value === 'number' && Number.isFinite(kpi.target_value)
    ? kpi.target_value
    : null;
  const { rag, ratio_to_target } = ragFor(totalAgg.value, target);

  return {
    kpi_id: kpi.id ?? null,
    name: kpi.name ?? null,
    aggregation: kpi.aggregation,
    grain,
    period_applied: periodApplied,
    total: totalAgg.value,
    target_value: target,
    rag,
    ratio_to_target,
    series,
    breakdown,
    diagnostics: {
      rows_considered: rows.length,
      rows_included: included.length,
      skipped_date: skippedDate,
      skipped_measure: totalAgg.skipped_measure,
    },
  };
}

/** Compute several KPIs over the same rows/period, input order kept. */
export function computeKpis(rows, kpis, options = {}) {
  if (!Array.isArray(kpis)) throw new TypeError('KPIs must be an array.');
  return kpis.map((kpi) => computeKpi(rows, kpi, options));
}
