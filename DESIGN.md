# A1 KPI Command Center — design (step 1, 17 Dec 2026)

Publish: **Sat 26 Dec 2026** on Vercel (one home) + Neon Postgres.
Same proven stack as Week 1 Data Quality Command Center: Node >=20,
`pg`, static `public/` frontend, `api/index.mjs`, `version.json` +
`update.js` Update feature, proprietary LICENSE, README +
DOCUMENTATION.md, tests green before publish, SAMPLE data labelled.

## What it does (user story)
Upload/paste a CSV or Excel-exported CSV → the app profiles columns,
stores the dataset, lets the user define governed KPIs (name, formula
over columns, grain, filters, owner, target), computes them with
parameterised SQL over the stored rows, shows a dashboard (KPI cards,
trend, breakdown), and exports results (CSV + printable summary).
A built-in SAMPLE workspace (labelled SAMPLE everywhere) works with
zero setup so a visitor sees value before uploading anything.

## Pages / views
1. **Dashboard** — KPI cards vs target (RAG), trend chart, breakdown
   table, dataset + period selectors, export buttons.
2. **Datasets** — upload/paste, column profile (type, nulls, distinct,
   min/max), row count, delete (admin), SAMPLE badge.
3. **KPI Definitions** — governed catalogue: formula builder (sum /
   count / avg / ratio of two columns, optional date column + grain
   day/week/month, optional dimension breakdown), owner, target,
   definition notes; duplicate-name guard.
4. **History / runs** — every computation logged (dataset, KPI set,
   period, values, timestamp) so numbers are reproducible.
5. **Admin** — fail-closed: `ADMIN_CODE` env set by Hashir in Vercel,
   never in chat/code; without it, destructive actions return 503.

## API (api/index.mjs, JSON)
- `GET  /health` → version + database status
- `GET  /api/datasets` · `POST /api/datasets` (CSV text, name) ·
  `GET /api/datasets/:id/profile` · `DELETE /api/datasets/:id` (admin)
- `GET  /api/kpis?dataset_id=` · `POST /api/kpis` · `PUT /api/kpis/:id`
  (admin) · `DELETE /api/kpis/:id` (admin)
- `POST /api/compute` {dataset_id, kpi_ids, from, to, grain} → values,
  trend series, breakdowns; writes a `kpi_runs` row
- `GET  /api/runs?dataset_id=` · `GET /api/export?run_id=&format=csv`
- All SQL parameterised; KPI formulas are built ONLY from a whitelist
  (aggregation + column names validated against the dataset profile) —
  no free-text SQL from the client, ever.

## Data model
See `db/schema.sql`: `datasets`, `dataset_columns`, `dataset_rows`
(JSONB row store + typed date/measure extraction at compute time),
`kpi_definitions`, `kpi_runs`, `kpi_run_values`. Row-store choice:
uploaded schemas are arbitrary, so rows land as JSONB with the column
profile kept separately; KPI SQL casts whitelisted columns. Cap:
50,000 rows / 5 MB per dataset (stated in UI), matching free-tier Neon.

## Build steps (17–26 Dec)
- [x] 17 Dec: design + schema draft (this file, `db/schema.sql`)
- [x] 18 Dec (pulled forward from 19 Dec): schema final (CHECKs for caps,
  aggregation/grain/type whitelists, formula shape, FK cascades, indexes,
  comments; idempotent) + deterministic SAMPLE generator
  (`scripts/generate-sample.mjs` → `sample/sample-sales.csv` 4,380 rows,
  2025 full year, + `sample/sample-kpis.json` 6 governed KPIs) + CSV
  parser / column-profile logic (`lib/profile.mjs`) + KPI whitelist
  validator (`lib/kpi-validator.mjs`) + static schema check
  (`scripts/check-schema.mjs`). Tests: `node --test`, 28/28 green.
  Honest limit: schema is statically checked only — no local Postgres;
  live syntax proof comes when it first runs on Neon at deploy.
- [x] 19 Dec: API step done (v0.2.0) — `lib/compute.mjs` (pure KPI
  computation: total, day/ISO-week/month buckets, dimension breakdown,
  ratio null on zero denominator, skipped null/non-numeric measures
  counted, RAG vs target), `lib/store.mjs` (injected store interface;
  in-memory impl for tests/local SAMPLE mode + Postgres impl with
  parameterised SQL only, lazy `pg` import, schema bootstrap from
  `db/schema.sql`), `lib/seed-sample.mjs` (idempotent SAMPLE seed),
  `api/index.mjs` (all routes above; admin fail-closed 503/401,
  constant-time code compare, body cap, 405/JSON errors, CSV export
  with formula-injection guard). `pg ^8.13.0` added to package.json;
  tests need no install/network. Tests: `node --test`, 56/56 green
  (was 28). Honest limits: the Postgres path is unit-tested with a
  fake pool only — NOT live-tested against Neon yet; that proof comes
  at deploy (26 Dec). The in-memory store is for tests/SAMPLE-local
  only, never production persistence (`/health` reports
  `database:'memory'` when DATABASE_URL is unset). Compute fetches
  rows (≤50k cap) and aggregates in JS; no SQL-side aggregation in v1.
  SAMPLE seed is idempotent within a process/store check; two racing
  cold starts on Postgres could both seed (first sample wins on read).
