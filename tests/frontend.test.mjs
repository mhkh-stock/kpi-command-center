// Frontend static checks: files exist, versions agree everywhere,
// the page wires the real API routes, and user data is never
// rendered through innerHTML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { VERSION } from '../api/index.mjs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('frontend files exist', () => {
  for (const f of ['index.html', 'styles.css', 'app.js', 'update.js',
    'version.json', 'favicon.svg']) {
    assert.ok(existsSync(new URL(`../public/${f}`, import.meta.url)), f);
  }
  assert.ok(existsSync(new URL('../vercel.json', import.meta.url)));
  assert.ok(existsSync(new URL('../LICENSE', import.meta.url)));
});

test('version agrees: api, package.json, version.json, update.js', () => {
  const pkg = JSON.parse(read('../package.json'));
  const versionJson = JSON.parse(read('../public/version.json'));
  const updateJs = read('../public/update.js');
  assert.equal(pkg.version, VERSION);
  assert.equal(versionJson.version, VERSION);
  assert.ok(updateJs.includes(`APP_VERSION="${VERSION}"`),
    'update.js APP_VERSION must match the API version');
});

test('index.html loads app + update scripts and all four views', () => {
  const html = read('../public/index.html');
  for (const needle of ['/app.js', '/update.js', '/styles.css',
    'view-dashboard', 'view-datasets', 'view-kpis', 'view-history',
    'SAMPLE']) {
    assert.ok(html.includes(needle), needle);
  }
});

test('app.js calls the real API routes and never uses innerHTML', () => {
  const js = read('../public/app.js');
  for (const route of ['/health', '/api/datasets', '/api/kpis',
    '/api/compute', '/api/runs', '/api/export']) {
    assert.ok(js.includes(route), route);
  }
  assert.ok(!/\.innerHTML\s*=/.test(js),
    'user-controlled names must render via textContent only');
  assert.ok(js.includes('x-admin-code'), 'admin deletes send the code header');
});

test('vercel.json rewrites api + health, keeps security headers', () => {
  const cfg = JSON.parse(read('../vercel.json'));
  const sources = cfg.rewrites.map((r) => r.source);
  assert.ok(sources.includes('/health'));
  assert.ok(sources.some((s) => s.startsWith('/api/')));
  const headerKeys = cfg.headers.flatMap((h) => h.headers.map((x) => x.key));
  for (const k of ['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) {
    assert.ok(headerKeys.includes(k), k);
  }
});
