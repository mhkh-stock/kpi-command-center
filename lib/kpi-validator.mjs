// Governed KPI formula validation — the whitelist.
//
// A KPI formula is NEVER free-text SQL. It is built only from:
//   aggregation ∈ {sum, count, avg, min, max, ratio}
//   column names that exactly match the dataset profile
//     (dataset_columns), with the right inferred type for their role
//   grain ∈ {day, week, month}
// Anything else — including SQL-injection-shaped strings — is rejected
// here before it can reach a query builder. The same rules are mirrored
// as CHECK constraints in db/schema.sql (defence in depth).

export const AGGREGATIONS = ['sum', 'count', 'avg', 'min', 'max', 'ratio'];
export const GRAINS = ['day', 'week', 'month'];
// A breakdown dimension must be low-cardinality (region, category):
// a near-unique column (order_id) would explode compute responses
// and run-value storage. Enforced when the profile knows the count.
export const MAX_DIMENSION_DISTINCT = 1000;

const clean = (v) => (typeof v === 'string' ? v.trim() : v);
const emptyToNull = (v) => {
  const c = clean(v);
  return c === '' || c === undefined ? null : c;
};

/**
 * Validate a KPI definition against a dataset column profile.
 * @param {object} def  client-supplied definition (untrusted)
 * @param {Array<{name:string, inferred_type:string}>} columns profile
 * @returns {{ok:boolean, errors:string[], value:object|null}}
 *   value is the normalised definition, safe to store / build SQL from.
 */
export function validateKpiDefinition(def, columns) {
  const errors = [];
  if (!def || typeof def !== 'object') {
    return { ok: false, errors: ['KPI definition must be an object.'], value: null };
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    return { ok: false, errors: ['Dataset has no profiled columns to validate against.'], value: null };
  }
  const byName = new Map(columns.map((c) => [c.name, c]));

  const name = clean(def.name);
  if (typeof name !== 'string' || name.length < 1 || name.length > 80) {
    errors.push('KPI name must be 1–80 characters.');
  } else if (/[\u0000-\u001f\u007f]/.test(name)) {
    errors.push('KPI name must not contain control characters.');
  }

  const aggregation = clean(def.aggregation);
  if (!AGGREGATIONS.includes(aggregation)) {
    errors.push(`Aggregation must be one of: ${AGGREGATIONS.join(', ')}.`);
  }

  const grain = emptyToNull(def.grain) ?? 'month';
  if (!GRAINS.includes(grain)) {
    errors.push(`Grain must be one of: ${GRAINS.join(', ')}.`);
  }

  const measure = emptyToNull(def.measure_column);
  const denominator = emptyToNull(def.ratio_denominator_column);
  const dateColumn = emptyToNull(def.date_column);
  const dimension = emptyToNull(def.dimension_column);

  const checkColumn = (col, role, allowedTypes) => {
    if (col === null) return;
    if (typeof col !== 'string' || !byName.has(col)) {
      errors.push(`${role} column "${String(col).slice(0, 60)}" is not a column of this dataset.`);
      return;
    }
    const type = byName.get(col).inferred_type;
    if (allowedTypes && !allowedTypes.includes(type)) {
      errors.push(`${role} column "${col}" is type ${type}; it must be ${allowedTypes.join(' or ')}.`);
    }
  };

  if (aggregation === 'count') {
    if (measure !== null) errors.push('Count KPIs take no measure column (they count rows).');
    if (denominator !== null) errors.push('Count KPIs take no ratio denominator column.');
  } else if (aggregation === 'ratio') {
    if (measure === null) errors.push('Ratio KPIs need a numerator (measure) column.');
    if (denominator === null) errors.push('Ratio KPIs need a denominator column.');
    if (measure !== null && measure === denominator) {
      errors.push('Ratio numerator and denominator must be different columns.');
    }
    checkColumn(measure, 'Numerator', ['number']);
    checkColumn(denominator, 'Denominator', ['number']);
  } else if (AGGREGATIONS.includes(aggregation)) {
    if (measure === null) errors.push(`${aggregation} KPIs need a measure column.`);
    if (denominator !== null) errors.push('Only ratio KPIs take a denominator column.');
    checkColumn(measure, 'Measure', ['number']);
  }

  checkColumn(dateColumn, 'Date', ['date']);
  checkColumn(dimension, 'Dimension', ['text', 'boolean']);
  if (typeof dimension === 'string' && byName.has(dimension)) {
    const distinct = byName.get(dimension).distinct_count;
    if (typeof distinct === 'number' && distinct > MAX_DIMENSION_DISTINCT) {
      errors.push(
        `Dimension column "${dimension}" has ${distinct} distinct values; ` +
        `breakdowns are capped at ${MAX_DIMENSION_DISTINCT} — pick a ` +
        'low-cardinality column (region, category), not an id.');
    }
  }

  let target = def.target_value ?? null;
  if (typeof target === 'string' && target.trim() === '') target = null;
  if (target !== null) {
    target = typeof target === 'string' ? Number(target) : target;
    if (typeof target !== 'number' || !Number.isFinite(target)) {
      errors.push('Target value must be a finite number or empty.');
      target = null;
    }
  }

  const description = clean(def.description ?? '');
  const unit = clean(def.unit ?? '');
  const owner = clean(def.owner ?? '');
  // Control characters (incl. NUL, which Postgres text rejects) never
  // belong in stored definitions; notes may keep tabs/newlines.
  if (typeof description !== 'string' || description.length > 500
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description)) {
    errors.push('Description must be at most 500 characters with no control characters.');
  }
  if (typeof unit !== 'string' || unit.length > 20
      || /[\u0000-\u001f\u007f]/.test(unit)) {
    errors.push('Unit must be at most 20 characters with no control characters.');
  }
  if (typeof owner !== 'string' || owner.length > 80
      || /[\u0000-\u001f\u007f]/.test(owner)) {
    errors.push('Owner must be at most 80 characters with no control characters.');
  }

  if (errors.length > 0) return { ok: false, errors, value: null };
  return {
    ok: true,
    errors: [],
    value: {
      name,
      description,
      aggregation,
      measure_column: aggregation === 'count' ? null : measure,
      ratio_denominator_column: aggregation === 'ratio' ? denominator : null,
      date_column: dateColumn,
      dimension_column: dimension,
      grain,
      target_value: target,
      unit,
      owner,
    },
  };
}

