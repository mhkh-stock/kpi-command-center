# KPI Command Center

Governed KPI definitions over your own CSV data — upload a dataset,
define each KPI once (formula, grain, owner, target), and every
dashboard number, trend, breakdown and export comes from that one
definition. Built by Muhammad Hashir (Data Analyst portfolio,
github.com/mhkh-stock). Publishes Sat 26 Dec 2026 on Vercel + Neon
Postgres; this README is written at deep-review release prep (25 Dec 2026, v1.0.0)
and the live URL is added at publish — no live link is claimed before
it exists.

## What it does

- **Datasets** — upload or paste CSV (Excel: save-as CSV in v1),
  automatic column profile (type, nulls, distinct, min/max),
  50,000-row / 5 MB cap per dataset.
- **KPI Definitions** — governed catalogue: aggregation
  (sum / count / avg / ratio of two columns), optional date column +
  grain (day / ISO week / month), optional dimension breakdown,
  owner, target, definition notes. Formulas are a whitelist built
  from profiled columns — no free-text SQL from the client, ever.
- **Dashboard** — KPI cards vs target (RAG), trend, breakdown table,
  period selectors, CSV export (formula-injection guarded).
- **History** — every computation logged as a run, so any number can
  be reproduced from dataset + KPI set + period.
- **Admin** — fail-closed: destructive actions (delete dataset/KPI,
  edit KPI) need `ADMIN_CODE` set in the host environment by the
  owner; without it they return 503. The code is never in this repo
  or in chat.
- **Update feature** — `version.json` + `update.js` banner/footer
  chip; ship rule: version bump → push → Vercel auto-deploy → Update.

## SAMPLE workspace (demo data, labelled)

A built-in SAMPLE dataset works with zero setup: 4,380 rows
(365 days × 4 regions × 3 categories, 2025), orders 212,177,
revenue PKR 23,154,706.72, gross margin 34.18%, AOV PKR 109.13,
conversion 3.71%, with 6 governed SAMPLE KPIs. It is fictional demo
data, labelled SAMPLE everywhere — never a real business.

## Run locally

```bash
npm test          # node --test, 81/81 at v1.0.0
npm run dev       # local harness mirroring Vercel headers/rewrites
npm run screenshots   # headless-Chrome visual proof of all 4 views
```

Without `DATABASE_URL` the app runs on an in-memory store (SAMPLE
seeded, `/health` reports `database: "memory"`) — local/test mode
only, never production persistence. With `DATABASE_URL` (Neon
Postgres) it bootstraps `db/schema.sql` idempotently and persists.

## Honest limits

- CSV only in v1 (.xlsx parsing is a v2 candidate).
- KPI formulas are a governed whitelist, not free SQL — by design.
- Compute fetches rows (≤50k cap) and aggregates in JS; no SQL-side
  aggregation in v1.
- The Postgres path is fake-pool unit-tested until first Neon deploy
  (26 Dec 2026), when live syntax/persistence proof is recorded.
- Dashboard auto-compute writes one history run per page load
  (by design; list capped at latest 200).

See `DOCUMENTATION.md` for architecture/API/data model and
`docs/DEPLOY-CHECKLIST.md` for the publish-day runbook.
Proprietary — see `LICENSE` (All Rights Reserved).
