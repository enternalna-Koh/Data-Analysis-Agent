import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { syncComponentBoundaries } from './sync-component-boundaries.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
await syncComponentBoundaries(root, { dshHome: process.env.DSH_BUILD_HOME, dshVersion: process.env.DSH_BUILD_VERSION });
const gw = join(root, 'graphic-walker');
const app = join(gw, 'packages/graphic-walker');
const require = createRequire(join(gw, 'package.json'));
const { build: bundle } = require('esbuild');
await mkdir(join(root, 'graphic-analysis/dist'), { recursive: true });
if (!process.argv.includes('--adapters-only')) await bundle({
  entryPoints: [join(root, 'graphic-analysis/gw-adapter/integration/server.ts')],
  outfile: join(root, 'graphic-analysis/dist/engine.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24',
  alias: { '@': join(app, 'src') }, nodePaths: [join(gw, 'node_modules')],
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning'
});
if (!process.argv.includes('--server-only')) {
  await mkdir(join(root, 'briefer-integration/dist'), { recursive:true });
  await bundle({entryPoints:[join(root,'briefer-integration/frontend/events.mjs')],outfile:join(root,'briefer-integration/dist/events.js'),bundle:true,platform:'browser',format:'esm',target:'es2022',external:['/features/*'],logLevel:'warning'});
  if(await readFile(join(root,'briefer-integration/dist/native/notebook.js')).then(()=>true,()=>false)) {
    await writeFile(join(root,'briefer-integration/dist/notebook.js'),"export {mountNotebook} from '/api/briefer/v1/assets/native/notebook.js';\n");
  } else await bundle({
    entryPoints:[join(root,'briefer-integration/frontend/notebook.mjs')],
    outfile:join(root,'briefer-integration/dist/notebook.js'),
    bundle:true, platform:'browser', format:'esm', target:'es2022', minify:true,
    loader:{'.css':'text'}, external:['/api/*'], define:{'process.env.NODE_ENV':'"production"'}, logLevel:'warning'
  });
  const { build } = require('vite');
  const reactPlugin = require('@vitejs/plugin-react');
  const packageVersion = name => require(`${name}/package.json`).version;
  const versions = { react: packageVersion('react'), reactDom: packageVersion('react-dom') };
  if (versions.react !== versions.reactDom) throw new Error('GW React / React DOM versions do not match');
  if (!process.argv.includes('--adapters-only')) await build({
    root: app, configFile: false,
    plugins: [(reactPlugin.default ?? reactPlugin)()],
    define: { 'process.env.NODE_ENV': '"production"' },
    resolve: {
      alias: [
        { find: '@', replacement: join(app, 'src') },
        { find: /^mobx$/, replacement: join(gw, 'node_modules/mobx') },
        { find: /^mobx-react-lite$/, replacement: join(gw, 'node_modules/mobx-react-lite') },
        { find: /^d3-format$/, replacement: require.resolve('d3-format') },
        { find: /^react-dom\/server$/, replacement: join(gw, 'node_modules/react-dom/server.browser.js') },
        { find: /^react(?=\/|$)/, replacement: join(gw, 'node_modules/react') },
        { find: /^react-dom(?=\/|$)/, replacement: join(gw, 'node_modules/react-dom') }
      ], dedupe: ['react', 'react-dom'],
    },
    css: { postcss: { plugins: [
      require('tailwindcss')({ ...require(join(app, 'tailwind.config.js')), content: [join(app, 'src/**/*.{ts,tsx}')] }),
      require('autoprefixer')()
    ] } },
    build: {
      outDir: join(root, 'graphic-analysis/dist/browser'), emptyOutDir: true, copyPublicDir: false,
      lib: { entry: {'graphic-analysis':join(root, 'graphic-analysis/ui/mount.tsx'),'notebook':join(root,'graphic-analysis/ui/notebook-mount.tsx')}, formats: ['es'], fileName: (_format,name) => `${name}.js` },
      rollupOptions: {
        onwarn(warning, warn) { if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning); },
        output: { assetFileNames: 'assets/[name]-[hash][extname]', chunkFileNames:'assets/[name]-[hash].js' }
      },
      sourcemap: false, minify: 'esbuild', chunkSizeWarningLimit: 12000
    },
    logLevel: 'warn'
  });
  await bundle({
    entryPoints: [join(root, 'graphic-analysis/gw-adapter/events.mjs')],
    outfile: join(root, 'graphic-analysis/dist/browser/events.js'),
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'warning'
  });
  await bundle({
    entryPoints: [join(root, 'packages/table-sdk/index.mjs')],
    outfile: join(root, 'graphic-analysis/dist/browser/table-sdk.js'),
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning'
  });
  await bundle({
    entryPoints: [join(root, 'graphic-analysis/dsh-adapter/tables/client.mjs')],
    outfile: join(root, 'graphic-analysis/dist/browser/tables.js'),
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'warning'
  });
  await bundle({
    entryPoints: [join(root, 'graphic-analysis/dsh-adapter/workspace.mjs')],
    outfile: join(root, 'graphic-analysis/dist/browser/workspace.js'),
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'text' }, external: ['/api/*'], logLevel: 'warning'
  });
  await bundle({
    entryPoints: [join(root, 'graphic-analysis/dsh-adapter/tab-navigation.mjs')],
    outfile: join(root, 'graphic-analysis/dist/browser/tab-navigation.js'),
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'warning'
  });
  await bundle({
    entryPoints:[join(root,'graphic-analysis/ui/files/mount.tsx')],outfile:join(root,'graphic-analysis/dist/browser/import.js'),
    bundle:true,platform:'browser',format:'esm',target:'es2022',minify:true,jsx:'automatic',loader:{'.css':'text'},
    alias:{react:join(gw,'node_modules/react'),'react-dom':join(gw,'node_modules/react-dom')},nodePaths:[join(gw,'node_modules')],
    define:{'process.env.NODE_ENV':'"production"'},external:['/features/*'],logLevel:'warning'
  });
  const assets = await readdir(join(root, 'graphic-analysis/dist/browser/assets')).catch(() => []);
  for (const name of assets.filter(name => name.endsWith('.css'))) {
    if ((await readFile(join(root, 'graphic-analysis/dist/browser/assets', name), 'utf8')).trim()) throw new Error(`Unscoped editor CSS asset: ${name}. Integrate it into GW ShadowDom before shipping.`);
  }
  await writeFile(join(root, 'graphic-analysis/dist/browser/runtime.json'), JSON.stringify({ ...versions, css: assets.filter(name => name.endsWith('.css')).map(name => `assets/${name}`) }));
}
console.log('Graphic analysis build completed.');
