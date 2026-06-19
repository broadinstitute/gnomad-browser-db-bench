/**
 * Loads the dashboard's data. At runtime it fetches `/benchmark-data.json`
 * (produced by `scripts/export-results.ts` from the live Phase-5 SQLite store);
 * if that file is absent (e.g. nobody has run an export yet) it falls back to
 * the committed synthetic `fixtures/sample.json` so the dashboard always renders.
 */
import type { BenchmarkData } from './types.ts';
import sample from '../fixtures/sample.json';

export const sampleData = sample as unknown as BenchmarkData;

export interface LoadResult {
  data: BenchmarkData;
  source: 'live' | 'fixture';
}

export async function loadBenchmarkData(url = '/benchmark-data.json'): Promise<LoadResult> {
  try {
    const resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) return { data: sampleData, source: 'fixture' };
    const data = (await resp.json()) as BenchmarkData;
    if (!data || !Array.isArray(data.runs)) return { data: sampleData, source: 'fixture' };
    return { data, source: 'live' };
  } catch {
    return { data: sampleData, source: 'fixture' };
  }
}