/**
 * Validate a compute request { kpi_ids, from, to, grain }.
 * Dates are ISO YYYY-MM-DD or null; ids positive integers, deduped, ≤ 50.
 */
export function validateComputeRequest(req) {
  const errors = [];
  if (!req || typeof req !== 'object') {
    return { ok: false, errors: ['Compute request must be an object.'], value: null };
  }
  const grain = emptyToNull(req.grain) ?? 'month';
  if (!GRAINS.includes(grain)) errors.push(`Grain must be one of: ${GRAINS.join(', ')}.`);

  const isIsoDate = (v) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [y, m, d] = v.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };
  const from = emptyToNull(req.from);
  const to = emptyToNull(req.to);
  if (from !== null && !isIsoDate(from)) errors.push('Period start must be a valid YYYY-MM-DD date.');
  if (to !== null && !isIsoDate(to)) errors.push('Period end must be a valid YYYY-MM-DD date.');
  if (from && to && isIsoDate(from) && isIsoDate(to) && from > to) {
    errors.push('Period start must be on or before period end.');
  }

  let kpiIds = req.kpi_ids;
  if (!Array.isArray(kpiIds) || kpiIds.length === 0) {
    errors.push('Select at least one KPI to compute.');
    kpiIds = [];
  } else {
    if (kpiIds.length > 50) errors.push('Compute at most 50 KPIs at a time.');
    if (!kpiIds.every((id) => Number.isInteger(id) && id > 0)) {
      errors.push('KPI ids must be positive integers.');
    }
    kpiIds = [...new Set(kpiIds)];
  }

  if (errors.length > 0) return { ok: false, errors, value: null };
  return { ok: true, errors: [], value: { kpi_ids: kpiIds, from, to, grain } };
}
