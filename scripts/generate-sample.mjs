// Deterministic SAMPLE dataset generator for KPI Command Center.
//
// Fictional business, labelled SAMPLE everywhere it surfaces. Seeded PRNG
// (mulberry32) so every run produces byte-identical output — the totals
// printed here are the totals the tests assert and the README will quote.
//
//   node scripts/generate-sample.mjs
//     -> sample/sample-sales.csv   (one row per day x region x category)
//     -> sample/sample-kpis.json   (governed SAMPLE KPI definitions to seed)
//
// Columns: date, region, category, channel, orders, units, revenue,
// cost, gross_profit, customers, sessions. Reconciliation invariants (tested):
//   revenue > cost > 0, customers <= orders < sessions, units >= orders.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SAMPLE_SEED = 20261218;
export const SAMPLE_YEAR = 2025;

const REGIONS = [
  { name: 'North', weight: 1.25 },
  { name: 'South', weight: 1.0 },
  { name: 'East', weight: 0.8 },
  { name: 'West', weight: 0.65 },
];
const CATEGORIES = [
  { name: 'Electronics', baseOrders: 42, avgOrderValue: 185, costRatio: 0.72 },
  { name: 'Home & Living', baseOrders: 30, avgOrderValue: 96, costRatio: 0.61 },
  { name: 'Apparel', baseOrders: 55, avgOrderValue: 58, costRatio: 0.55 },
];
const CHANNELS = ['Online', 'Retail', 'Partner'];

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

/** Generate the SAMPLE rows. Pure: same seed -> same rows. */
export function generateSampleRows(seed = SAMPLE_SEED) {
  const rand = mulberry32(seed);
  const rows = [];
  const start = Date.UTC(SAMPLE_YEAR, 0, 1);
  for (let day = 0; day < 365; day++) {
    const date = new Date(start + day * 86_400_000);
    const iso = date.toISOString().slice(0, 10);
    const month = date.getUTCMonth(); // 0-11
    const dow = date.getUTCDay(); // 0 Sun
    // Seasonality: Nov/Dec peak, Jan trough; weekends busier for retail.
    const seasonal = 1 + 0.45 * Math.sin(((month - 2) / 12) * 2 * Math.PI)
      + (month === 10 || month === 11 ? 0.35 : 0);
    const weekend = dow === 0 || dow === 6 ? 1.18 : 1.0;
    const growth = 1 + (day / 365) * 0.22; // gentle year-on-year style growth

    for (const region of REGIONS) {
      for (const cat of CATEGORIES) {
        const noise = 0.75 + rand() * 0.5; // 0.75–1.25
        const orders = Math.max(1, Math.round(
          cat.baseOrders * region.weight * seasonal * weekend * growth * noise));
        const aov = cat.avgOrderValue * (0.9 + rand() * 0.2);
        const revenue = round2(orders * aov);
        const cost = round2(revenue * cat.costRatio * (0.97 + rand() * 0.06));
        const units = orders + Math.floor(rand() * orders * 0.6);
        const customers = Math.max(1, Math.round(orders * (0.82 + rand() * 0.16)));
        const sessions = Math.round(orders / (0.028 + rand() * 0.02)); // ~3–5% conversion
        rows.push({
          date: iso,
          region: region.name,
          category: cat.name,
          channel: CHANNELS[Math.floor(rand() * CHANNELS.length)],
          orders,
          units,
          revenue,
          cost,
          gross_profit: round2(revenue - cost),
          customers: Math.min(customers, orders),
          sessions: Math.max(sessions, orders + 1),
        });
      }
    }
  }
  return rows;
}

export const SAMPLE_HEADERS = [
  'date', 'region', 'category', 'channel',
  'orders', 'units', 'revenue', 'cost', 'gross_profit', 'customers', 'sessions',
];

export function rowsToCsv(rows) {
  const esc = (v) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [SAMPLE_HEADERS.join(',')];
  for (const r of rows) lines.push(SAMPLE_HEADERS.map((h) => esc(r[h])).join(','));
  return lines.join('\n') + '\n';
}

