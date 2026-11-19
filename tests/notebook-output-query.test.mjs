import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {BrieferClient} from '../briefer-integration/adapter/client.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {createBrieferHttp} from '../briefer-integration/service/http.mjs';
import {queryFixedOutput,validateOutputQuery} from '../briefer-integration/contracts/output-query.mjs';
import {validate,readMethods,mutations,definitions,check} from '../briefer-integration/contracts/index.mjs';
import {OutputStore,outputOwnershipHint} from '../integrations/briefer-extensions/local-outputs.js';
import {outputIsCurrent,codeFingerprint,beginExecution} from '../integrations/briefer-extensions/local-lineage.js';

const documentId=randomUUID(),workspaceId=randomUUID(),outputId=randomUUID(),producerBlockId=randomUUID(),schemaHash='a'.repeat(64),revision='b'.repeat(64);
const columns=[{key:'id',type:'text'},{key:'amount',type:'number'},{key:'group',type:'text'},{key:'when',type:'date'},{key:'active',type:'boolean'}];
const rows=Array.from({length:237},(_,index)=>({id:String(index+1).padStart(20,'0'),amount:237-index,group:index<50?'early':index===125?'needle':'later',when:`2026-10-${String(index%28+1).padStart(2,'0')}T08:00:00.123456+08:00`,active:index%2===0}));
const output={workspaceId,documentId,outputId,producerBlockId,schemaHash,rows,columns,rowCount:rows.length,snapshotRowCount:rows.length,completeness:'complete',truncated:false,duplicateColumns:false};
const args={documentId,outputId,producerBlockId,expectedSchemaHash:schemaHash};

