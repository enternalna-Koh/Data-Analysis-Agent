import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {ProjectFiles,notebookFileName} from '../briefer-integration/service/project-files.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {createBrieferHttp} from '../briefer-integration/service/http.mjs';
import {createServer} from 'node:http';
import {once} from 'node:events';
const projectId='p_1234567890abcdef12345678',other='p_abcdef1234567890abcdef12',workspaceId='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const bytes=Buffer.from('地区,金额\n华东,17\n');
function fixture(){
  const file={id:'file-one',workspaceId:projectId,name:'销售 原件.csv',sha256:digest(bytes),sizeBytes:bytes.length,mimeType:'text/csv',version:1,status:'ready',createdAt:'2026-10-12T01:02:03Z'};
  const catalog=[file],stored=new Map(),calls=[];let uploads=0;
  const shared={listFiles:async id=>{calls.push(['catalog',id]);return catalog.filter(f=>f.workspaceId===id);},readFile:async(id,fileId)=>({file:{...catalog.find(f=>f.id===fileId),workspaceId:id},bytes}),uploadFile:async(id,name,data,mimeType)=>{calls.push(['archive',id,name]);catalog.push({...file,id:'file-upload',workspaceId:id,name,sha256:digest(data),sizeBytes:data.length,mimeType});}};
  const adapter={projectId:id=>id,call:async(method,args)=>{calls.push([method,args]);return{workspaceId,documentId:workspaceId,revision:'b'.repeat(64)};},resource:async(id,path,options={})=>{
    const url=new URL(path,'http://native'),method=options.method??'GET';calls.push(['resource',method,path]);
    if(method==='POST'){uploads++;const name=options.headers['x-file-name'];if(stored.has(name))return new Response(null,{status:409});stored.set(name,Buffer.from(options.body));return new Response(null,{status:204});}
    if(url.pathname.endsWith('/file')){const data=stored.get(url.searchParams.get('path'));return new Response(data??null,{status:data?200:404});}
    return Response.json([...stored].map(([name,data])=>({name,path:name,size:data.length,createdAt:1})));
  }};
  const bridge=new ProjectFiles({adapter,shared});return{bridge,adapter,shared,file,catalog,stored,calls,uploads:()=>uploads};
}

test('project mirrors keep original names, exact bytes, stable paths and survive fresh host state',async()=>{
  const f=fixture();f.stored.set('legacy-global.csv',Buffer.from('private'));
  const [first,second]=await Promise.all([f.bridge.synchronize(projectId),f.bridge.synchronize(projectId)]);
  assert.equal(f.uploads(),1);assert.deepEqual(first,second);assert.equal(first[0].name,'销售 原件.csv');assert.equal(first[0].ready,true);
  assert.match(first[0].notebookPath,/^[\x20-\x7e]+\.csv$/);assert.deepEqual(f.stored.get(first[0].notebookPath),bytes);
  assert.notEqual(notebookFileName(other,f.file),first[0].notebookPath);
  assert.notEqual(notebookFileName(projectId,{...f.file,id:'new'}),first[0].notebookPath);
  const restarted=new ProjectFiles(f);assert.deepEqual(await restarted.synchronize(projectId),first);assert.equal(f.uploads(),1);
  assert.equal(f.stored.get('legacy-global.csv').toString(),'private');
  assert.ok(f.calls.filter(c=>c[0]==='catalog').every(c=>c[1]===projectId));
});

test('same-length kernel edits fail subsequent ready checks and never overwrite the original',async()=>{
  const f=fixture(),[file]=await f.bridge.synchronize(projectId);
  f.stored.set(file.notebookPath,Buffer.alloc(bytes.length,65));
  await assert.rejects(f.bridge.synchronize(projectId),{code:'PROJECT_FILE_CHANGED'});
  assert.equal(f.uploads(),1);assert.deepEqual(f.stored.get(file.notebookPath),Buffer.alloc(bytes.length,65));
});

test('an upload collision requires verified identical bytes; failed original reads are retryable',async()=>{
  const f=fixture(),resource=f.adapter.resource;
  f.adapter.resource=async(id,path,options)=>{if(options?.method==='POST')f.stored.set(options.headers['x-file-name'],Buffer.from('wrong'));return resource(id,path,options);};
  await assert.rejects(f.bridge.synchronize(projectId),{code:'PROJECT_FILE_CHANGED'});assert.equal(f.uploads(),1);
  const g=fixture(),read=g.shared.readFile;g.shared.readFile=async()=>({file:g.file,bytes:Buffer.from('wrong')});
  await assert.rejects(g.bridge.synchronize(projectId),{code:'PROJECT_FILE_CHANGED'});assert.equal(g.uploads(),0);
  g.shared.readFile=read;assert.equal((await g.bridge.synchronize(projectId)).length,1);
});

