import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Forked from gnomad-browser-lite/frontend/vite.config.ts (minus the CopilotKit
// bridge proxy + svgr, which this dashboard does not use).
export default defineConfig({
  plugins: [react()],
  server: {
    port: parseInt(process.env.VITE_PORT || '5174'),
    strictPort: true,
  },
});
