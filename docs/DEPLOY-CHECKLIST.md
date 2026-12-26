# A1 KPI Command Center — deploy checklist (Sat 26 Dec 2026)

Written 22 Dec 2026 (deploy prep). Do not deploy early without
Hashir's word; publish day is Saturday 26 Dec 2026.

## Before deploy
Pre-check 23 Dec 2026 (daily build run): `npm test` 75/75 green; dev-server smoke — home 200, `/health` ok v0.4.0 database:memory (honest local mode), SAMPLE dataset listed (4,380 rows), admin DELETE without code → 503 fail-closed; secrets grep clean (names only); version 0.4.0 synced package.json/api/version.json. Deep review + 1.0.0 bump still due 25–26 Dec.
Deep-review prep 24 Dec 2026: `npm test` 75/75 green again, `npm run check-schema` OK (6 tables, 50 columns, 10 constraints; static only, live Postgres proof at Neon deploy), secrets grep clean (no ADMIN_CODE/DATABASE_URL values in code/docs), version 0.4.0 synced in package.json + public/version.json + api/index.mjs. Remaining: deep review 25 Dec, 1.0.0 bump, repo + deploy 26 Dec.

- [x] Deep review done 25 Dec 2026: hostile-input probes (proto/constructor headers, dup KPI ids, oversized compute, formula-name export, NaN/Infinity, header-only CSV, admin fail-closed) all behaved correctly, locked as tests/deep-review.test.mjs (6 tests); README/DOCUMENTATION current at v1.0.0
- [x] `npm test` 81/81 green + `npm run check-schema` OK (25 Dec); screenshots from 21 Dec visual proof stand (no UI change since)
- [x] Version 1.0.0 bumped 25 Dec, synced package.json + api/index.mjs + public/version.json + public/update.js
- [x] GitHub repo created 26 Dec, 35 text files pushed (882fa8bc) + 4 screenshots (4404aff, blob-identical), LICENSE blob SHA c21c637a verified live
- [x] No secrets in repo (grep clean 26 Dec, names only)

## Deploy (Vercel + Neon, one home each)
- [x] Neon database kpi-command-center created (Singapore sin1, free), DATABASE_URL injected All Environments. NOTE: first creation attempt silently did not attach (health said memory); diagnosed + recreated + redeployed no-cache, health postgres
- [ ] `ADMIN_CODE` — Hashir sets it himself in Vercel (never chat/code);
      until then admin stays fail-closed 503, which is acceptable live
- [x] Vercel project kpi-command-center from repo, production LIVE https://kpi-command-center-mauve.vercel.app
- [x] No SnapDeploy/Netlify duplicate

## Live verification (record results, never assume)
- [x] `GET /health` → {ok:true, version:1.0.0, database:postgres} 26 Dec (1.0.1 after docs bump)
- [x] SAMPLE workspace loads, totals exact (revenue 23,154,706.72,
      margin 34.18%, AOV 109.13, conversion 3.71%, orders 212,177)
- [x] Upload test CSV (3 rows) → profile → KPI Total Revenue → compute 6,000 (120% target GREEN, Karachi/Lahore 3,000 each) → export CSV downloaded 286 B
- [~] Admin delete prompts for code, cancelled, dataset kept; server 503 not triggered in UI (fail-closed covered by tests 81/81). With Hashir's code → works
      (only if he has set it; otherwise record fail-closed as the state)
- [x] Update feature: version.json live, chip v1.0.0 (1.0.1 after bump)
- [x] Reload persistence: test dataset survives reload (Neon proof)
- [ ] Mobile-width check of dashboard — browser tool cannot resize viewport; still owed

## After live
- [x] README live URL added, version 1.0.1 notes updated
- [ ] Profile README + portfolio link to live app
- [ ] TRACKER/SCHEDULE/queue updated, milestone reported
- [ ] Queue next weekly app research if A3 is last queued (A2 2 Jan, A3 9 Jan)