- [x] 20 Dec: frontend step done early (v0.3.0) — `public/` vanilla
  SPA (Dashboard KPI cards + RAG + trend/breakdown bars + export,
  Datasets upload/paste + column profile, KPI Definitions governed
  form + catalogue, History runs), Update feature (`version.json` +
  `update.js` banner/footer chip, version synced api/package/public),
  `vercel.json` (api/health rewrites + security headers), proprietary
  LICENSE, admin deletes prompt for code once (never stored), all
  user data rendered via textContent (no innerHTML). Tests 56→61/61
  (new frontend static checks). Local live smoke: SAMPLE seed →
  compute totals match `sample-kpis.json` exactly (revenue
  23,154,706.72, margin 34.18%, AOV 109.13, conversion 3.71%),
  export 100-line CSV, admin delete fail-closed 503. Honest limits:
  not yet deployed; Postgres/Neon path still fake-pool tested only;
  no browser screenshot proof yet (deep-review step).
- [x] 21 Dec: hardening + visual proof done early (v0.4.0) — review
  found and fixed (each pinned by `tests/hardening.test.mjs`, 14 new
  tests, suite 61→75/75): KPI edit (`PUT`) was unauthenticated even
  with no `ADMIN_CODE` (fail-open) → admin-gated fail-closed like
  deletes (create stays open for the demo); whitespace-only
  `ADMIN_CODE` counts as unconfigured; NUL bytes in CSV / control
  chars in KPI description/unit/owner rejected cleanly instead of a
  Postgres 500 at deploy; export formula-injection guard now covers
  leading-whitespace/BOM and `|`/`%` starters; profile display
  strings truncated at 200 chars (one huge cell no longer bloats
  profile responses); breakdown dimension capped at 1,000 distinct
  values in the validator; abuse caps (500 datasets, 500 KPIs per
  dataset, 20,000 values per compute run, run/dataset lists capped
  200/500); ids beyond Postgres int4 → clean 400; empty-string
  target means no target; CSP + Permissions-Policy in `vercel.json`;
  frontend: `api()` header-merge bug, dimension select only offers
  text/boolean, 5 MiB client upload guard, RAG class whitelist,
  maxlengths synced to validator (name 80, unit 20), `[hidden]`
  CSS rule (denominator field/export link were showing when they
  should not). Local harness `scripts/dev-server.mjs` (`npm run
  dev`, mirrors Vercel headers) + `scripts/visual-proof.mjs`
  (`npm run screenshots`, headless Chrome via CDP, fails on
  console/CSP errors) → `docs/screenshots/` dashboard / datasets /
  kpi-definitions / history, visually verified, zero console
  errors; SAMPLE totals exact (revenue 23,154,706.72, margin
  34.18%, AOV 109.13, conversion 3.71%, orders 212,177), export
  100 lines, admin delete + PUT fail-closed 503 without
  `ADMIN_CODE`. Honest limits unchanged: not deployed;
  Postgres/Neon path still fake-pool tested only; dashboard
  auto-compute writes one history run per page load (by design,
  list capped at latest 200).
- [ ] 22–24 Dec: buffer
- [ ] 25 Dec: deep review, variant inputs, README + DOCUMENTATION.md
- [ ] 26 Dec: Vercel + Neon deploy, live verify, profile + portfolio links

## SAMPLE headline numbers (seed 20261218, recomputed by generator)
4,380 rows (365 days × 4 regions × 3 categories), 2025-01-01–2025-12-31.
Orders 212,177 · revenue 23,154,706.72 · cost 15,240,187.01 ·
gross profit 7,914,519.71 · margin 34.18% · AOV 109.13 ·
conversion 3.71% (orders/sessions). Fictional demo data, SAMPLE-labelled.

## Honest limits (state in README at publish)
- CSV only in v1 (Excel = save-as CSV; .xlsx parsing is a v2 candidate).
- KPI formulas are a governed whitelist, not free SQL — by design.
- SAMPLE workspace is demo data, never presented as a real business.
- [x] 22 Dec: deploy prep done early — README.md + DOCUMENTATION.md +
  docs/DEPLOY-CHECKLIST.md written (publish-day runbook: version 1.0.0
  bump, Neon DATABASE_URL, Hashir sets ADMIN_CODE in Vercel, live
  verification list). Tests re-run 75/75. Still publishes Sat 26 Dec.
