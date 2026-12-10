import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';
import engine from '../graphic-analysis/dist/engine.cjs';
import { AnalysisService } from '../graphic-analysis/service/analysis-service.mjs';
import { SemrushService } from '../graphic-analysis/service/semrush-service.mjs';
import { createHttpAdapter } from '../graphic-analysis/service/http.mjs';
import { createAnalysisTools } from '../graphic-analysis/dsh-adapter/tools.mjs';
import { FileStorage, validateUpload } from '../data-platform/files.mjs';
import { readProjectFile } from '../data-platform/service/file-content.mjs';
import { BrieferService } from '../briefer-integration/service/index.mjs';
import { SemanticRequests } from '../briefer-integration/service/semantic-requests.mjs';
import { createAnalysisStageIdentity } from '../briefer-integration/dsh-adapter/analysis-stage-identity.mjs';
import { createBrieferHttp } from '../briefer-integration/service/http.mjs';
import { createBrieferTools } from '../briefer-integration/dsh-adapter/tools.mjs';
import { readNotebookSkills, registerNotebookSkills } from '../briefer-integration/dsh-adapter/skills.mjs';
import { installNotebookSkillGuard } from '../briefer-integration/dsh-adapter/skill-guard.mjs';
import { roleTools } from '../dsh-web/profiles/web/local-plugins/analysis-agents/index.js';

