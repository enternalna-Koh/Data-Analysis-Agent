import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';

// The pinned Graphic Walker esbuild predates import attributes. JSON is bundled,
// so remove only the known policy import attribute at this build boundary.
export async function bundleBrieferContracts(root, options = {}) {
  const {build} = createRequire(resolve(root, 'graphic-walker/package.json'))('esbuild');
  const policyPath = resolve(root, 'data-platform/connections/sql-policy.mjs');
  return build({
    entryPoints:[resolve(root, 'briefer-integration/contracts/index.mjs')],
    bundle:true, platform:'node', format:'esm', target:'node18', logLevel:'silent',
    ...options,
    plugins:[{name:'policy-import-attribute', setup(builder) {
      builder.onLoad({filter:/sql-policy\.mjs$/}, async args => {
        if (resolve(args.path) !== policyPath) return;
        const source = await readFile(args.path, 'utf8');
        const expected = "import policy from './sql-policy.json' with {type:'json'};";
        if (!source.includes(expected)) throw new Error('SQL policy import changed; review bundling compatibility.');
        return {contents:source.replace(expected, "import policy from './sql-policy.json';"), loader:'js'};
      });
    }}],
  });
}
