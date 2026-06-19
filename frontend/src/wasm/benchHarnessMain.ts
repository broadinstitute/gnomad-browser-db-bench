/**
 * Entry module for the axis-3 Playwright harness page (`bench-harness.html`).
 *
 * It reads the bucket/object layout from URL query params (so the Playwright
 * driver can point it at any scale's export without a rebuild), installs
 * `window.__benchHarness`, and flips a `data-bench-ready` attribute the driver
 * waits on. This page is loaded ONLY by the headless browser in the bucket's GCP
 * zone during the human-gated final pass — the dashboard app never imports it.
 *
 *   /bench-harness.html
 *     ?cacheBaseUrl=https://storage.googleapis.com/gnomad-bench-export/cache/variants
 *     &parquetUrl=https://storage.googleapis.com/gnomad-bench-export/parquet/subset/variants.parquet
 */
import { installBenchHarness, type HarnessConfig } from './duckdb.ts';

function readConfig(): HarnessConfig | null {
  const p = new URLSearchParams(window.location.search);
  const cacheBaseUrl = p.get('cacheBaseUrl');
  const parquetUrl = p.get('parquetUrl');
  if (!cacheBaseUrl || !parquetUrl) return null;
  return {
    cacheBaseUrl,
    parquetUrl,
    duckdbModuleUrl: p.get('duckdbModuleUrl') ?? undefined,
    contigColumn: p.get('contigColumn') ?? undefined,
    posColumn: p.get('posColumn') ?? undefined,
  };
}

const root = document.getElementById('bench-status');
const cfg = readConfig();
if (cfg) {
  installBenchHarness(cfg);
  document.documentElement.setAttribute('data-bench-ready', '1');
  if (root) root.textContent = `bench harness ready · parquet=${cfg.parquetUrl}`;
} else {
  document.documentElement.setAttribute('data-bench-ready', '0');
  if (root) root.textContent = 'bench harness: missing cacheBaseUrl / parquetUrl query params';
}
