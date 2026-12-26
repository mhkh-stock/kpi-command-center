// SAMPLE workspace seeding — labelled SAMPLE everywhere, idempotent-ish:
// if a sample dataset already exists, seeding is skipped and the
// existing dataset is returned (no duplicates on cold starts).
//
// Loads sample/sample-sales.csv + sample/sample-kpis.json through the
// same profile + validator path as a real upload, so the SAMPLE data
// can never drift into a shape real data could not take.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { profileCsv } from './profile.mjs';
import { validateKpiDefinition } from './kpi-validator.mjs';

export const SAMPLE_DATASET_NAME = 'SAMPLE — Sales 2025 (demo data)';

/**
 * @param {object} store store interface (lib/store.mjs)
 * @param {{csvText?:string, kpiDefs?:Array}} [overrides] for tests
 * @returns {{seeded:boolean, dataset:object, kpis:Array}}
 */
export async function seedSample(store, overrides = {}) {
  const existing = await store.findSampleDataset();
  if (existing) {
    return { seeded: false, dataset: existing, kpis: await store.listKpis(existing.id) };
  }

  const csvText = overrides.csvText
    ?? await readFile(new URL('../sample/sample-sales.csv', import.meta.url), 'utf8');
  let kpiDefs = overrides.kpiDefs;
  if (!kpiDefs) {
    const raw = await readFile(new URL('../sample/sample-kpis.json', import.meta.url), 'utf8');
    kpiDefs = JSON.parse(raw).kpis;
  }

  const { headers, rows, columns } = profileCsv(csvText);
  const rowObjects = rows.map((cells) =>
    Object.fromEntries(headers.map((h, i) => [h, cells[i]])));

  const dataset = await store.createDataset({
    name: SAMPLE_DATASET_NAME,
    source: 'sample',
    is_sample: true,
    byte_size: Buffer.byteLength(csvText, 'utf8'),
    content_hash: createHash('sha256').update(csvText, 'utf8').digest('hex'),
    columns,
    rows: rowObjects,
  });

  const kpis = [];
  for (const def of kpiDefs) {
    const { ok, errors, value } = validateKpiDefinition(def, columns);
    if (!ok) {
      throw new Error(`SAMPLE KPI "${def?.name}" failed validation: ${errors.join(' ')}`);
    }
    kpis.push(await store.createKpi(dataset.id, value));
  }
  return { seeded: true, dataset, kpis };
}