const root=resolve(import.meta.dirname,'..');
const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {SkillRegistry,renderSkillContent}=await load('@deepseek-ai/dsh-skill');
const {SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt');
const {ToolRuntime,defineTool}=await load('@deepseek-ai/dsh-tools');
const {apply:installSkillTool}=await load('@deepseek-ai/dsh-tool-skill');
const python=process.env.SEMRUSH_QA_PYTHON;
const fixtureFile=name=>readFile(join(root,'tests/fixtures/semrush',name));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const auth={authorization:'test-session'};
const reportNames=['01_执行摘要与口径说明','02_选品词簇机会榜','03_蓝海关键词明细','04_SEO与Ads执行清单','05_异常与排除词清单','06_跨期快照变化'];

async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'semrush-qa-'));
  const mirror=join(directory,'notebook'),storage=new FileStorage(join(directory,'catalog'));
  await mkdir(mirror);
  const analysis=new AnalysisService({directory:join(directory,'analysis'),engine});
  const project=await analysis.initialize(join(directory,'source')),other=await analysis.ensureProject(join(directory,'other'));
  const catalog=new Map(),businessWrites=[];
  const shared={
    async uploadFile(workspaceId,filename,bytes,mimeType){
      const meta=validateUpload(filename,bytes),id=`file_${randomUUID().replaceAll('-','')}`;
      const file={...meta,id,workspaceId,sizeBytes:bytes.length,mimeType,version:1,status:'ready',storageKey:await storage.put(id,1,bytes)};
      catalog.set(id,file);return {...file,fileId:id};
    },
    listFiles:async id=>[...catalog.values()].filter(file=>file.workspaceId===id),
    readFile:(id,fileId)=>readProjectFile({file:async()=>{
      const file=catalog.get(fileId);
      if(file?.workspaceId===id)return file;
      throw Object.assign(new Error('missing project file'),{status:404});
    }},storage,id,fileId),
  };
  for(const name of ['ingestDataset','registerResult','createImportDatabase','importProjectFileToDatabase'])shared[name]=()=>{
    businessWrites.push(name);assert.fail(`unexpected business write: ${name}`);
  };
  const workspaceId=randomUUID(),documentId=randomUUID(),producerBlockId=randomUUID(),chartBlockId=randomUUID(),outputId=randomUUID();
  const ownerId=randomUUID(),childId=randomUUID();
  const header={id:ownerId,cwd:project.workspace,agentPreset:'data-analyst'};
  const sessionOwner=async(_project,id)=>id===childId?ownerId:id;
  const analysisStageIdentity=createAnalysisStageIdentity({sessions:new Map([[ownerId,{header}]]),sessionProjections:{stateOf:()=>header.agentPreset}},sessionOwner);
  let saved,executed,gw,revision='a'.repeat(64);
  // Only the upstream Briefer file/execute transport and data catalog are doubles.
  // Real Briefer DSH-facing services still validate, sync, bind and compile the chart.
  const adapter={async call(method,args){
    assert.equal(args.projectId,project.id);
    if(method==='native.context')return {workspaceId};
    assert.equal(args.documentId,documentId);
    if(method==='read')return {documentId,revision,blocks:saved?[{...saved,id:producerBlockId}]:[]};
    if(method==='write'){saved=args;revision='b'.repeat(64);return {documentId,blockId:producerBlockId,revision};}
    if(method==='run'){
      if(args.blockId===chartBlockId){assert.ok(gw&&executed);return {runId:randomUUID()};}
      assert.equal(args.blockId,producerBlockId);
      assert.equal(saved.outputName,'semrush_clusters');
      const matched=saved.source.match(/load_semrush_clusters\("([^"/]+)", "([a-f0-9]{64})"\)/);
      assert.ok(matched,'the actual fixed mirror path and hash are in the Python code');
      const bytes=await readFile(join(mirror,matched[1]));
      assert.equal(digest(bytes),matched[2]);
      const rows=python?JSON.parse(execFileSync(python,['-c',`${saved.source}\nprint(semrush_clusters.to_json(orient='records', double_precision=15, force_ascii=False))`],{cwd:mirror,encoding:'utf8'})):JSON.parse(bytes).clusters;
      const columns=Object.keys(rows[0]).map(key=>({key,type:rows.some(row=>typeof row[key]==='number')?'number':'text'}));
      const summary={name:saved.outputName,producerBlockId,outputId,rowCount:rows.length,columns,completeness:'complete',stale:false,outputOwnershipHint:'explicit-python'};
      executed={summary,rows};return {runId:randomUUID()};
    }
    if(method==='outputs.list')return {outputs:[executed.summary]};
    if(method==='outputs.read'){assert.equal(args.outputId,outputId);return executed;}
    if(method==='gw.write'){gw=args.gw;revision='d'.repeat(64);return {documentId,blockId:chartBlockId,revision};}
    if(method==='gw.binding'){assert.equal(args.blockId,chartBlockId);return {gw,output:executed.summary,revision,stale:false};}
    assert.fail(`unexpected native notebook request: ${method}`);
  },async resource(projectId,path,{method,headers,body}){
    assert.equal(projectId,project.id);
    const url=new URL(path,'http://notebook.local');
    if(method==='POST'){await writeFile(join(mirror,headers['x-file-name']),body,{flag:'wx'});return new Response(null,{status:204});}
    if(url.pathname.endsWith('/file'))return new Response(await readFile(join(mirror,url.searchParams.get('path'))));
    return Response.json((await readdir(mirror)).map(name=>({name})));
  }};
  const semanticRequests=new SemanticRequests(join(directory,'semantic.json'));
  const briefer=new BrieferService({adapter,analysis,shared,sessionOwner,analysisStageIdentity,semanticRequests,draftPath:join(directory,'drafts.json')});
  const semrush=new SemrushService({shared,analysis});
  const reject=req=>req.headers.authorization===auth.authorization?null:401;
  const notebookHttp=createBrieferHttp({service:briefer,reject});
  const http=createHttpAdapter({service:analysis,semrush,reject});
  const server=createServer((req,res)=>req.url.startsWith('/api/briefer/')?notebookHttp.handle(req,res):http.api(req,res));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{semrush.dispose();notebookHttp.dispose();http.dispose();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(directory,{recursive:true,force:true});});
  const origin=`http://127.0.0.1:${server.address().port}`;
  const request=(url,options={})=>fetch(new URL(url,origin),{...options,headers:{...auth,...options.headers}});
  async function upload(name,bytes){
    const url=`/api/briefer/v1/native/${project.id}/v1/workspaces/${workspaceId}/files`;
    const res=await request(url,{method:'POST',headers:{'x-file-name':encodeURIComponent(name),'x-file-name-encoding':'uri','content-type':'application/octet-stream'},body:bytes});
    assert.equal(res.status,204,await res.text());
    return [...catalog.values()].findLast(file=>file.filename===name).id;
  }
  return {directory,mirror,project,other,analysis,shared,storage,catalog,businessWrites,origin,request,upload,briefer,semrush,documentId,
    output:()=>executed,chart:()=>gw,header,childId};
}