/** Headline totals, recomputed from rows — the reconciliation numbers. */
export function sampleTotals(rows) {
  const sum = (k) => round2(rows.reduce((acc, r) => acc + r[k], 0));
  const revenue = sum('revenue');
  const cost = sum('cost');
  const orders = sum('orders');
  const sessions = sum('sessions');
  return {
    row_count: rows.length,
    date_from: rows[0]?.date ?? null,
    date_to: rows[rows.length - 1]?.date ?? null,
    orders,
    units: sum('units'),
    customers: sum('customers'),
    sessions,
    revenue,
    cost,
    gross_profit: round2(revenue - cost),
    margin_pct: round2(((revenue - cost) / revenue) * 100),
    avg_order_value: round2(revenue / orders),
    conversion_pct: round2((orders / sessions) * 100),
  };
}

/**
 * Governed SAMPLE KPI definitions the app seeds with the SAMPLE dataset.
 * Every one passes lib/kpi-validator.mjs against the SAMPLE profile
 * (asserted in tests). Targets are round demo targets near actuals.
 */
export const SAMPLE_KPI_DEFINITIONS = [
  {
    name: 'Total Revenue', description: 'SAMPLE: sum of revenue over the period.',
    aggregation: 'sum', measure_column: 'revenue', ratio_denominator_column: null,
    date_column: 'date', dimension_column: 'region', grain: 'month',
    target_value: 25000000, unit: 'PKR', owner: 'SAMPLE',
  },
  {
    name: 'Gross Margin %', description: 'SAMPLE: gross profit per unit of revenue.',
    aggregation: 'ratio', measure_column: 'gross_profit', ratio_denominator_column: 'revenue',
    date_column: 'date', dimension_column: 'category', grain: 'month',
    target_value: 0.35, unit: 'ratio', owner: 'SAMPLE',
  },
  {
    name: 'Average Order Value', description: 'SAMPLE: revenue per order.',
    aggregation: 'ratio', measure_column: 'revenue', ratio_denominator_column: 'orders',
    date_column: 'date', dimension_column: 'channel', grain: 'month',
    target_value: 120, unit: 'PKR', owner: 'SAMPLE',
  },
  {
    name: 'Conversion Rate', description: 'SAMPLE: orders per session.',
    aggregation: 'ratio', measure_column: 'orders', ratio_denominator_column: 'sessions',
    date_column: 'date', dimension_column: 'channel', grain: 'month',
    target_value: 0.04, unit: 'ratio', owner: 'SAMPLE',
  },
  {
    name: 'Total Orders', description: 'SAMPLE: sum of orders over the period.',
    aggregation: 'sum', measure_column: 'orders', ratio_denominator_column: null,
    date_column: 'date', dimension_column: 'region', grain: 'month',
    target_value: 220000, unit: 'orders', owner: 'SAMPLE',
  },
  {
    name: 'Active Customers', description: 'SAMPLE: sum of customers (daily aggregates, not unique people).',
    aggregation: 'sum', measure_column: 'customers', ratio_denominator_column: null,
    date_column: 'date', dimension_column: 'region', grain: 'month',
    target_value: 200000, unit: 'customers', owner: 'SAMPLE',
  },
];

async function main() {
  const rows = generateSampleRows();
  const totals = sampleTotals(rows);
  const here = dirname(fileURLToPath(import.meta.url));
  const outDir = join(here, '..', 'sample');
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'sample-sales.csv'), rowsToCsv(rows));
  await writeFile(
    join(outDir, 'sample-kpis.json'),
    JSON.stringify({ sample: true, seed: SAMPLE_SEED, totals, kpis: SAMPLE_KPI_DEFINITIONS }, null, 2) + '\n');
  console.log('SAMPLE dataset written: sample/sample-sales.csv + sample/sample-kpis.json');
  console.log(JSON.stringify(totals, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
