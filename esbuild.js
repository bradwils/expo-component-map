// Bundles the extension (and the TypeScript compiler it uses for parsing)
// into dist/extension.js, and the Map webview (cytoscape + dagre) into
// dist/webview.js. `vscode` is provided by VS Code at runtime.
const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

async function main() {
  const contexts = await Promise.all([
    esbuild.context({
      ...common,
      entryPoints: ['src/extension.ts'],
      format: 'cjs',
      platform: 'node',
      target: 'node18',
      outfile: 'dist/extension.js',
      external: ['vscode'],
    }),
    esbuild.context({
      ...common,
      entryPoints: ['src/webview/main.ts'],
      format: 'iife',
      platform: 'browser',
      target: 'es2020',
      outfile: 'dist/webview.js',
      // The webview is always minified: it is loaded on every panel open.
      minify: true,
    }),
  ]);
  if (watch) {
    await Promise.all(contexts.map((c) => c.watch()));
  } else {
    await Promise.all(contexts.map((c) => c.rebuild()));
    await Promise.all(contexts.map((c) => c.dispose()));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