async function runtime(t,f){
  const ctx=new Context();
  new SystemPrompt(ctx,{includeHarnessIdentity:false,includeRuntimeContext:false});
  const tools=new ToolRuntime(ctx);
  new SkillRegistry(ctx);await registerNotebookSkills(ctx,{root});installSkillTool(ctx);
  t.after(installNotebookSkillGuard(ctx,{definitions:await readNotebookSkills(root),renderSkillContent}));
  const project=async()=>f.project;
  for(const tool of [...createAnalysisTools({project,semrush:f.semrush,reportOrigin:()=>f.origin},root,{defineTool,HarnessError:Error}),
    ...createBrieferTools({service:f.briefer,project,defaultWorkspace:root,defineTool})])tools.register(tool);
  const agent=(header={})=>({ctx,session:{header:{cwd:root,agentPreset:'data-analyst',...header},seq:0,surface:{nodes:[]}}});
  const execute=(agent,name,args={})=>tools.execute({agent,name,arguments:args,callId:randomUUID(),signal:new AbortController().signal});
  const call=async(...args)=>{const result=await execute(...args);assert.equal(result.isError,false,result.error?.message);return result.value;};
  return {agent,execute,call};
}

async function checkWorkbook(t,f,result,expected){
  const response=await f.request(result.file.downloadUrl);
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.match(response.headers.get('content-disposition'),/^attachment; filename="semrush-keywords-[a-f0-9]{16}\.xlsx"$/);
  const bytes=Buffer.from(await response.arrayBuffer());assert.equal(digest(bytes),result.file.sha256);
  const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(bytes);
  const names=reportNames.slice(0,expected);assert.deepEqual(workbook.worksheets.map(sheet=>sheet.name),names);
  assert.ok(workbook.worksheets.every(sheet=>sheet.views[0]?.state==='frozen'&&sheet.autoFilter));
  const summary=Object.fromEntries(workbook.worksheets[0].getSheetValues().slice(2).map(([,k,v])=>[k,v]));
  assert.equal(summary['当前 / fileId'],result.profile.source.fileId);assert.equal(summary['当前 / sha256'],result.profile.source.sha256);
  assert.equal(summary['当前 / 币种'],'USD');assert.deepEqual(JSON.parse(summary.生效权重),result.effectiveWeights);
  assert.equal(summary.降级项,result.degradedFactors.join('；')||'无');
  assert.equal(summary['当前 / totalRows'],result.profile.rowAudit.totalRows);
  assert.equal(summary['当前 / validRows']+summary['当前 / duplicateRows']+summary['当前 / droppedRows'],summary['当前 / totalRows']);
  const keywords=workbook.worksheets[2].getSheetValues().slice(2);
  const wholesale=keywords.find(row=>row[1]==='wholesale water bottle'),missing=keywords.find(row=>row[1]==='stainless steel mug wholesale');
  assert.equal(wholesale[9],expected===5?1200:2400);assert.equal(wholesale[11],expected===5?1.85:2.59);
  if(expected===5){assert.equal(missing[10],undefined);assert.equal(missing[11],undefined);assert.equal(summary.降级项,'gap');}
  if(expected===6){
    const changes=workbook.worksheets[5].getSheetValues().slice(2);
    assert.ok(changes.some(row=>row[1]==='KD 加剧'&&row[12]===15));
    assert.ok(changes.some(row=>row[1]==='新增词'&&row[2]==='insulated lunch box factory'));
  }
  if(python){
    const path=join(f.directory,`${expected}-sheets.xlsx`);await writeFile(path,bytes);
    const verified=execFileSync(python,['-c',`import json,sys,openpyxl
w=openpyxl.load_workbook(sys.argv[1], read_only=True, data_only=True)
rows=list(w.worksheets[2].values)[1:]
a=next(r for r in rows if r[0]=='wholesale water bottle')
b=next((r for r in rows if r[0]=='stainless steel mug wholesale'), None)
print(json.dumps([w.sheetnames,a[8],a[10],b[9:11] if b else None]))`,path],{encoding:'utf8'});
    assert.deepEqual(JSON.parse(verified),[names,wholesale[9],wholesale[11],missing?[null,null]:null]);
    t.diagnostic(`openpyxl read ${expected} XLSX sheets; sha256=${result.file.sha256}`);
  }
}

