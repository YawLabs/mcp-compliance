import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    dts: false,
    clean: true,
    target: 'node20',
    banner: { js: '#!/usr/bin/env node' },
  },
  {
    entry: {
      runner: 'src/runner.ts',
      'mcp/server': 'src/mcp/server.ts',
    },
    format: ['esm'],
    // Declarations come from `tsc -p tsconfig.build.json` in the build script,
    // not from tsup. tsup 8.5.1 bundles rollup-plugin-dts@6.1.1, which is built
    // against TypeScript 5.x and crashes on TypeScript 7 (the root export no
    // longer carries the compiler API). See tsconfig.build.json.
    dts: false,
    clean: false,
    target: 'node20',
  },
]);
