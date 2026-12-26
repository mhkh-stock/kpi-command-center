// Column profiling + CSV parsing for KPI Command Center.
//
// Pure, dependency-free, testable. Used by the API (next step) when a
// dataset is uploaded: parse the CSV, profile each column, store the
// profile in dataset_columns. The profile is the whitelist that KPI
// formulas are validated against (lib/kpi-validator.mjs).

export const MAX_ROWS = 50_000;
export const MAX_COLUMNS = 100;
export const MAX_BYTES = 5 * 1024 * 1024; // 5 MiB, mirrors schema CHECK

export class CsvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CsvError';
  }
}

/**
 * Parse CSV text into { headers, rows } where rows are arrays of strings
 * (null for empty cells). Handles quoted fields, "" escapes, commas and
 * newlines inside quotes, CRLF/LF, a UTF-8 BOM, and blank lines.
 * Throws CsvError with an honest, specific message on: empty input,
 * empty/duplicate headers, ragged rows, unterminated quotes, caps.
 */
export function parseCsv(text, { maxRows = MAX_ROWS, maxColumns = MAX_COLUMNS } = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new CsvError('CSV is empty: no header row found.');
  }
  if (new TextEncoder().encode(text).length > MAX_BYTES) {
    throw new CsvError(`CSV exceeds the ${MAX_BYTES} byte (5 MiB) dataset cap.`);
  }
  // Postgres text/JSONB cannot store U+0000; reject here with a clear
  // message instead of letting the insert fail as a 500 at deploy.
  if (text.includes('\u0000')) {
    throw new CsvError('CSV contains NUL bytes (\\u0000), which cannot be stored; remove them and re-upload.');
  }
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const records = []; // { cells: string[], line: number }
  let cells = [];
  let cell = '';
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let cellStarted = false; // distinguishes a blank line from one empty cell

  const endCell = () => { cells.push(cell); cell = ''; cellStarted = false; };
  const endRecord = () => {
    endCell();
    // Skip genuinely blank lines (single empty cell, nothing typed).
    if (!(cells.length === 1 && cells[0] === '')) {
      records.push({ cells, line: recordLine });
    }
    cells = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '' && !cellStarted) {
      inQuotes = true;
      cellStarted = true;
    } else if (ch === ',') {
      endCell();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      cell += ch;
      cellStarted = true;
    }
  }
  if (inQuotes) {
    throw new CsvError(`Unterminated quoted field starting on line ${recordLine}.`);
  }
  if (cell !== '' || cells.length > 0 || cellStarted) endRecord();

  if (records.length === 0) throw new CsvError('CSV is empty: no header row found.');

  const headers = records[0].cells.map((h) => h.trim());
  if (headers.length > maxColumns) {
    throw new CsvError(`CSV has ${headers.length} columns; the cap is ${maxColumns}.`);
  }
  const seen = new Set();
  headers.forEach((h, idx) => {
    if (h === '') throw new CsvError(`Header ${idx + 1} is empty; every column needs a name.`);
    if (h.length > 120) throw new CsvError(`Header "${h.slice(0, 40)}…" exceeds 120 characters.`);
    const key = h.toLowerCase();
    if (seen.has(key)) throw new CsvError(`Duplicate header "${h}"; column names must be unique.`);
    seen.add(key);
  });

  const dataRecords = records.slice(1);
  if (dataRecords.length > maxRows) {
    throw new CsvError(`CSV has ${dataRecords.length} data rows; the cap is ${maxRows}.`);
  }
  const rows = dataRecords.map(({ cells: c, line: ln }) => {
    if (c.length !== headers.length) {
      throw new CsvError(
        `Line ${ln} has ${c.length} field(s) but the header has ${headers.length}; ` +
        'ragged rows are rejected so numbers never shift columns silently.');
    }
    return c.map((v) => {
      const t = v.trim();
      return t === '' ? null : t;
    });
  });

  return { headers, rows };
}

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})([T ]\d{2}:\d{2}(:\d{2})?)?$/;

export function isDateValue(v) {
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const [, y, mo, d] = m;
  const dt = new Date(Date.UTC(+y, +mo - 1, +d));
  return dt.getUTCFullYear() === +y && dt.getUTCMonth() === +mo - 1 && dt.getUTCDate() === +d;
}

export function isNumberValue(v) {
  return NUMBER_RE.test(v) && Number.isFinite(Number(v));
}

export function isBooleanValue(v) {
  return /^(true|false)$/i.test(v);
}

/** Infer one column's type from its non-null values. Mixed types -> text. */
export function inferType(values) {
  const present = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (present.length === 0) return 'text'; // all-null: no evidence, safest type
  if (present.every(isBooleanValue)) return 'boolean';
  if (present.every(isNumberValue)) return 'number';
  if (present.every(isDateValue)) return 'date';
  return 'text';
}

/**
 * Profile parsed data. Returns one entry per column, shaped to insert
 * into dataset_columns:
 * { name, position, inferred_type, null_count, distinct_count,
 *   min_value, max_value, sample_values }
 * min/max are strings (as stored) or null when the column is all-null.
 */
export function profileColumns(headers, rows) {
  return headers.map((name, position) => {
    const values = rows.map((r) => r[position] ?? null);
    const present = values.filter((v) => v !== null);
    const inferred_type = inferType(present);
    const distinct = [...new Set(present)];

    let min_value = null;
    let max_value = null;
    if (present.length > 0) {
      if (inferred_type === 'number') {
        const nums = present.map(Number);
        min_value = String(Math.min(...nums));
        max_value = String(Math.max(...nums));
      } else if (inferred_type === 'boolean') {
        const norm = present.map((v) => v.toLowerCase());
        min_value = norm.includes('false') ? 'false' : 'true';
        max_value = norm.includes('true') ? 'true' : 'false';
      } else {
        // ISO dates sort lexicographically; text min/max likewise.
        const sorted = [...present].sort();
        min_value = sorted[0];
        max_value = sorted[sorted.length - 1];
      }
    }

    return {
      name,
      position,
      inferred_type,
      null_count: values.length - present.length,
      distinct_count: distinct.length,
      // Profile strings are display summaries: cap them so one huge
      // cell cannot bloat every profile response (full values stay
      // in the stored rows, untouched).
      min_value: truncateProfileText(min_value),
      max_value: truncateProfileText(max_value),
      sample_values: distinct.slice(0, 5).map(truncateProfileText),
    };
  });
}

const PROFILE_TEXT_MAX = 200;
function truncateProfileText(v) {
  if (typeof v !== 'string' || v.length <= PROFILE_TEXT_MAX) return v;
  return v.slice(0, PROFILE_TEXT_MAX) + '…';
}

/** Convenience: CSV text -> { headers, rows, columns, row_count }. */
export function profileCsv(text, options) {
  const { headers, rows } = parseCsv(text, options);
  return { headers, rows, columns: profileColumns(headers, rows), row_count: rows.length };
}
