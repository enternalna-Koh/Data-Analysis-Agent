// Runs in the isolated Linux build container. No edits to Briefer sources.
import {createRequire} from 'node:module';import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';import path from 'node:path';
import {adaptSQLResultLayout} from './sql-result-layout.mjs';
import {adaptCodeEditor} from './code-editor-adapter.mjs';
import {adaptProjectFiles,adaptProjectFileUpload} from './project-files-ui.mjs';
import {adaptMetricInsertionEditor,adaptMetricInsertionMenu} from './metric-insertion-adapter.mjs';
import {adaptReadonlyCodePresentation} from './readonly-code-presentation.mjs';
import {localizeNotebookChrome} from './ui-chinese.mjs';
import {adaptYProsemirrorSelection,prosemirrorSelectionModule} from './prosemirror-shadow.mjs';
const workspace=process.env.BRIEFER_SOURCE||'/workspace';
const buildTools=process.env.BRIEFER_BUILD_TOOLS||'/build-tools';
const outputDir=process.env.BRIEFER_NATIVE_OUTPUT||'/output';
const extensions=process.env.BRIEFER_EXTENSIONS||'/extensions';
const require=createRequire(path.join(workspace,'package.json')),esbuild=createRequire(path.join(buildTools,'package.json'))('esbuild');
// A clean Yarn workspace may keep react-dnd under apps/web. All integrated
// providers and upstream hooks must share that single React context instance.
const reactDndEntry=createRequire(path.join(workspace,'apps/web/package.json')).resolve('react-dnd');
const base=path.join(workspace,'apps/web/src'),integration=process.env.BRIEFER_NATIVE_UI||'/integration/native-ui';await mkdir(path.join(outputDir,'native'),{recursive:true});await mkdir('/tmp/briefer-native-shims',{recursive:true});
const aliases={
 'components/Layout':'Layout','hooks/useAuth':'useAuth','hooks/useSideBar':'useSideBar','hooks/useProperties':'useProperties','hooks/useDocument':'useDocument','hooks/useDocuments':null,'hooks/useYDoc':null,'hooks/useWorkspaces':'useWorkspaces','utils/env':null,'utils/workspaceEmbed':null,
 'components/ShareDropdown':'Empty','components/Comments':'UnavailablePanel','components/Schedules':'UnavailablePanel','components/Snapshots':'UnavailablePanel','components/ReusableComponents':'UnavailablePanel',
};
for(const [name,def] of Object.entries(aliases))await writeFile('/tmp/briefer-native-shims/'+name.replaceAll('/','_')+'.tsx',`export * from '${integration}/host';${def?`export {${def} as default} from '${integration}/host';`:''}`);
await writeFile('/tmp/briefer-native-shims/router.ts',`export {useRouter} from '${integration}/host';`);
await writeFile('/tmp/briefer-native-shims/link.ts',`export {Link as default} from '${integration}/host';`);
await writeFile('/tmp/briefer-native-shims/dynamic.tsx',`import React from 'react';export default function dynamic(loader){const C=React.lazy(loader);return props=><React.Suspense fallback={<div>正在加载编辑器…</div>}><C {...props}/></React.Suspense>}`);
await writeFile('/tmp/briefer-native-shims/dom.ts',`import * as dom from '${require.resolve('react-dom')}';import {runtime} from '${integration}/runtime';export * from '${require.resolve('react-dom')}';export const createPortal=(children,target,key)=>dom.createPortal(children,target===document.body?runtime.portal:target,key);export default {...dom,createPortal};`);
await writeFile('/tmp/briefer-native-shims/hotkeys.ts',`import {useHotkeys as original} from '${require.resolve('react-hotkeys-hook')}';import {runtime} from '${integration}/runtime';import {allowNativeHotkey} from '${integration}/hotkey-boundary';export * from '${require.resolve('react-hotkeys-hook')}';export function useHotkeys(keys,callback,options,deps){const settings=Array.isArray(options)?{}:options??{};return original(keys,callback,{...settings,enabled:(event,handler)=>allowNativeHotkey(event,runtime.host,settings,handler)},Array.isArray(options)?options:deps)}`);
const originals={visualizationV2:'visualizationV2',visualization:'visualization',pivotTable:'pivotTable',python:'python',sql:'sql',richText:'richText','sql-table':'sql/Table','number-view':'visualizationV2/VisualizationView'};
await writeFile('/tmp/briefer-native-shims/python.tsx',`export {PythonBlock as default} from '${integration}/code-block';`);
await writeFile('/tmp/briefer-native-shims/sql.tsx',`export {SQLBlock as default} from '${integration}/code-block';`);
const blockAliases={visualizationV2:integration+'/gw-block.tsx',visualization:integration+'/gw-legacy.tsx',pivotTable:integration+'/gw-pivot.tsx','pivotTable/PivotTable':integration+'/pivot-table.tsx',python:'/tmp/briefer-native-shims/python.tsx',sql:'/tmp/briefer-native-shims/sql.tsx',richText:integration+'/markdown-block.tsx','sql/Table':integration+'/table.tsx'};
let prosemirrorSelectionAdapted=false;
const plugin={name:'briefer-host-boundaries',setup(build){
 build.onLoad({filter:prosemirrorSelectionModule},async args=>{const source=await readFile(args.path,'utf8');const contents=adaptYProsemirrorSelection(source);prosemirrorSelectionAdapted=true;return {contents,loader:'js'};});
 build.onLoad({filter:/\/apps\/web\/src\/.*\.[jt]sx?$/},async args=>{let source=await readFile(args.path,'utf8');let changed=false;
 if(args.path.endsWith('/v2Editor/index.tsx')){source=adaptMetricInsertionEditor(source,integration+'/metric-insertion');changed=true;}
 if(args.path.endsWith('/v2Editor/PlusButton.tsx')){source=adaptMetricInsertionMenu(source);changed=true;}
 if(args.path.endsWith('/components/PrivateDocumentPage.tsx')){
   const aiTasksExpr='const aiTasks = useMemo(() => AITasks.fromYjs(yDoc), [yDoc])';
   if(!source.includes(aiTasksExpr))throw new Error('PrivateDocumentPage AI tasks boundary no longer matches the pinned Briefer source');
   source=`import {useNotebookAITasks} from '${integration}/notebook-ai-tasks';\n`+source.replace(aiTasksExpr,'const aiTasks = useNotebookAITasks(yDoc, props.document.id)');changed=true;
 }
 if(args.path.endsWith('/visualizationV2/VisualizationView.tsx')){
   const integerFormat='if (Number.isInteger(num)) {';
   if(!source.includes(integerFormat))throw new Error('Native Number formatting boundary changed');
   // An explicit decimal setting also applies to integer currency totals.
   source=source.replace(integerFormat,'if (Number.isInteger(num) && format.decimalPlaces <= 0) {');changed=true;
 }
 if(args.path.endsWith('/components/Files.tsx')){source=adaptProjectFiles(source,integration+'/project-files-ui.mjs');changed=true;}
 if(args.path.endsWith('/hooks/useFiles.ts')){source=adaptProjectFileUpload(source);changed=true;}
 if(args.path.endsWith('/v2Editor/CodeEditor/index.tsx')){source=adaptCodeEditor(source,integration+'/code-text-sync');changed=true;}
 if(args.path.endsWith('/components/EnvBar.tsx')){
   if(!source.includes('name="Python 3.9"'))throw new Error('Environment label boundary no longer matches the pinned Briefer source');
   source=source.replace('name="Python 3.9"','name="Python 内核"');changed=true;
 }
 if(args.path.endsWith('/environments/current/index.tsx')){
   const assumedValues=['Python 3.9','Local machine memory','Local machine CPU','Local machine GPU','Up to 5 Gigabit','<dd className="mt-1 text-sm text-gray-900">3.9</dd>','<dd className="mt-1 text-sm text-gray-900">23.0.1</dd>'];
   const requirements=/const requirements = `[\s\S]*?`/;
   if(assumedValues.some(value=>!source.includes(value))||!requirements.test(source))throw new Error('Environment information boundary no longer matches the pinned Briefer source');
   source=source.replace('Python 3.9','Python 内核')
     .replace(/Local machine (memory|CPU|GPU)|Up to 5 Gigabit/g,'未获取运行时信息')
     .replace('<dd className="mt-1 text-sm text-gray-900">3.9</dd>','<dd className="mt-1 text-sm text-gray-900">未获取运行时版本</dd>')
     .replace('<dd className="mt-1 text-sm text-gray-900">23.0.1</dd>','<dd className="mt-1 text-sm text-gray-900">未获取运行时版本</dd>')
     .replace(requirements,"const requirements = '未获取运行时依赖信息'");changed=true;
 }
 if(args.path.endsWith('/components/RunAllV2.tsx')){
   source=source.replaceAll('\r\n','\n');
   const inlineProps='  primary: boolean\n  userId: string\n}';
   const floatingClass="'flex items-center rounded-sm px-3 py-1 text-sm gap-x-1.5 absolute top-3 right-8 z-10'";
   if(!source.includes('total, remaining, status, failedBlockId')||!source.includes('{loading ? (')||!source.includes(inlineProps)||!source.includes(floatingClass))throw new Error('Run all boundary no longer matches the pinned Briefer source');
   source=source.replace('total, remaining, status, failedBlockId','total, remaining, status, failedBlockId, preparing')
     .replace('disabled={props.disabled}','disabled={props.disabled || preparing || status === \'aborting\'}')
     .replace('{loading ? (','{preparing ? (<span>正在保存更改…</span>) : loading ? (')
     .replace(inlineProps,'  primary: boolean\n  userId: string\n  inline?: boolean\n}')
     .replace(floatingClass,"clsx('flex items-center rounded-sm px-3 py-1 text-sm gap-x-1.5 whitespace-nowrap shrink-0', props.inline ? 'notebook-run-all-inline' : 'absolute top-3 right-8 z-10')");
   changed=true;
 }
 if(args.path.endsWith('/customBlocks/python/PythonOutput.tsx')){source=`import {HTMLTables} from '${integration}/table';\n`+source.replace('return <HTMLOutput output={props.output} />','return /<table[\\s>]/i.test(props.output.html) ? <HTMLTables html={props.output.html} /> : <HTMLOutput output={props.output} />');changed=true;}
 if(/\/customBlocks\/(python|sql)\/index\.tsx$/.test(args.path)){source=adaptReadonlyCodePresentation(source);changed=true;}
 if(args.path.endsWith('/customBlocks/python/index.tsx')){
   const normalized=source.replaceAll('\r\n','\n');
   const bug="if (aiTask?.getMetadata()._tag === 'edit-sql') {\n      aiTask.setAborting()";
   if(!normalized.includes(bug))throw new Error('Python AI abort boundary no longer matches the pinned Briefer source');
   source=normalized.replace(bug,"if (aiTask?.getMetadata()._tag === 'edit-python') {\n      aiTask.setAborting()");changed=true;
 }
 if(args.path.endsWith('/customBlocks/sql/index.tsx')){source=`import {addInlineVisualization} from '${integration}/outputs';\n`+source.replace('const onAddVisualization = useCallback(() => {','const onAddVisualization = useCallback(() => { void addInlineVisualization(props); return;');changed=true;}
 if(args.path.endsWith('/customBlocks/sql/SQLResult.tsx')){source=adaptSQLResultLayout(source.replaceAll('\r\n','\n'));changed=true;}
 if(args.path.endsWith('/Dashboard/DashboardView.tsx')){
   const callback=/const onLayoutChange = useCallback\([\s\S]*?\r?\n  \)\r?\n/;
   if(!callback.test(source)||!source.includes('onLayoutChange={onLayoutChange}'))throw new Error('Dashboard layout boundary no longer matches the pinned Briefer source');
   source=source.replace(callback,`const onLayoutCommit = useCallback((nextLayout: GridLayout.Layout[]) => {
     if (props.isEditing) mergeGridLayoutIntoYDashboard(dashboard.value, nextLayout)
   }, [dashboard, props.isEditing])\n`);
   source=source.replace('onLayoutChange={onLayoutChange}',`onDragStop={onLayoutCommit}
      onResizeStop={onLayoutCommit}
      compactType={null}
      preventCollision={true}
      draggableHandle=".notebook-dashboard-drag-handle"
      draggableCancel="button,input,select,textarea,a,[contenteditable=true]"`);
   changed=true;
 }
 if(args.path.endsWith('/Dashboard/GridElement.tsx')){
   source=source.replace("props.isEditingDashboard && 'cursor-grab'","props.isEditingDashboard && 'notebook-dashboard-editing'");
   const blocked=/props\.isEditingDashboard &&\s*blockType !== BlockType\.DashboardHeader &&\s*'pointer-events-none'/;
   if(!blocked.test(source)||!source.includes('{hasTitle && ('))throw new Error('Dashboard card boundary no longer matches the pinned Briefer source');
   source=source.replace(blocked,'false');
   source=source.replace('{hasTitle && (',`{props.isEditingDashboard && !hasTitle && <div className="notebook-dashboard-drag-handle notebook-dashboard-drag-overlay" aria-label="拖动仪表板卡片" title="按住这里拖动卡片">⠿</div>}
          {hasTitle && (`);
   const titleClass='className="text-gray-700 font-medium text-left text-sm truncate min-h-6 px-3.5 py-2.5"';
   if(!source.includes(titleClass))throw new Error('Dashboard title boundary no longer matches the pinned Briefer source');
   source=source.replace(titleClass,`className={clsx('notebook-dashboard-title text-gray-700 font-medium text-left text-sm truncate', props.isEditingDashboard && 'notebook-dashboard-drag-handle')} title={props.isEditingDashboard ? '按住标题拖动卡片' : titleContent}`);
   source=source.replace('key={`${item.i}-${item.w}-${item.h}`}','key={item.i}');
   source=source.replace('className="h-full overflow-hidden"','className="flex-1 min-h-0 overflow-hidden"');
   source=source.replace('className="flex items-center jutify-center cursor-pointer text-gray-500 hover:text-primary-600 h-4 w-4 text-xs bg-white"','aria-label="编辑仪表板卡片" title="打开完整编辑器" className="flex items-center jutify-center cursor-pointer text-gray-500 hover:text-primary-600 h-4 w-4 text-xs bg-white"');
   changed=true;
 }
 if(args.path.endsWith('/v2Editor/PlusButton.tsx')||args.path.endsWith('/v2Editor/NewTabButton.tsx')){source=source.replace(/ff\.visualizationsV2\s*\? BlockType\.VisualizationV2 : BlockType\.Visualization/g,'BlockType.VisualizationV2').replace(/BlockType\.PivotTable/g,'BlockType.VisualizationV2').replace(/label="Visualization"/g,'label="GW 可视化"');changed=true;}
 const translated=localizeNotebookChrome(args.path,source);if(translated!==source){source=translated;changed=true;}
 if(/\bdocument\.(querySelector|querySelectorAll|getElementById|addEventListener|removeEventListener|activeElement|body)/.test(source)){source=`import {nativeDocument as document} from '${integration}/dom';\n`+source;changed=true;}
 if(changed)return {contents:source,loader:args.path.endsWith('tsx')?'tsx':args.path.endsWith('jsx')?'jsx':'ts'};});
 build.onResolve({filter:/.*/},args=>{
 if(args.path==='../../integrations/briefer-extensions/python-output-contract.js')return {path:path.join(extensions,'python-output-contract.js')};
 if(args.path.startsWith('/api/')||args.path.startsWith('/features/'))return {path:args.path,external:true};
 if(args.path==='briefer-original:datasources')return {path:base+'/hooks/useDatasources.tsx'};
 if(args.path.startsWith('briefer-original:')){const key=args.path.slice('briefer-original:'.length);if(!originals[key])throw new Error('Unknown original block '+key);return {path:base+'/components/v2Editor/customBlocks/'+originals[key]+(['sql-table','number-view'].includes(key)?'.tsx':'/index.tsx')};}
 if(args.path==='next/router')return {path:'/tmp/briefer-native-shims/router.ts'};
 if(args.path==='next/link')return {path:'/tmp/briefer-native-shims/link.ts'};
 if(args.path==='next/dynamic')return {path:'/tmp/briefer-native-shims/dynamic.tsx'};
 if(args.path==='react-dom')return {path:'/tmp/briefer-native-shims/dom.ts'};
 if(args.path==='react-dnd')return {path:reactDndEntry};
 if(args.path==='react-hotkeys-hook')return {path:'/tmp/briefer-native-shims/hotkeys.ts'};
 let resolved=args.path.startsWith('@/')?path.join(base,args.path.slice(2)):args.path.startsWith('.')?path.resolve(args.resolveDir,args.path):args.path;
 resolved=resolved.replace(/\.(tsx?|jsx?)$/,'');
 if(resolved===base+'/hooks/useWebsocket')return {path:integration+'/socket.tsx'};
 if(resolved===base+'/hooks/useRunAll')return {path:integration+'/run-all.ts'};
 if(resolved===base+'/hooks/useDatasources')return {path:integration+'/data-sources.tsx'};
 if(resolved===base+'/components/v2Editor/CodeEditor/theme')return {path:integration+'/code-theme.ts'};
 const key=resolved.startsWith(base+'/')?resolved.slice(base.length+1):'';
 const blockKey=key.replace(/^components\/v2Editor\/customBlocks\//,'').replace(/\/index$/,'');
 if(key.startsWith('components/v2Editor/customBlocks/')&&blockKey in blockAliases)return {path:blockAliases[blockKey]};
 if(key in aliases)return {path:'/tmp/briefer-native-shims/'+key.replaceAll('/','_')+'.tsx'};
 if(args.path.startsWith('@/'))return build.resolve(resolved,{resolveDir:args.resolveDir,kind:args.kind});
 })}};
const result=await esbuild.build({entryPoints:[integration+'/index.tsx'],outfile:path.join(outputDir,'native/notebook.js'),bundle:true,format:'esm',platform:'browser',target:'es2022',jsx:'automatic',nodePaths:[path.join(workspace,'node_modules'),path.join(buildTools,'node_modules')],plugins:[plugin],define:{'process.env.NODE_ENV':'"production"','process.env.NEXT_PUBLIC_API_URL':'""'},loader:{'.svg':'dataurl','.png':'dataurl','.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},metafile:true,minify:true,logLevel:'info'});
if(!prosemirrorSelectionAdapted)throw new Error('Native Notebook build did not apply the y-prosemirror ShadowRoot selection boundary');
const dragDropContexts=Object.keys(result.metafile.inputs).filter(file=>file.replaceAll('\\','/').endsWith('/react-dnd/dist/core/DndContext.js'));
if(dragDropContexts.length!==1)throw new Error(`Native Notebook must bundle exactly one drag-drop context; found ${dragDropContexts.length}`);
await writeFile(path.join(outputDir,'native/build-manifest.json'),JSON.stringify({baseline:'2ee5e84b2b40a065cbe37f780e27c228dcbf9174',inputs:Object.keys(result.metafile.inputs),boundaries:Object.keys(aliases)},null,2));
await esbuild.build({entryPoints:[path.join(workspace,'apps/web/tailwind.config.ts')],outfile:'/tmp/tailwind.cjs',bundle:true,platform:'node',format:'cjs',nodePaths:[path.join(workspace,'node_modules')]});
const config=createRequire(import.meta.url)('/tmp/tailwind.cjs').default;config.content=[base+'/**/*.{ts,tsx}',integration+'/*.tsx'];
let css=await readFile(base+'/styles/globals.css','utf8');
css=css.replace(/@import[^;]+;/,await readFile(path.join(workspace,'node_modules/react-day-picker/src/style.css'),'utf8'));
const output=await require('postcss')([require('tailwindcss')(config),require('autoprefixer')]).process(css,{from:base+'/styles/globals.css'});
const scoped=output.css.replace(/\bhtml\s*\{/g,':host {').replace(/\bbody\s*\{/g,':host {').replace(/#__next\s*\{/g,'.native-root {').replace(/:root/g,':host').replaceAll('height: 100vh','height: 100%');
await writeFile(path.join(outputDir,'native/styles.css'),scoped+'\n'+await readFile(integration+'/styles.css','utf8'));
await writeFile(path.join(outputDir,'notebook.js'),`export {mountNotebook} from '/api/briefer/v1/assets/native/notebook.js';\n`);
