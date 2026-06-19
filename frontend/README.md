# gnomad-bench dashboard (Phase 6)

Visx + React dashboard for the gnomAD datastore benchmark. Reads the Phase-5
SQLite results store via a JSON snapshot. See `../docs/phase6-dashboard.md` for
the figure list, cross-phase contracts, and the final-pass execution steps.

```bash
npm install
npm run make-fixture    # synthetic fixture → src/fixtures/{bench.sqlite,sample.json}
npm run selftest        # acceptance checks (numbers==DB, renders, export)
npm run typecheck       # tsc (app + node)
npm run dev             # http://localhost:5174
```

To chart real results, export the live store first:

```bash
npm run export-results -- --db ../benchmark/results/bench.sqlite --out public/benchmark-data.json
```

`legacy-peer-deps` is set (`.npmrc`) because @visx 3.x declares React 16–18 peers
but is React-19-compatible at runtime, matching `gnomad-browser-lite/frontend`.
