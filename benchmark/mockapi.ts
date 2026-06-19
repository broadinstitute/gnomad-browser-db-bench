/**
 * Synthetic local stand-in for the shared Rust VariantBackend API, used ONLY to
 * validate the Phase 5 runner without real infra (build-first scope). It mimics
 * the contract the runner depends on:
 *
 *   - routes:   /api/gene/:id/variants, /api/region/:region, /api/variant/:id,
 *               /api/search
 *   - headers:  `Server-Timing: db;dur=…, deserialize;dur=…` and
 *               `x-cache: bypass|miss|moka-hit`
 *   - ?no_cache=true bypasses the (simulated) moka cache
 *   - a realistic cold-vs-warm gap: the FIRST DB hit of a key after a cache
 *     clear is ~5× slower; `POST /__mock/cold-reset` simulates the SSH cold
 *     protocol (drop_caches / DB cache clear) so the runner's cold assertion is
 *     genuinely exercised.
 *   - `GET /__mock/blob?bytes=N` serves N bytes for axis-2 bandwidth calibration.
 *
 * Latencies are real async delays (setTimeout) so the runner's concurrency
 * engine sees true in-flight counts — that's what makes the achieved-concurrency
 * check meaningful.
 */

import { createServer, type Server } from 'node:http';

interface MockState {
  dbWarm: Set<string>; // keys whose DB/OS cache is warm (cleared by cold-reset)
  moka: Set<string>; // keys present in the API moka cache (cleared by cold-reset)
}

const BASE_DB_MS: Record<string, number> = {
  'gene-view': 8,
  'region-100kb': 14,
  'variant-by-id': 4,
  search: 3,
};

const PAYLOAD_VARIANTS: Record<string, number> = {
  'gene-view': 1200, // a gene view returns many variants
  'region-100kb': 300,
  'variant-by-id': 1,
  search: 8,
};

function classify(pathname: string): { queryType: string } {
  if (/^\/api\/gene\/.+\/variants$/.test(pathname)) return { queryType: 'gene-view' };
  if (/^\/api\/region\//.test(pathname)) return { queryType: 'region-100kb' };
  if (/^\/api\/variant\//.test(pathname)) return { queryType: 'variant-by-id' };
  if (/^\/api\/search$/.test(pathname)) return { queryType: 'search' };
  return { queryType: 'unknown' };
}

function makeBody(queryType: string): unknown {
  const n = PAYLOAD_VARIANTS[queryType] ?? 1;
  const variant = (i: number) => ({
    variant_id: `21-${10000000 + i}-G-A`,
    pos: 10000000 + i,
    ref: 'G',
    alt: 'A',
    freq: { all: { ac: i % 50, an: 100000, af: (i % 50) / 100000 } },
    consequence: 'missense_variant',
  });
  const variants = Array.from({ length: n }, (_, i) => variant(i));
  switch (queryType) {
    case 'gene-view':
      // Matches GeneVariantsResponse { gene, variants, total }.
      return {
        gene: { gene_id: 'ENSG00000142192', symbol: 'APP', chrom: '21', start: 25880550, stop: 26171128 },
        variants,
        total: variants.length,
      };
    case 'region-100kb':
      return { region: { chrom: '21', start: 10400000, end: 10500000 }, variants, total: variants.length };
    case 'variant-by-id':
      return variants[0];
    case 'search':
      return { query: 'APP', results: variants.map((v) => ({ ensembl_id: 'ENSG…', symbol: 'APP' })), total: n };
    default:
      return { error: 'unknown' };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface MockApi {
  url: string;
  resetUrl: string;
  blobUrl: string;
  close: () => Promise<void>;
  server: Server;
}

export function startMockApi(): Promise<MockApi> {
  const state: MockState = { dbWarm: new Set(), moka: new Set() };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // Cold-protocol simulation hook (stands in for SSH drop_caches/DB clear).
    if (pathname === '/__mock/cold-reset' && req.method === 'POST') {
      state.dbWarm.clear();
      state.moka.clear();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cleared: true }));
      return;
    }

    // Bandwidth calibration object for axis-2 transfer subtraction.
    if (pathname === '/__mock/blob') {
      const bytes = Math.max(1, Number(url.searchParams.get('bytes') ?? '1000000'));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes) });
      res.end(Buffer.alloc(bytes, 1));
      return;
    }

    const { queryType } = classify(pathname);
    if (queryType === 'unknown') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    const noCache = url.searchParams.get('no_cache') === 'true';
    const key = pathname; // cache key independent of the no_cache flag

    let dbMs: number;
    let deserMs: number;
    let xcache: string;

    if (!noCache && state.moka.has(key)) {
      // moka hit: serve from cache, near-zero DB work.
      dbMs = 0.05;
      deserMs = 0.02;
      xcache = 'moka-hit';
    } else {
      const cold = !state.dbWarm.has(key);
      const base = BASE_DB_MS[queryType] ?? 5;
      dbMs = cold ? base * 5 : base; // cold DB/OS cache ≈ 5× slower
      state.dbWarm.add(key);
      deserMs = (PAYLOAD_VARIANTS[queryType] ?? 1) * 0.004; // proportional to payload
      xcache = noCache ? 'bypass' : 'miss';
      if (!noCache) state.moka.add(key);
    }

    // Hold the connection for the simulated server time so in-flight concurrency
    // is real for the runner's achieved-concurrency check.
    await sleep(dbMs + deserMs);

    const body = JSON.stringify(makeBody(queryType));
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-cache': xcache,
      'server-timing': `db;dur=${dbMs.toFixed(3)}, deserialize;dur=${deserMs.toFixed(3)}`,
    });
    res.end(body);
  });

  return new Promise((resolveFn) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;
      resolveFn({
        url: base,
        resetUrl: `${base}/__mock/cold-reset`,
        blobUrl: `${base}/__mock/blob?bytes=2000000`,
        server,
        close: () => new Promise((c) => server.close(() => c())),
      });
    });
  });
}