test('real saved snapshot pages reach row51 and final37, stay immutable, and never create a run or new output',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'notebook-query-'));try{
    const store=new OutputStore(directory),saved=await store.put({workspaceId,documentId,producerBlockId,runId:randomUUID()},{name:'fixture',rows,columns,rowCount:237,truncated:false});
    const filesBefore=await readdir(store.path(workspaceId,documentId)),snapshot=await readFile(join(store.path(workspaceId,documentId),`${saved.outputId}.json`),'utf8');
    const query={...args,outputId:saved.outputId,expectedSchemaHash:saved.schemaHash};
    const page=queryFixedOutput(await store.read(workspaceId,documentId,saved.outputId),{...query,offset:50,limit:50});assert.equal(page.rows[0].id,rows[50].id);assert.equal(page.filteredCount,237);assert.equal(page.fullResultAvailable,true);
    const last=queryFixedOutput(await store.read(workspaceId,documentId,saved.outputId),{...query,offset:200,limit:50});assert.equal(last.rows.length,37);assert.deepEqual(last.rows.at(-1),rows.at(-1));assert.equal(last.hasMore,false);assert.equal(last.nextOffset,null);
    assert.deepEqual(await readdir(store.path(workspaceId,documentId)),filesBefore);assert.equal(await readFile(join(store.path(workspaceId,documentId),`${saved.outputId}.json`),'utf8'),snapshot);
    assert.equal(await store.read(randomUUID(),documentId,saved.outputId),null);assert.equal(await store.read(workspaceId,randomUUID(),saved.outputId),null);
  }finally{await rm(directory,{recursive:true,force:true});}
});
test('global filter/search and ordering operate before pagination, including matches outside the first50',()=>{
  assert.equal(queryFixedOutput(output,{...args,search:'NEEDLE'}).rows[0].id,rows[125].id);
  const filtered=queryFixedOutput(output,{...args,filters:[{field:'group',op:'eq',value:'later'},{field:'amount',op:'lte',value:10}],sort:[{field:'amount',direction:'asc'}],limit:3});
  assert.equal(filtered.filteredCount,10);assert.deepEqual(filtered.rows.map(r=>r.amount),[1,2,3]);assert.equal(filtered.nextOffset,3);
  assert.deepEqual(queryFixedOutput(output,{...args,sort:[{field:'amount',direction:'asc'}],offset:50,limit:3}).rows.map(r=>r.amount),[51,52,53]);
  assert.deepEqual(output.rows,rows);
});
test('sort ties preserve snapshot order across pages and nulls remain last in both directions',()=>{
  const data={...output,columns:[{key:'id',type:'number'},{key:'group',type:'text'}],rows:Array.from({length:101},(_,i)=>({id:i,group:i%10===0?null:'same'})),rowCount:101,snapshotRowCount:101};
  for(const direction of ['asc','desc']){
    const first=queryFixedOutput(data,{...args,sort:[{field:'group',direction}],limit:50}),second=queryFixedOutput(data,{...args,sort:[{field:'group',direction}],offset:50,limit:100});
    const all=first.rows.concat(second.rows);assert.equal(new Set(all.map(r=>r.id)).size,101);assert.deepEqual(all.slice(0,90).map(r=>r.id),data.rows.filter(r=>r.group!==null).map(r=>r.id));assert.equal(all.at(-1).group,null);
  }
});
test('empty and past-end pages report exact filtered counts rather than synthetic records',()=>{
  const empty=queryFixedOutput(output,{...args,search:'not present'});assert.equal(empty.filteredCount,0);assert.deepEqual(empty.rows,[]);assert.equal(empty.hasMore,false);
  const beyond=queryFixedOutput(output,{...args,offset:237});assert.equal(beyond.filteredCount,237);assert.deepEqual(beyond.rows,[]);assert.equal(beyond.hasMore,false);
  const zero=queryFixedOutput({...output,rows:[],rowCount:0,snapshotRowCount:0},args);assert.equal(zero.fullResultAvailable,true);assert.equal(zero.filteredCount,0);
});
test('text IDs sort lexically without Number conversion, and column filters enforce real types',()=>{
  const data={...output,rows:[{id:'9007199254740993'},{id:'9007199254740992'},{id:'002'},{id:'1'},{id:2}],rowCount:5,snapshotRowCount:5,columns:[{key:'id',type:'text'}]};
  assert.deepEqual(queryFixedOutput(data,{...args,sort:[{field:'id',direction:'asc'}]}).rows.map(r=>r.id),['002','1',2,'9007199254740992','9007199254740993']);
  assert.equal(queryFixedOutput(data,{...args,filters:[{field:'id',op:'eq',value:'9007199254740993'}]}).filteredCount,1);
  for(const filter of [{field:'id',op:'eq',value:2},{field:'amount',op:'gt',value:'100'},{field:'active',op:'eq',value:'true'},{field:'amount',op:'contains',value:'1'}])assert.throws(()=>queryFixedOutput(output,{...args,filters:[filter]}),{code:'INVALID_OUTPUT_QUERY'});
});
test('dates compare real instants and submillisecond precision, with explicit UTC for naive values',()=>{
  const data={...output,columns:[{key:'when',type:'date'}],rows:[{when:'2026-10-22T08:00:00.123457+08:00'},{when:'2026-10-22T00:00:00.123456Z'},{when:'2026-10-21T23:59:59.999999'}],rowCount:3,snapshotRowCount:3};
  const result=queryFixedOutput(data,{...args,sort:[{field:'when',direction:'asc'}]});assert.deepEqual(result.rows,[data.rows[2],data.rows[1],data.rows[0]]);
  assert.equal(queryFixedOutput(data,{...args,filters:[{field:'when',op:'gte',value:'2026-10-22T00:00:00.123457Z'}]}).filteredCount,1);
  assert.throws(()=>queryFixedOutput(data,{...args,filters:[{field:'when',op:'gt',value:'2026-02-31'}]}),{code:'INVALID_OUTPUT_QUERY'});
});
test('null filters and boolean equality preserve null versus false/zero/empty-string',()=>{
  const data={...output,columns:[{key:'value',type:'boolean'}],rows:[{value:null},{value:false},{value:true}],rowCount:3,snapshotRowCount:3};
  assert.deepEqual(queryFixedOutput(data,{...args,filters:[{field:'value',op:'eq',value:false}]}).rows,[{value:false}]);
  assert.equal(queryFixedOutput(data,{...args,filters:[{field:'value',op:'isNull'}]}).filteredCount,1);assert.equal(queryFixedOutput(data,{...args,filters:[{field:'value',op:'notNull'}]}).filteredCount,2);
});
test('partial snapshots are explicitly scoped previews; missing rows are not queried or invented',()=>{
  const truncated={...output,rowCount:5000,truncated:true,completeness:'truncated'};
  const result=queryFixedOutput(truncated,{...args,search:'needle'});assert.equal(result.rowCount,5000);assert.equal(result.snapshotRowCount,237);assert.equal(result.filteredCount,1);assert.equal(result.fullResultAvailable,false);assert.equal(result.queryScope,'captured-preview');assert.equal(result.warning.code,'SNAPSHOT_TRUNCATED');
});
test('unknown output, foreign producer/document and changed schema are denied before returning data',()=>{
  assert.throws(()=>queryFixedOutput(null,args),{code:'OUTPUT_NOT_FOUND'});
  for(const changed of [{producerBlockId:randomUUID()},{documentId:randomUUID()},{outputId:randomUUID()}])assert.throws(()=>queryFixedOutput(output,{...args,...changed}),{code:'OUTPUT_SCOPE'});
  assert.throws(()=>queryFixedOutput(output,{...args,expectedSchemaHash:'c'.repeat(64)}),{code:'OUTPUT_VERSION_CONFLICT'});
  assert.throws(()=>queryFixedOutput({...output,snapshotRowCount:236},args),{code:'INVALID_OUTPUT_SNAPSHOT'});
  assert.throws(()=>queryFixedOutput({...output,rowCount:5000},args),{code:'INVALID_OUTPUT_SNAPSHOT'});
});
test('bounded contracts reject unknown fields, operations, malformed paging and unregistered columns',()=>{
  assert.ok(readMethods.has('outputs.query'));assert.ok(!mutations.has('outputs.query'));assert.ok(!definitions.some(d=>d.method==='outputs.query'));validate('outputs.query',{...args,projectId:'p_example'});
  for(const extra of [{sql:'select *'},{rows:[]},{search:'a'.repeat(201)},{filters:Array(17).fill({field:'id',op:'eq',value:'1'})},{sort:Array(4).fill({field:'id',direction:'asc'})},{limit:501},{offset:-1},{offset:Number.MAX_SAFE_INTEGER},{filters:[{field:'id',op:'regex',value:'.*'}]},{filters:[{field:'id',op:'isNull',value:null}]},{filters:[{field:'id',op:'eq',value:{evil:true}}]},{sort:[{field:'id',direction:'asc'},{field:'id',direction:'desc'}]}])assert.throws(()=>validateOutputQuery({...args,...extra}),{code:'INVALID_OUTPUT_QUERY'});
  for(const query of [{filters:[{field:'missing',op:'eq',value:'x'}]},{sort:[{field:'missing',direction:'asc'}]}])assert.throws(()=>queryFixedOutput(output,{...args,...query}),{code:'OUTPUT_FIELD_NOT_FOUND'});
});

