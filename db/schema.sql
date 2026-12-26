-- A1 KPI Command Center — Neon Postgres schema (final, 18 Dec 2026)
-- Arbitrary uploaded schemas land as JSONB rows; the column profile is
-- stored separately and KPI SQL is built only from whitelisted columns
-- (aggregation + column names validated in lib/kpi-validator.mjs against
-- dataset_columns). No free-text SQL from the client, ever.
--
-- Idempotent: safe to run on every deploy / cold start. Caps mirror the
-- UI promise in DESIGN.md: 50,000 rows / 5 MiB per dataset.
-- Admin/destructive actions are gated in the API by the ADMIN_CODE env
-- var (fail-closed); nothing secret lives in this schema.

CREATE TABLE IF NOT EXISTS datasets (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL
                  CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  source        TEXT NOT NULL DEFAULT 'upload'
                  CHECK (source IN ('upload', 'sample')),
  is_sample     BOOLEAN NOT NULL DEFAULT FALSE,   -- SAMPLE labelled in UI
  row_count     INTEGER NOT NULL DEFAULT 0
                  CHECK (row_count BETWEEN 0 AND 50000),
  column_count  INTEGER NOT NULL DEFAULT 0
                  CHECK (column_count BETWEEN 0 AND 100),
  byte_size     INTEGER NOT NULL DEFAULT 0
                  CHECK (byte_size BETWEEN 0 AND 5242880),  -- 5 MiB cap
  content_hash  TEXT,                             -- SHA-256 of source CSV, dedupe aid
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A dataset is SAMPLE exactly when it came from the sample seed.
  CHECK ((source = 'sample') = is_sample),
  CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX IF NOT EXISTS idx_datasets_created_at
  ON datasets (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_datasets_is_sample
  ON datasets (is_sample);

CREATE TABLE IF NOT EXISTS dataset_columns (
  id             BIGSERIAL PRIMARY KEY,
  dataset_id     BIGINT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  position       INTEGER NOT NULL CHECK (position >= 0),
  name           TEXT NOT NULL
                   CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  inferred_type  TEXT NOT NULL
                   CHECK (inferred_type IN ('number', 'date', 'text', 'boolean')),
  null_count     INTEGER NOT NULL DEFAULT 0 CHECK (null_count >= 0),
  distinct_count INTEGER NOT NULL DEFAULT 0 CHECK (distinct_count >= 0),
  min_value      TEXT,
  max_value      TEXT,
  sample_values  JSONB NOT NULL DEFAULT '[]'::jsonb
                   CHECK (jsonb_typeof(sample_values) = 'array'),
  UNIQUE (dataset_id, position),
  UNIQUE (dataset_id, name)
);
CREATE INDEX IF NOT EXISTS idx_dataset_columns_dataset
  ON dataset_columns (dataset_id, position);

CREATE TABLE IF NOT EXISTS dataset_rows (
  id         BIGSERIAL PRIMARY KEY,
  dataset_id BIGINT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  row_index  INTEGER NOT NULL CHECK (row_index >= 0),
  data       JSONB NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  UNIQUE (dataset_id, row_index)
);
CREATE INDEX IF NOT EXISTS idx_dataset_rows_dataset
  ON dataset_rows (dataset_id, row_index);

CREATE TABLE IF NOT EXISTS kpi_definitions (
  id                       BIGSERIAL PRIMARY KEY,
  dataset_id               BIGINT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  name                     TEXT NOT NULL
                             CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  description              TEXT NOT NULL DEFAULT ''
                             CHECK (char_length(description) <= 500),
  aggregation              TEXT NOT NULL
                             CHECK (aggregation IN
                               ('sum', 'count', 'avg', 'min', 'max', 'ratio')),
  measure_column           TEXT,   -- whitelisted vs dataset_columns (app layer)
  ratio_denominator_column TEXT,   -- only for aggregation = 'ratio'
  date_column              TEXT,   -- whitelisted date column; enables trend/grain
  dimension_column         TEXT,   -- whitelisted column; enables breakdown
  grain                    TEXT NOT NULL DEFAULT 'month'
                             CHECK (grain IN ('day', 'week', 'month')),
  target_value             NUMERIC
                             CHECK (target_value IS NULL
                                    OR target_value NOT IN
                                         ('NaN'::numeric, 'Infinity'::numeric,
                                          '-Infinity'::numeric)),
  unit                     TEXT NOT NULL DEFAULT ''
                             CHECK (char_length(unit) <= 20),
  owner                    TEXT NOT NULL DEFAULT ''
                             CHECK (char_length(owner) <= 80),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dataset_id, name),
  -- Formula shape, enforced in DB as well as in lib/kpi-validator.mjs:
  -- ratio needs numerator + denominator; count takes no measure;
  -- every other aggregation needs exactly one measure and no denominator.
  CHECK (
    (aggregation = 'ratio'
       AND measure_column IS NOT NULL
       AND ratio_denominator_column IS NOT NULL
       AND measure_column <> ratio_denominator_column)
    OR (aggregation = 'count'
       AND measure_column IS NULL
       AND ratio_denominator_column IS NULL)
    OR (aggregation IN ('sum', 'avg', 'min', 'max')
       AND measure_column IS NOT NULL
       AND ratio_denominator_column IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_kpi_definitions_dataset
  ON kpi_definitions (dataset_id);

CREATE TABLE IF NOT EXISTS kpi_runs (
  id          BIGSERIAL PRIMARY KEY,
  dataset_id  BIGINT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  period_from DATE,
  period_to   DATE,
  grain       TEXT NOT NULL DEFAULT 'month'
                CHECK (grain IN ('day', 'week', 'month')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_from IS NULL OR period_to IS NULL OR period_from <= period_to)
);
CREATE INDEX IF NOT EXISTS idx_kpi_runs_dataset_created
  ON kpi_runs (dataset_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kpi_run_values (
  id          BIGSERIAL PRIMARY KEY,
  run_id      BIGINT NOT NULL REFERENCES kpi_runs(id) ON DELETE CASCADE,
  kpi_id      BIGINT NOT NULL REFERENCES kpi_definitions(id) ON DELETE CASCADE,
  bucket      TEXT NOT NULL DEFAULT 'total'
                CHECK (char_length(bucket) BETWEEN 1 AND 200),
  -- 'total' = whole period; 'period' = ISO day/week/month bucket;
  -- 'dimension' = one dimension-column value.
  bucket_kind TEXT NOT NULL DEFAULT 'total'
                CHECK (bucket_kind IN ('total', 'period', 'dimension')),
  value       NUMERIC
                CHECK (value IS NULL
                       OR value NOT IN
                            ('NaN'::numeric, 'Infinity'::numeric,
                             '-Infinity'::numeric)),
  UNIQUE (run_id, kpi_id, bucket_kind, bucket)
);
CREATE INDEX IF NOT EXISTS idx_kpi_run_values_run
  ON kpi_run_values (run_id, kpi_id);

COMMENT ON TABLE datasets IS
  'Uploaded or SAMPLE datasets; caps 50000 rows / 5 MiB enforced by CHECKs.';
COMMENT ON TABLE dataset_columns IS
  'Column profile from lib/profile.mjs; the whitelist KPI formulas validate against.';
COMMENT ON TABLE dataset_rows IS
  'JSONB row store for arbitrary uploaded schemas; KPI SQL casts whitelisted columns only.';
COMMENT ON TABLE kpi_definitions IS
  'Governed KPI catalogue; aggregation/grain whitelists and formula shape enforced by CHECKs.';
COMMENT ON TABLE kpi_runs IS
  'One row per computation, so reported numbers are reproducible.';
COMMENT ON TABLE kpi_run_values IS
  'Computed values per run/KPI/bucket (total, period, or dimension).';