test('AC-4/5: project upload → native DSH tools → Notebook output / GW → protected Excel downloads',async t=>{
  const f=await fixture(t),{agent,call,execute}=await runtime(t,f);
  const main=agent(f.header),child=agent({...f.header,id:f.childId,origin:'subagent',parentSession:f.header.id,delegationDepth:1});
  const fileId=await f.upload('keyword-magic-en.csv',await fixtureFile('keyword-magic-en.csv'));
  const gapFileId=await f.upload('keyword-gap.csv',await fixtureFile('keyword-gap.csv'));
  const currentFileId=await f.upload('snapshot-month2.csv',await fixtureFile('snapshot-month2.csv'));
  assert.match((await execute(main,'analysis_semrush_profile',{fileId})).error.message,/NOTEBOOK_SKILL_REQUIRED.*semrush-trade-research/);
  for(const actor of [main,child])await call(actor,'skill',{name:'semrush-trade-research'});
  for(const suffix of ['profile','analyze','export']){
    const name=`analysis_semrush_${suffix}`;assert.ok(roleTools.analyst.includes(name)&&!roleTools.workflow.includes(name));
    assert.match((await execute(child,name,{fileId})).error.message,/SEMRUSH_ROLE_FORBIDDEN/);
  }
  await call(child,'skill',{name:'notebook-file-import'});
  const denied=await execute(child,'briefer_create_import_database',{connectionId:'con_'+'1'.repeat(32),expectedConnectionRevision:1,databaseName:'unrequested_qa',operationId:'denied-create'});
  assert.match(denied.error.message,/只有数据分析主 Agent/);
  assert.ok(!roleTools.workflow.includes('briefer_create_import_database')&&!roleTools.workflow.includes('briefer_import_project_file_to_database'));
  assert.equal(f.catalog.size,3);
  const profile=await call(main,'analysis_semrush_profile',{fileId});
  assert.equal(profile.detectedReportType,'keyword_magic');assert.equal(profile.detectedCurrency,'USD');
  assert.equal(profile.mappedColumns.kd,'KD %');assert.equal(profile.rowAudit.totalRows,13);
  assert.equal(profile.source.sha256,digest(await fixtureFile('keyword-magic-en.csv')));
  assert.equal((await call(main,'analysis_semrush_profile',{fileId:gapFileId})).domainColumns.length,3);
  assert.equal(f.catalog.size,3,'profile never saves an output');
  const summary=await call(main,'analysis_semrush_analyze',{fileId,gapFileId,ownDomain:'own.example'});
  assert.ok(summary.topClusters.some(row=>row.cluster_label==='water bottle'&&row.quadrant&&row.recommended_channel));
  assert.ok(summary.effectiveWeights.gap>0);
  for(const name of ['notebook-workflow','notebook-presentation','notebook-execution'])await call(child,'skill',{name});
  await call(main,'skill',{name:'notebook-workflow'});
  const listed=await call(main,'briefer_list_project_files');
  const mirror=listed.files.find(row=>row.fileId===summary.file.fileId);
  assert.deepEqual([mirror.ready,mirror.version,mirror.sha256],[true,summary.file.version,summary.file.sha256]);
  const md=await readFile(join(root,'briefer-integration/dsh-adapter/skills/semrush-trade-research/SKILL.md'),'utf8');
  const load=md.match(/```python\n([\s\S]*?)```/)[1];
  const source=`${load}\nsemrush_clusters = load_semrush_clusters(${JSON.stringify(mirror.notebookPath)}, ${JSON.stringify(mirror.sha256)})`;
  const doc={documentId:f.documentId,operationId:randomUUID(),expectedRevision:'a'.repeat(64)};
  const pyArgs={...doc,language:'python',source,outputName:summary.notebook.outputName,autoRun:false,presentation:{role:'preparation',purpose:'读取固定的词簇产物'}};
  assert.match((await execute(child,'briefer_write_block',pyArgs)).error.message,/语义交接|来源交接/,'the main Agent must establish file mode first');
  const bound=await call(main,'briefer_prepare_file_analysis',{documentId:f.documentId,fileId:mirror.fileId,fileVersion:mirror.version,sha256:mirror.sha256,operationId:randomUUID()});
  assert.deepEqual([bound.mode,bound.notebookPath,bound.sha256],['project-file',mirror.notebookPath,mirror.sha256]);
  const pyBlock=await call(child,'briefer_write_block',pyArgs);
  await call(child,'briefer_run_block',{...doc,operationId:randomUUID(),expectedRevision:pyBlock.revision,blockId:pyBlock.blockId,scope:'block'});
  const gwBlock=await call(child,'briefer_write_gw_block',{...doc,operationId:randomUUID(),expectedRevision:pyBlock.revision,afterBlockId:pyBlock.blockId,
    input:{binding:'upstream',producerBlockId:pyBlock.blockId,outputName:summary.notebook.outputName},chart:summary.notebook.chart,autoRun:true,presentation:{role:'result',purpose:'展示词簇机会矩阵',question:'哪些词簇值得优先验证？'}});
  const chart=engine.readHistory(f.chart().spec.histories[0]);assert.deepEqual(chart.config.geoms,['point']);
  assert.ok(gwBlock.runId);
  const {rows,summary:output}=f.output(),points=await engine.chartData(rows,chart,{limit:200,offset:0});
  const read=await f.request('/api/briefer/v1/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'gw.query',args:{
    documentId:f.documentId,projectId:f.project.id,blockId:gwBlock.blockId,outputId:output.outputId,query:{...points.query,limit:200},
  }})});
  assert.equal(read.status,200);assert.deepEqual((await read.json()).value.rows,points.rows);
  const visible=rows.filter(row=>row.quadrant!==null);
  assert.ok(visible.length>=4);assert.equal(points.rows.length,visible.length);
  const {kd,score}=summary.boundaries;
  for(const point of points.rows){
    const row=visible.find(row=>row.cluster_label===point.cluster_label);
    assert.ok(Math.abs(point.volume_weighted_kd-row.volume_weighted_kd)<1e-9);
    assert.equal(point.cluster_opportunity_score,row.cluster_opportunity_score);
    const position=point.volume_weighted_kd<=kd?(point.cluster_opportunity_score>=score?'核心蓝海首攻':'高潜长尾孵化'):(point.cluster_opportunity_score>=score?'头部红海攻坚':'低价值观察');
    assert.equal(point.quadrant,position);
  }
  t.diagnostic(`${python?'Python pandas':'saved JSON'} → Notebook: ${rows.length} rows; GW: ${points.rows.length} points; KD=${kd}, score=${score}`);

  const single=await call(main,'analysis_semrush_export',{fileId});await checkWorkbook(t,f,single,5);
  const two=await call(main,'analysis_semrush_export',{fileId:currentFileId,baselineFileId:fileId,gapFileId,ownDomain:'own.example'});await checkWorkbook(t,f,two,6);
  assert.equal((await fetch(single.file.downloadUrl)).status,401);
  const valid=new URL(single.file.downloadUrl);
  for(const url of [valid.href.replace(f.project.id,f.other.id),valid.href.replace(single.file.fileId,'invalid'),valid.href.replace(single.file.sha256,'0'.repeat(64))]){
    const res=await f.request(url);assert.equal(res.status,404);assert.ok(!(await res.text()).includes(f.directory));
  }
  const rpc=await f.request('/api/analysis/v1/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'semrush.export',args:{fileId,projectId:f.project.id}})});
  assert.equal(rpc.status,404,'only download is exposed over HTTP');
  await writeFile(join(f.storage.root,f.catalog.get(single.file.fileId).storageKey),Buffer.alloc(single.file.sizeBytes,1));
  assert.equal((await f.request(valid)).status,404,'tampered bytes may not be downloaded');
  assert.deepEqual(f.businessWrites,[]);
  assert.deepEqual((await f.analysis.read(f.project.id)).datasets,{});
});

