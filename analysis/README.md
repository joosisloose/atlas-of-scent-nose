# Virtual Nose analysis library

TypeScript, no runtime dependencies. Runs in a browser, in Node and under test.

```bash
npm install
npm test        # 30 tests on a synthetic node
npm run typecheck
```

| Module | What it does |
|---|---|
| `parse.ts` | Reads a node CSV into complete scans per sensor; `binScans` compacts long recordings |
| `fingerprint.ts` | Fingerprint (median per heater step), response against a baseline or reference, shape similarity, ranking, change detection, timeline |
| `payload.ts` | Validates compact scan data from an untrusted source |
| `serial.ts` | The node's USB protocol (L / D / X) and a small Web Serial client for browsers |
| `types.ts` | Shared types |

See the top-level README for how the analysis works and what it can and
can't tell you.
