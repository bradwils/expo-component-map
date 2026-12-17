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
      // ws's optional native speed-ups are not needed.
      external: ['vscode', 'bufferutil', 'utf-8-validate'],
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
    // Screen Inspector: the panel UI, and the script injected into the Expo web page.
    esbuild.context({
      ...common,
      entryPoints: ['src/webview/inspector.ts'],
      format: 'iife',
      platform: 'browser',
      target: 'es2020',
      outfile: 'dist/inspectorView.js',
      minify: true,
    }),
    esbuild.context({
      ...common,
      entryPoints: ['src/inspector/main.ts'],
      format: 'iife',
      platform: 'browser',
      target: 'es2019',
      outfile: 'dist/inspector.js',
      sourcemap: false,
      minify: production,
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
