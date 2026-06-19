import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// Forked from gnomad-browser-lite/frontend/vite.config.ts (minus the CopilotKit
// bridge proxy + svgr, which this dashboard does not use).
//
// Multi-page: `index.html` is the dashboard; `bench-harness.html` is the axis-3
// (Phase 7) browser-direct harness the Playwright driver loads headlessly in the
// export bucket's GCP zone. The harness page pulls in DuckDB-WASM at runtime from
// a CDN, so it adds no build-time dependency.
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        benchHarness: resolve(__dirname, 'bench-harness.html'),
      },
    },
  },
  server: {
    port: parseInt(process.env.VITE_PORT || '5174'),
    strictPort: true,
  },
});