const backend=await readFile(new URL('../integrations/briefer-extensions/local-analysis.js',import.meta.url),'utf8');
const start=backend.indexOf("    if (method === 'outputs.query')"),end=backend.indexOf("    if (method === 'outputs.read')",start);assert.ok(start>0&&end>start);
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
test('actual backend query branch reads only scoped output, rechecks awaited revision, and reports immutable historical freshness',async()=>{
  const source={id:producerBlockId,language:'python',source:'result = source',outputName:'result'},sources=[source];
  const states=new Map(),execution=beginExecution(sources,producerBlockId,states,'execution','run');execution.status='succeeded';states.set(producerBlockId,execution);
  const saved={...output,executionId:'execution',sourceFingerprint:codeFingerprint(sources,producerBlockId),name:'result',outputOwnershipHint:'explicit-python'};
  let currentRevision=revision,actual=saved,onRead=()=>{};const reads=[];
  const deps={method:'outputs.query',workspaceId,doc:{},document:{title:'fixture'},outputs:()=>({read:async(...scope)=>{reads.push(scope);onRead();return actual;}}),readDoc:()=>({revision:currentRevision,blocks:sources}),executionStates:()=>states,queryFixedOutput,outputIsCurrent,outputOwnershipHint,check};
  const run=new AsyncFunction(...Object.keys(deps),'args',backend.slice(start,end));
  const invoke=extra=>run(...Object.values(deps),{...args,expectedRevision:revision,...extra});
  const result=await invoke({offset:50});assert.equal(result.stale,false);assert.deepEqual(reads[0],[workspaceId,documentId,outputId]);
  onRead=()=>{currentRevision='d'.repeat(64);};await assert.rejects(invoke(),{code:'VERSION_CONFLICT'});
  onRead=()=>{};currentRevision=revision;actual={...saved,workspaceId:randomUUID()};await assert.rejects(invoke(),{code:'OUTPUT_NOT_FOUND'});
  actual=saved;source.source='new_result = changed';const historical=await invoke();assert.equal(historical.stale,true);assert.equal(historical.outputId,outputId);assert.equal(historical.fullResultAvailable,true);
});