test('native list/download are project scoped; mirrored originals are immutable',async()=>{
  const f=fixture();f.stored.set('unrelated.txt',Buffer.from('hidden'));
  const path=`/v1/workspaces/${workspaceId}/files`,response=await f.bridge.nativeResource(projectId,path),files=await response.json();
  assert.equal(files.length,1);assert.equal(files[0].name,f.file.name);assert.equal(files[0].projectFileId,f.file.id);assert.equal(typeof files[0].createdAt,'number');
  const download=await f.bridge.nativeResource(projectId,`${path}/file?path=${files[0].relCwdPath}`);assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
  assert.match(download.headers.get('content-disposition'),/filename\*=UTF-8/);
  await assert.rejects(f.bridge.nativeResource(projectId,`${path}/file?path=unrelated.txt`),{code:'PROJECT_FILE_NOT_FOUND'});
  await assert.rejects(f.bridge.nativeResource(projectId,path.replace(workspaceId,'wrong')),{code:'PROJECT_SCOPE'});
  await assert.rejects(f.bridge.nativeResource(projectId,`${path}?path=${files[0].relCwdPath}`,{method:'DELETE'}),{code:'PROJECT_FILE_READ_ONLY'});
  assert.equal(await f.bridge.nativeResource(projectId,`/v1/workspaces/${workspaceId}/documents`),null);
});

test('native Chinese filename upload archives first, then mirrors; catalog scope violations fail closed',async()=>{
  const f=fixture(),name='华东销售.csv',response=await f.bridge.nativeResource(projectId,`/v1/workspaces/${workspaceId}/files?replace=true`,{method:'POST',headers:{'x-file-name':encodeURIComponent(name),'x-file-name-encoding':'uri','content-type':'text/csv'},body:bytes});
  assert.equal(response.status,204);assert.equal(f.catalog.at(-1).name,name);assert.equal(f.stored.size,2);
  assert.ok(f.calls.findIndex(c=>c[0]==='archive')<f.calls.findIndex(c=>c[0]==='resource'&&c[1]==='POST'));
  f.shared.listFiles=async()=>[{...f.file,workspaceId:other}];await assert.rejects(f.bridge.synchronize(projectId),{code:'PROJECT_SCOPE'});
});

test('service synchronizes before code writes, opens and runs, and exposes the project file tool',async()=>{
  const f=fixture();const service=new BrieferService({...f,analysis:{call:async()=>[{id:projectId,name:'test'}]},draftPath:'unused/project-files-drafts.json'});
  for(const method of ['create','write','run','native.read','native.sync','open']){
    f.calls.length=0;
    const args={projectId,documentId:workspaceId,title:'test',language:'python',source:'print(17)',expectedRevision:'a'.repeat(64),operationId:'test',...(method==='write'?{autoRun:false}:{}),update:'AA=='};
    await service.call(method,args);
    const synced=f.calls.findIndex(c=>c[0]==='resource'&&c[2].includes('/files/file?'));
    assert.ok(synced>=0,method);assert.ok(synced<f.calls.findIndex(c=>c[0]===method)||method==='open',method);
  }
  const listing=await service.call('project_files',{projectId});assert.equal(listing.files[0].notebookPath,notebookFileName(projectId,f.file));
});

test('beforeTool completes archival before project resolution and service work; failures stop execution',async()=>{
  const order=[];let release;const barrier=new Promise(r=>{release=r;});
  const tools=createBrieferTools({defineTool:x=>x,beforeTool:async exec=>{assert.equal(exec.test,true);order.push('archive');await barrier;order.push('ready');},project:async()=>{order.push('project');return{id:projectId};},service:{call:async()=>{order.push('service');return{};}}});
  const pending=tools.find(t=>t.name==='briefer_list_project_files').execute({},{test:true});await new Promise(r=>setImmediate(r));assert.deepEqual(order,['archive']);release();await pending;assert.deepEqual(order,['archive','ready','project','service']);
  const broken=createBrieferTools({defineTool:x=>x,beforeTool:async()=>{throw Error('archive failed');},project:()=>assert.fail('must not run')});
  await assert.rejects(broken.find(t=>t.name==='briefer_list_project_files').execute({},{}),/archive failed/);
});

test('HTTP native proxy preserves encoded Chinese upload headers and applies scoped file routing',async t=>{
  const f=fixture(),http=createBrieferHttp({service:{analysis:{call:async()=>[{id:projectId}]},adapter:f.adapter,projectFiles:f.bridge},reject:()=>null,assets:'.'});
  const server=createServer((req,res)=>http.handle(req,res));server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api/briefer/v1/native/${projectId}/v1/workspaces/${workspaceId}/files`;
  const uploaded=await fetch(base,{method:'POST',headers:{'x-file-name':encodeURIComponent('中文上传.csv'),'x-file-name-encoding':'uri','content-type':'text/csv'},body:bytes});
  assert.equal(uploaded.status,204);assert.equal(f.catalog.at(-1).name,'中文上传.csv');
  const listed=await fetch(base).then(r=>r.json());assert.equal(listed.length,2);assert.equal(listed.at(-1).name,'中文上传.csv');
  const downloaded=await fetch(`${base}/file?path=${listed.at(-1).relCwdPath}`);assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
  assert.equal((await fetch(base.replace(projectId,other))).status,404);
  assert.equal((await fetch(base.replace(workspaceId,'other-workspace'))).status,403);
  const deleted=await fetch(`${base}?path=${listed[0].relCwdPath}`,{method:'DELETE'});assert.equal(deleted.status,409);assert.equal((await deleted.json()).error.code,'PROJECT_FILE_READ_ONLY');
});