test('AC-4: 20,000-row Worker finishes while the real analysis HTTP adapter remains responsive',async t=>{
  const f=await fixture(t),projectId=f.project.id;
  const rows=Array.from({length:20000},(_,i)=>`wholesale product${i%200} model${i},C,${i+1},${i%100},1.50`);
  const {fileId}=await f.shared.uploadFile(projectId,'qa-20k.csv',Buffer.from(['Keyword,Intent,Volume,KD,CPC (USD)',...rows].join('\n')),'text/csv');
  const start=performance.now();let finished=false;
  const work=f.semrush.call('semrush.analyze',{projectId,fileId}).finally(()=>{finished=true;});
  while(!f.semrush.workers.size&&!finished)await new Promise(resolve=>setImmediate(resolve));
  const ping=performance.now();
  const response=await f.request('/api/analysis/v1/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'capabilities',args:{}})});
  const pingMs=performance.now()-ping,respondedDuringWork=!finished,result=await work,ms=performance.now()-start;
  assert.equal(response.status,200);assert.equal((await response.json()).ok,true);
  assert.ok(respondedDuringWork,'the authenticated read-only RPC returned before analysis was done');
  assert.equal(result.profile.rowAudit.validRows,20000);assert.ok(ms<10000,`${ms.toFixed(1)} ms is not <10 seconds`);
  t.diagnostic(`20,000 rows: ${ms.toFixed(1)} ms; simultaneous capabilities HTTP 200: ${pingMs.toFixed(1)} ms`);
});