test('real host HTTP, service and namespaced client route query through backend validation without execution or draft flush',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'notebook-query-rpc-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const projectId='p_1234567890abcdef12345678',sessionId='session-output-query-test',wireCalls=[],events=[];
  let authorized=true;
  const adapter=new BrieferClient({key:'test-only',apiUrl:'http://test-bridge'},async(url,request)=>{
    assert.equal(url,'http://test-bridge/integration/local/v1');
    const {method,args:wire}=JSON.parse(request.body);wireCalls.push({method,args:wire});
    validate(method,wire); // exactly the private overlay's entry validation
    assert.equal(wire.projectId,adapter.projectId(projectId));assert.equal(wire.dataWorkspaceId,projectId);
    if(method==='read')return {ok:true,json:async()=>({ok:true,value:{documentId,revision,blocks:[]}})};
    assert.equal(method,'outputs.query','read-only route must never write/run/create/flush');
    const dependencies={method,workspaceId,doc:{},document:{title:'fixture'},outputs:()=>({read:async(ws,docId,id)=>{
      assert.equal(ws,workspaceId);assert.equal(docId,documentId);assert.equal(id,outputId);return output;
    }}),readDoc:()=>({revision,blocks:[]}),executionStates:()=>new Map(),queryFixedOutput,outputIsCurrent,outputOwnershipHint,check};
    const run=new AsyncFunction(...Object.keys(dependencies),'args',backend.slice(start,end));
    const result=await run(...Object.values(dependencies),wire);
    return {ok:true,json:async()=>({ok:true,value:result})};
  },'test-output-query');
  const service=new BrieferService({adapter,analysis:{call:async method=>{assert.equal(method,'projects');return [{id:projectId,name:'Query fixture'}];}},draftPath:join(directory,'drafts.json'),prepareTimeoutMs:1});
  await service.initialize();t.after(()=>service.dispose());
  const http=createBrieferHttp({service,reject:()=>authorized?null:401,assets:directory});t.after(()=>http.dispose());
  const request=async(query)=>{
    const req=Readable.from([Buffer.from(JSON.stringify({method:'outputs.query',args:{...args,projectId,sessionId,...query}}))]);
    req.url='/api/briefer/v1/rpc';req.method='POST';req.headers={'content-type':'application/json'};
    const result={};const res={headersSent:false,writeHead(status){result.status=status;this.headersSent=true;},end(body){result.body=JSON.parse(body);}};
    await http.handle(req,res);return result;
  };
  await service.call('session.notebook',{projectId,sessionId,documentId});
  const binding=await service.call('view.register',{projectId,sessionId,documentId});
  await service.call('view.report',{projectId,sessionId,documentId,...binding,dirty:true});
  service.subscribe(event=>events.push(event));wireCalls.length=0;
  const beforeBinding=await readFile(service.notebooks.path,'utf8');
  const response=await request({...binding,offset:200,limit:50,expectedRevision:revision,dataWorkspaceId:'p_spoofed'});
  assert.equal(response.status,200);assert.equal(response.body.ok,true);assert.equal(response.body.value.rows.length,37);assert.equal(response.body.value.filteredCount,237);
  assert.equal(response.body.value.rows[0].id,rows[200].id);assert.equal(wireCalls.length,1);assert.equal(wireCalls[0].args.sessionId,undefined);assert.equal(wireCalls[0].args.viewId,undefined);
  assert.deepEqual(events,[]);assert.equal(await readFile(service.notebooks.path,'utf8'),beforeBinding);
  const requestsBefore=wireCalls.length;
  assert.equal((await request({documentId:randomUUID()})).body.error.code,'SESSION_NOTEBOOK_CONFLICT');
  assert.equal((await request({projectId:'p_999999999999999999999999'})).body.error.code,'PROJECT_NOT_FOUND');
  assert.equal((await request({...binding,viewToken:'wrong'})).body.error.code,'VIEW_NOT_FOUND');
  authorized=false;assert.equal((await request()).status,401);
  assert.equal(wireCalls.length,requestsBefore,'all ownership/auth failures must stop before upstream');
});
