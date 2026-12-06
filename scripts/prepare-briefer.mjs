import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {connectionSecrets} from '../data-platform/connections/secrets.mjs';
import {bundleBrieferContracts} from './bundle-briefer-contracts.mjs';
const sourceOnly = process.argv.includes('--source-only');
const root = resolve(import.meta.dirname, '..');
const source = resolve(process.env.BRIEFER_SOURCE || resolve(root, '../dsh-briefer-test/briefer'));
const runtime = resolve(root, '.runtime/briefer');
if (!sourceOnly) await mkdir(runtime, { recursive: true });
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
if (commit !== '2ee5e84b2b40a065cbe37f780e27c228dcbf9174') throw new Error('Briefer baseline changed; review adapters before installing extensions.');
const hash = text => createHash('sha256').update(text.replaceAll('\r\n','\n')).digest('hex');
const recordPath = resolve(runtime, 'extension-install.json');
const record = sourceOnly ? {} : JSON.parse(await readFile(recordPath, 'utf8').catch(() => '{}'));
async function install(relative, content) {
  const target = resolve(source, relative);
  const old = await readFile(target, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (old !== null && hash(old) !== hash(content) && (!record[relative] || hash(old) !== record[relative])) throw new Error(`Briefer extension edited externally: ${relative}`);
  await mkdir(dirname(target), { recursive:true }); await writeFile(target, content); record[relative] = hash(content);
}
await install('apps/api/src/integration/local-analysis.js', await readFile(resolve(root, 'integrations/briefer-extensions/local-analysis.js'), 'utf8'));
await install('apps/api/src/integration/local-native.js', await readFile(resolve(root, 'integrations/briefer-extensions/local-native.js'), 'utf8'));
for (const name of ['local-execution.js', 'local-outputs.js', 'local-platform-sql.js', 'local-lineage.js', 'local-sql-mode.js', 'local-presentation.js', 'local-trash.js', 'python-output-contract.js', 'local-run-list.js', 'local-project-initialization.js', 'local-note-position.js']) await install(`apps/api/src/integration/${name}`, await readFile(resolve(root, 'integrations/briefer-extensions', name), 'utf8'));
const bundledContracts = await bundleBrieferContracts(root, {write:false});
await install('apps/api/src/integration/local-contracts.mjs', bundledContracts.outputFiles[0].text);
async function patch(relative, edits, migrations = []) {
  const target = resolve(source, relative);
  let content = (await readFile(target, 'utf8')).replaceAll('\r\n','\n');
  if (record[relative] && hash(content) !== record[relative]) throw new Error(`Review modified Briefer hook before applying: ${relative}`);
  // Upgrade a previously recorded local hook before applying the baseline patch.
  for (const [before, after] of migrations) if (!content.includes(after) && content.includes(before)) content = content.replace(before, after);
  for (const [before, after] of edits) {
    if (content.includes(after)) continue;
    if (content.split(before).length !== 2) throw new Error(`Briefer hook anchor changed: ${relative}`);
    content = content.replace(before, after);
  }
  await writeFile(target, content); record[relative] = hash(content);
}
await patch('apps/api/src/index.ts', [
  ["import { runSchedule } from './schedule/index.js'", "import { runSchedule } from './schedule/index.js'\nimport { localAnalysisRouter } from './integration/local-analysis.js'"],
  ["  app.use('/auth', authRouter(socketServer.io))", "  app.use('/integration/local/v1', localAnalysisRouter(socketServer.io))\n  // Dedicated local execution deployment exposes only the authenticated bridge.\n  if (process.env['BRIEFER_LOCAL_ONLY'] === 'true') app.use(['/auth', '/v1'], (_req, res) => { res.sendStatus(404) })\n  app.use('/auth', authRouter(socketServer.io))"],
]);
await patch('apps/api/src/yjs/v2/index.ts', [
  ["import * as Y from 'yjs'", "import * as Y from 'yjs'\nimport { prepareLocalDocument } from '../../integration/local-analysis.js'"],
  ['    const loadStateResult = await persistor.load(tx)', '    const loadStateResult = await persistor.load(tx)\n    prepareLocalDocument(loadStateResult.ydoc)'],
]);
await patch('apps/api/src/yjs/v2/executor/executor.ts', [
  ["import { exhaustiveCheck } from '@briefer/types'", "import { exhaustiveCheck } from '@briefer/types'\nimport { executeLocalItem } from '../../../integration/local-execution.js'"],
  ["    switch (data._tag) {\n      case 'python': {", "    await executeLocalItem({documentId:this.documentId, item, batch, block:data.block, tag:data._tag, metadata:data.metadata}, async (item: ExecutionQueueItem) => {\n    switch (data._tag) {\n      case 'python': {"],
  ["        exhaustiveCheck(data)\n    }\n  }\n\n  private getExecutionItemData", "        exhaustiveCheck(data)\n    }\n    })\n  }\n\n  private getExecutionItemData"],
]);
await patch('packages/editor/src/blocks/index.ts', [
  ["  return switchBlockType<YBlock>(block, {\n    onSQL: (block) => duplicateSQLBlock", "  const duplicated = switchBlockType<YBlock>(block, {\n    onSQL: (block) => duplicateSQLBlock"],
  ["      duplicatePivotTableBlock(newBlockId, block, blocks, !duplicatingDocument),\n  })\n}", "      duplicatePivotTableBlock(newBlockId, block, blocks, !duplicatingDocument),\n  })\n  // Application-owned GW configuration must survive copying and Save snapshots.\n  const extension = block as Y.XmlElement<any>\n  const target = duplicated as Y.XmlElement<any>\n  for (const key of ['renderer', 'gw', 'gwLegacyBackup', 'integrationMarkdown', 'notebookOutputName', 'notebookPresentation', 'notebookPresentationCollapsed', ...(newBlockId === block.getAttribute('id') ? ['notebookOutputs', 'notebookExecution', 'notebookStale', 'notebookPresentationEvidence'] : [])]) {\n    const value = extension.getAttribute(key)\n    if (value !== undefined) target.setAttribute(key, JSON.parse(JSON.stringify(value)))\n  }\n  if (newBlockId !== block.getAttribute('id') && target.getAttribute('notebookPresentation')) { const {evidenceOutputIds, ...intent} = target.getAttribute('notebookPresentation'); target.setAttribute('notebookPresentation', {...intent, role: intent.role === 'caveat' ? 'caveat' : 'verification'}) }\n  if (extension.getAttribute('renderer') === 'gw' && newBlockId !== block.getAttribute('id')) { target.setAttribute('output', null); target.setAttribute('error', null) }\n  return duplicated\n}"],
], [["? ['notebookOutputs', 'notebookExecution', 'notebookStale'] : []", "? ['notebookOutputs', 'notebookExecution', 'notebookStale', 'notebookPresentationEvidence'] : []"], ["'integrationMarkdown', 'notebookOutputName', ...(newBlockId", "'integrationMarkdown', 'notebookOutputName', 'notebookPresentation', 'notebookPresentationCollapsed', ...(newBlockId"], ["  if (extension.getAttribute('renderer') === 'gw' && newBlockId !== block.getAttribute('id'))", "  if (newBlockId !== block.getAttribute('id') && target.getAttribute('notebookPresentation')) { const {evidenceOutputIds, ...intent} = target.getAttribute('notebookPresentation'); target.setAttribute('notebookPresentation', {...intent, role: intent.role === 'caveat' ? 'caveat' : 'verification'}) }\n  if (extension.getAttribute('renderer') === 'gw' && newBlockId !== block.getAttribute('id'))"], ["['renderer', 'gw', 'gwLegacyBackup', ...", "['renderer', 'gw', 'gwLegacyBackup', 'integrationMarkdown', ..."], ["'integrationMarkdown', ...(newBlockId", "'integrationMarkdown', 'notebookOutputName', 'notebookPresentation', 'notebookPresentationCollapsed', ...(newBlockId"], ["? ['notebookOutputs'] : []", "? ['notebookOutputs', 'notebookExecution', 'notebookStale', 'notebookPresentationEvidence'] : []"]]);
await patch('apps/api/src/yjs/v2/documents.ts', [
  ["      // duplicate layout\n", "      // Translate application-owned GW producer references when copying a document.\n      if (!config.keepIds) for (const block of newBlocksMap.values()) {\n        const extension = block as Y.XmlElement<any>\n        const gw = extension.getAttribute('gw')\n        if (gw?.input) extension.setAttribute('gw', {...gw, input:{...gw.input, producerBlockId:idMap.get(gw.input.producerBlockId) ?? null, binding:'upstream', pinnedOutputId:undefined}})\n      }\n\n      // duplicate layout\n"],
]);
if (sourceOnly) {
  console.log(`Briefer ${commit.slice(0,7)} source prepared without runtime credentials.`);
  process.exit(0);
}
await writeFile(recordPath, JSON.stringify(record, null, 2));
const secret = () => randomBytes(32).toString('hex');
const configPath = resolve(runtime, 'config.json');
let config = JSON.parse(await readFile(configPath, 'utf8').catch(() => 'null'));
if (!config) { config = { version:1, apiUrl:'http://127.0.0.1:8094', key:secret() }; await writeFile(configPath, JSON.stringify(config, null, 2)); }
const envPath = resolve(runtime, 'runtime.env');
try { await readFile(envPath); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const password = secret();
  const env = {
    POSTGRES_PASSWORD:password, POSTGRES_USERNAME:'briefer', POSTGRES_HOSTNAME:'postgres', POSTGRES_PORT:'5432', POSTGRES_DATABASE:'briefer', POSTGRES_SSL_DISABLED:'true', POSTGRES_PRISMA_URL:`postgresql://briefer:${password}@postgres:5432/briefer?schema=public`,
    LOG_LEVEL:'warn', API_URL:'http://localhost:8094', FRONTEND_URL:'http://localhost:3081', ALLOW_HTTP:'true',
    LOGIN_JWT_SECRET:secret(), AUTH_JWT_SECRET:secret(), ENVIRONMENT_VARIABLES_ENCRYPTION_KEY:secret(), DATASOURCES_ENCRYPTION_KEY:secret(), WORKSPACE_SECRETS_ENCRYPTION_KEY:secret(),
    AI_API_URL:'http://127.0.0.1:8000', AI_API_USERNAME:secret(), AI_API_PASSWORD:secret(), PYTHON_ALLOWED_LIBRARIES:'plotly,matplotlib,numpy,pandas',
    JUPYTER_HOST:'jupyter', JUPYTER_PORT:'8888', JUPYTER_TOKEN:secret(), DISABLE_ANONYMOUS_TELEMETRY:'true', DISABLE_UPDATE_CHECK:'true',
    BRIEFER_INTEGRATION_KEY:config.key, BRIEFER_INTEGRATION_DIR:'/integration-data', BRIEFER_LOCAL_ONLY:'true', DATA_PLATFORM_API_URL:'http://host.docker.internal:8096',
  };
  await writeFile(envPath, Object.entries(env).map(([key,value]) => `${key}=${value}`).join('\n')+'\n');
}
const paths = execFileSync('git', ['ls-files','-z','--cached','--others','--exclude-standard'], { cwd:source, encoding:'utf8' }).split('\0').filter(Boolean);
// Python kernels receive only their own token, never backend/DB credentials.
let runtimeEnv=await readFile(envPath,'utf8');
// Service-to-service credential stays in the API environment only.
const connectionServiceToken=await connectionSecrets.internalToken();
runtimeEnv=runtimeEnv.replace(/^DATA_CONNECTION_SERVICE_TOKEN=.*(?:\r?\n|$)/m,'');
runtimeEnv=runtimeEnv.trimEnd()+`\nDATA_CONNECTION_SERVICE_TOKEN=${connectionServiceToken}\n`;
await writeFile(envPath,runtimeEnv);
if (!/^DATA_PLATFORM_API_URL=/m.test(runtimeEnv)) {
  runtimeEnv += 'DATA_PLATFORM_API_URL=http://host.docker.internal:8096\n';
  await writeFile(envPath, runtimeEnv);
}
const subset=names=>runtimeEnv.split(/\r?\n/).filter(line=>names.includes(line.split('=')[0])).join('\n')+'\n';
await writeFile(resolve(runtime,'jupyter.env'),subset(['JUPYTER_TOKEN','DATA_PLATFORM_API_URL']));
await writeFile(resolve(runtime,'postgres.env'),subset(['POSTGRES_PASSWORD']));
const files = {};
for (const path of [...new Set(paths)].sort()) files[path] = createHash('sha256').update(await readFile(resolve(source,path))).digest('hex');
await writeFile(resolve(runtime,'source-files.json'), JSON.stringify(files));
console.log(`Briefer ${commit.slice(0,7)} prepared; ${Object.keys(files).length} source files. Credentials remain in .runtime/briefer/.`);
