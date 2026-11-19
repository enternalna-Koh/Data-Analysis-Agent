import assert from 'node:assert/strict';
import {readFile,access} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import JSZip from 'jszip';
import YAML from 'yaml';
const root=resolve(process.argv[2]||resolve(import.meta.dirname,'../..'));
const read=p=>readFile(join(root,p),'utf8');
const dev=JSON.parse(await read('.devcontainer/devcontainer.json'));
assert.deepEqual(dev.forwardPorts,[3081]);assert.equal(dev.portsAttributes['3081'].visibility,'private');
assert.equal(dev.otherPortsAttributes.onAutoForward,'ignore');
const compose=YAML.parse(await read('deploy/codespaces/compose.yaml'));
for(const service of Object.values(compose.services))for(const port of service.ports||[])assert.match(port,/^127\.0\.0\.1:/);
assert.deepEqual(Object.keys(compose.services.jupyter.environment||{}),[]);
assert.equal(compose.services.jupyter.env_file,'../../.runtime/briefer/jupyter.env');
assert.ok(!compose.services.jupyter.volumes.some(v=>v.includes('docker.sock')||v.includes('dsh-web')));
const inventory=JSON.parse(await read('deploy/codespaces/export-inventory.json'));
if (inventory.version === 2) {
  const files = new Set(inventory.files);
  const requireFile = path => assert.ok(files.has(path), 'Release file missing: ' + path);
  for (const path of ['README.md', '.gitignore', '.gitattributes', 'deploy/codespaces/wait-for-docker.sh',
    'briefer-integration/native-ui/build-tools/package-lock.json', 'vendor/sheetjs/xlsx-0.20.3.tgz',
    'graphic-walker/LICENSE', 'graphic-walker/LICENSE2', 'vtable/LICENSE', 'deploy/codespaces/BRIEFER-LICENSE',
    'data-platform/seed/Chinook-LICENSE.md', 'data-platform/connector-python/uv.lock']) requireFile(path);
  const components = JSON.parse(await read('integrations/components.json'));
  for (const entry of components.entries) {
    requireFile(entry.source);
    if (entry.mode === 'verify') requireFile(entry.target);
  }
  for (const name of inventory.brieferOverrides) requireFile('deploy/codespaces/briefer-overrides/' + name);
  const pkg = JSON.parse(await read('package.json'));
  for (const command of Object.values(pkg.scripts)) {
    for (const argument of command.split(/\s+/)) if (argument.endsWith('.mjs')) requireFile(argument);
  }
  for (const match of (await read('README.md')).matchAll(/\]\(([^)#]+)\)/g)) {
    if (!match[1].includes('://')) requireFile(match[1]);
  }
  for (const name of files) {
    assert.ok(!/^(?:outputs|node_modules|\.git|artifacts)\/|\/node_modules\/|\.sqlite(?:3)?$|\.log$/i.test(name), name);
    if (name.startsWith('dsh-web/')) assert.match(name, /^dsh-web\/profiles\/web\/(package\.json|pnpm-(?:workspace|lock)\.yaml)$/);
    if (name.endsWith('.xlsx')) assert.match(name, /^graphic-analysis\/file-adapter\/templates\/eds-(summary|details)-v1\.xlsx$/);
  }
}
for(const path of ['deploy/codespaces/Jupyter.Dockerfile','deploy/codespaces/kernel-requirements.txt','deploy/codespaces/cordis.patch.yml','scripts/prepare-briefer.mjs','briefer-integration/native-ui/build.mjs','data-platform/seed/001-chinook.sql','data-platform/seed/002-catalog.sql']){
  assert.ok(inventory.files.includes(path),`Required build input missing from export: ${path}`);
  await access(join(root,path));
}
assert.equal(inventory.localCredentialsIncluded,false);assert.equal(inventory.runtimeDataIncluded,false);
assert.ok(!inventory.files.some(p=>/(^|\/)(\.runtime|botharness|sessions|storages|attachments|\.git)(\/|$)|\.credentials|\.env$|\.db$|\.csv$/i.test(p)));
for(const path of inventory.files)await access(join(root,path));
const report=await read('graphic-analysis/file-adapter/alarm-report-template.mjs');
for(const kind of ['summary','details']){
  const bytes=await readFile(join(root,`graphic-analysis/file-adapter/templates/eds-${kind}-v1.xlsx`));
  assert.ok(report.includes(createHash('sha256').update(bytes).digest('hex')),'Registered template hash differs');
  const zip=await JSZip.loadAsync(bytes);
  assert.ok(!Object.keys(zip.files).some(n=>n.startsWith('docProps/')&&!n.endsWith('/')));
  const sheet=await zip.file('xl/worksheets/sheet1.xml').async('string');
  for(const match of sheet.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)){
    const [,col,num]=/\br="([A-Z]+)(\d+)"/.exec(match[1]);
    const row=Number(num),index=[...col].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
    if(kind==='details'?row>1:row>=8&&index>=6)assert.equal(match[2]||'','',`Historical value in ${kind} ${col}${row}`);
  }
}
console.log(`Export checks passed: ${inventory.files.length} files; private entry port; no runtime data; cleared report records and registered hashes.`);
