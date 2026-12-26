# A1 KPI Command Center — deploy checklist (Sat 26 Dec 2026)

Written 22 Dec 2026 (deploy prep). Do not deploy early without
Hashir's word; publish day is Saturday 26 Dec 2026.

## Before deploy
Pre-check 23 Dec 2026 (daily build run): `npm test` 75/75 green; dev-server smoke — home 200, `/health` ok v0.4.0 database:memory (honest local mode), SAMPLE dataset listed (4,380 rows), admin DELETE without code → 503 fail-closed; secrets grep clean (names only); version 0.4.0 synced package.json/api/version.json. Deep review + 1.0.0 bump still due 25–26 Dec.
Deep-review prep 24 Dec 2026: `npm test` 75/75 green again, `npm run check-schema` OK (6 tables, 50 columns, 10 constraints; static only, live Postgres proof at Neon deploy), secrets grep clean (no ADMIN_CODE/DATABASE_URL values in code/docs), version 0.4.0 synced in package.json + public/version.json + api/index.mjs. Remaining: deep review 25 Dec, 1.0.0 bump, repo + deploy 26 Dec.

- [x] Deep review done 25 Dec 2026: hostile-input probes (proto/constructor headers, dup KPI ids, oversized compute, formula-name export, NaN/Infinity, header-only CSV, admin fail-closed) all behaved correctly, locked as tests/deep-review.test.mjs (6 tests); README/DOCUMENTATION current at v1.0.0
- [x] `npm test` 81/81 green + `npm run check-schema` OK (25 Dec); screenshots from 21 Dec visual proof stand (no UI change since)
- [x] Version 1.0.0 bumped 25 Dec, synced package.json + api/index.mjs + public/version.json + public/update.js
- [ ] GitHub repo created, all files pushed, LICENSE blob SHA c21c637a verified
- [ ] No secrets in repo (grep ADMIN_CODE/DATABASE_URL values — names only)

## Deploy (Vercel + Neon, one home each)
- [ ] Neon project/database created, `DATABASE_URL` set in Vercel env
- [ ] `ADMIN_CODE` — Hashir sets it himself in Vercel (never chat/code);
      until then admin stays fail-closed 503, which is acceptable live
- [ ] Vercel project from repo, production deploy, note live URL
- [ ] No SnapDeploy/Netlify duplicate

## Live verification (record results, never assume)
- [ ] `GET /health` → version 1.0.0, database ok (not memory)
- [ ] SAMPLE workspace loads, totals exact (revenue 23,154,706.72,
      margin 34.18%, AOV 109.13, conversion 3.71%, orders 212,177)
- [ ] Upload a small test CSV → profile → define KPI → compute → export
- [ ] Admin delete without code → 503/401; with Hashir's code → works
      (only if he has set it; otherwise record fail-closed as the state)
- [ ] Update feature: version.json live, banner/chip shows 1.0.0
- [ ] Reload persistence: dataset/run survive a fresh request (Neon proof)
- [ ] Mobile-width check of dashboard

## After live
- [ ] README live URL added, version notes updated
- [ ] Profile README + portfolio link to live app
- [ ] TRACKER/SCHEDULE/queue updated, milestone reported
- [ ] Queue next weekly app research if A3 is last queued (A2 2 Jan, A3 9 Jan)
