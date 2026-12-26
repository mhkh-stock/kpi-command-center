# KPI Command Center — documentation

Version 1.0.1 — LIVE Sat 26 Dec 2026 at https://kpi-command-center-mauve.vercel.app
(Vercel + Neon Postgres Singapore, /health database:postgres verified).
Vercel (one home) + Neon Postgres. Design history: `DESIGN.md`.

## Architecture

```
public/            static SPA (vanilla JS, textContent-only rendering)
  index.html       Dashboard / Datasets / KPI Definitions / History
  app.js, styles.css, favicon.svg
  version.json + update.js   Update feature (banner + footer chip)
api/index.mjs      JSON API handler (createHandler, injectable store)
lib/
  profile.mjs      CSV parser + column profiler
  kpi-validator.mjs  governed-KPI whitelist validation
  compute.mjs      pure KPI computation (totals, buckets, breakdowns, RAG)
  store.mjs        store interface: in-memory + Postgres (lazy pg,
                   parameterised SQL only, schema bootstrap)
  seed-sample.mjs  idempotent SAMPLE seed
db/schema.sql      datasets, dataset_columns, dataset_rows (JSONB),
                   kpi_definitions, kpi_runs, kpi_run_values
sample/            SAMPLE CSV (4,380 rows) + 6 governed KPIs (JSON)
scripts/           generate-sample, check-schema, dev-server, visual-proof
tests/             node --test suite (81/81)
vercel.json        api/health rewrites, security headers incl. CSP
```

## API

| Route | Notes |
|---|---|
| `GET /health` | version + database status (`memory` if no `DATABASE_URL`) |
| `GET /api/datasets` · `POST /api/datasets` | list / upload CSV text |
| `GET /api/datasets/:id/profile` | column profile |
| `DELETE /api/datasets/:id` | admin only |
| `GET /api/kpis?dataset_id=` · `POST /api/kpis` | catalogue / create |
| `PUT /api/kpis/:id` · `DELETE /api/kpis/:id` | admin only |
| `POST /api/compute` | {dataset_id, kpi_ids, from, to, grain} → values, trend, breakdowns; writes a run |
| `GET /api/runs?dataset_id=` | run history (latest 200) |
| `GET /api/export?run_id=&format=csv` | CSV, formula-injection guarded |

Admin: `ADMIN_CODE` env (set by owner in Vercel, never in repo/chat),
constant-time compare; unset → destructive actions 503 fail-closed,
wrong code → 401. Body cap, 405/JSON errors, abuse caps, NUL/control
guards on CSV, dimension-cardinality cap — each pinned by
`tests/hardening.test.mjs`.

## Data model notes

Uploaded schemas are arbitrary, so rows land as JSONB
(`dataset_rows`) with the column profile in `dataset_columns`;
compute casts only whitelisted columns. Caps enforced in schema
CHECKs and API: 50,000 rows / 5 MB per dataset. KPI definitions
store aggregation + measure/denominator/date/dimension columns,
grain, target, unit, owner — the single governed definition every
surface reads.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | production | Neon Postgres connection string |
| `ADMIN_CODE` | for admin actions | owner-set in Vercel only |

No other secrets. Never commit either value.

## Verification

`npm test` (81/81), `npm run check-schema`, `npm run screenshots`
(4 views, zero console/CSP errors; `docs/screenshots/`). SAMPLE
totals recomputed by the generator and asserted exactly in tests.
Postgres path: fake-pool tested until Neon deploy — live proof is a
publish-day checklist item, not claimed before it happens.
