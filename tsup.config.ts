// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { defineConfig } from 'tsup';

/**
 * The ESM half of the build (scripts/build-cjs.mjs makes the CommonJS half from it):
 * - entry points (package.json "exports"): index, search, graph, ai, studio, and the cli;
 * - code splitting, so each module exists once (instanceof works across entry points) and code
 *   reached only through import() (the Studio, the AI engine, its tools and db.ask, MCP) is in
 *   chunks of its own, read from disk only when first used;
 * - minified, with source maps, and keepNames so classes keep their names (error.name,
 *   instanceof checks and stack traces read OrmError, EncryptionError, GraphError ...).
 */
export const ENTRIES = {
  index: 'src/index.ts',
  search: 'src/search/index.ts',
  graph: 'src/graph/index.ts',
  ai: 'src/ai/index.ts',
  studio: 'src/studio/index.ts',
};

/** The signature line, on top of every built file (below the "#!" line of the CLI) */
export const BANNER = '// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved';

export default defineConfig({
  entry: { ...ENTRIES, cli: 'src/cli.ts' },
  format: ['esm'],
  dts: { entry: ENTRIES, banner: BANNER },
  // Minifying drops comments; a banner is added after that, so it stays
  banner: { js: BANNER },
  clean: true,
  sourcemap: true,
  splitting: true,
  // esbuild already drops unused code; tsup's extra rollup pass is not needed
  treeshake: false,
  minify: true,
  keepNames: true,
  target: 'node20',
  platform: 'node',
  esbuildOptions(options) {
    options.chunkNames = 'chunks/[name]-[hash]';
  },
});
