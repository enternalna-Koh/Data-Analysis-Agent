import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validate,definitions,mutations} from '../briefer-integration/contracts/index.mjs';
import {validatePresentation,validatePresentationVisibility} from '../briefer-integration/contracts/presentation.mjs';
import {applyPresentation,applyPresentationVisibility,presentationView,presentationEvidence,requirePresentationEvidence,requireServerOwnedLineage,stampPresentationEvidence} from '../integrations/briefer-extensions/local-presentation.js';
import {beginExecution,codeFingerprint} from '../integrations/briefer-extensions/local-lineage.js';
import {OutputStore} from '../integrations/briefer-extensions/local-outputs.js';
import {projectNotebookRead} from '../briefer-integration/dsh-adapter/read-projection.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';

const id=i=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const intent={role:'result',purpose:'回答销售总额',question:'上半年销售总额是多少？'};
const wire={projectId:'p_1234567890abcdef12345678',documentId:id(1),expectedRevision:'a'.repeat(64),operationId:'intent'};
const block=()=>{const attrs=new Map();return {getAttribute:key=>attrs.get(key),setAttribute:(key,value)=>attrs.set(key,value),attrs};};
function fixture(){
  const sources=[{id:id(2),language:'sql',source:'SELECT sum(amount) AS sales FROM orders',dataframeName:'sales'}];
  const states=new Map(),state={...beginExecution(sources,id(2),states,id(3),id(4)),status:'succeeded'};
  states.set(id(2),state);
  const output={documentId:id(1),producerBlockId:id(2),outputId:id(5),name:'sales',sourceFingerprint:state.sourceFingerprint,executionId:state.executionId,outputOwnershipHint:'sql-result',completeness:'complete',rowCount:1,snapshotRowCount:1};
  return {documentId:id(1),blockId:id(6),language:'markdown',sources,states,outputs:[output]};
}
test('presentation requires bounded purpose, explicit result question and real unique evidence IDs',()=>{
  for(const presentation of [null,[],{role:'invented',purpose:'x'},{role:'result',purpose:'x'},{role:'preparation',purpose:'  '},{role:'caveat',purpose:'x'.repeat(301)},{role:'result',purpose:'x',question:' '.repeat(3)},{role:'preparation',purpose:'x',trusted:true},{...intent,evidenceOutputIds:['data']},{...intent,evidenceOutputIds:[id(1),id(1)]},{...intent,evidenceOutputIds:Array.from({length:13},(_,i)=>id(i))}])assert.throws(()=>validatePresentation(presentation),{code:'INVALID_PRESENTATION'});
  validatePresentation({...intent,evidenceOutputIds:[id(5)]},{language:'markdown'});
  assert.throws(()=>validatePresentation(intent,{language:'markdown'}),{code:'PRESENTATION_EVIDENCE_REQUIRED'});
  for(const role of ['preparation','verification','caveat'])validatePresentation({role,purpose:'需要此块'});
});
test('tool contract publishes optional authoring intent and metadata-only mutation with revision discipline',()=>{
  for(const name of ['briefer_write_block','briefer_write_gw_block','briefer_import_dataset','briefer_import_shared_dataset','briefer_import_model'])assert(definitions.find(value=>value.name===name).parameters.presentation,name);
  assert(mutations.has('presentation.write'));
  validate('presentation.write',{...wire,blockId:id(2),presentation:intent});
  for(const args of [{...wire,presentation:intent},{...wire,blockId:id(2)},{...wire,blockId:id(2),presentation:intent,expectedRevision:undefined}])assert.throws(()=>validate('presentation.write',args));
  validate('write',{...wire,language:'python',source:'print(1)'}); // old and manual clients stay compatible
  assert.throws(()=>validate('write',{...wire,language:'python',source:'print(1)',visibility:{codeHidden:true}}),{code:'INVALID_PRESENTATION_VISIBILITY'});
});
test('creation defaults hide preparation but subsequent intent edits preserve explicit user visibility',()=>{
  const cell=block();cell.setAttribute('source','original');
  applyPresentation(cell,{role:'preparation',purpose:'读取数据'},{created:true,language:'python'});
  assert.equal(cell.getAttribute('isCodeHidden'),true);assert.equal(cell.getAttribute('isResultHidden'),true);
  cell.setAttribute('isCodeHidden',false);cell.setAttribute('notebookPresentationCollapsed',false);
  applyPresentation(cell,intent,{language:'python'});
  assert.deepEqual(presentationView(cell).visibility,{codeHidden:false,resultHidden:true,collapsed:false});
  applyPresentationVisibility(cell,{codeHidden:true,resultHidden:false});
  assert.deepEqual(presentationView(cell).visibility,{codeHidden:true,resultHidden:false,collapsed:false});
  assert.equal(cell.getAttribute('source'),'original');
  const old=block();applyPresentation(old,undefined,{created:true,language:'sql'});assert.equal(old.attrs.size,0);
  const result=block();applyPresentation(result,intent,{created:true,language:'sql'});assert.equal(result.getAttribute('isResultHidden'),false);
});
test('visibility validates explicit toggles and caveats cannot be hidden',()=>{
  for(const value of [null,[],{other:true},{codeHidden:'yes'}])assert.throws(()=>validatePresentationVisibility(value),{code:'INVALID_PRESENTATION_VISIBILITY'});
  assert.throws(()=>validatePresentationVisibility({resultHidden:false},{language:'markdown'}),{code:'INVALID_PRESENTATION_VISIBILITY'});
  for(const language of ['python','sql','gw'])assert.throws(()=>validatePresentationVisibility({collapsed:false},{language}),{code:'INVALID_PRESENTATION_VISIBILITY'});
  assert.throws(()=>validatePresentationVisibility({collapsed:true},{role:'caveat'}),{code:'INVALID_PRESENTATION_VISIBILITY'});
  const cell=block();applyPresentation(cell,{role:'caveat',purpose:'提示缺失记录'});cell.setAttribute('notebookPresentationCollapsed',true);assert.equal(presentationView(cell).visibility.collapsed,false);
});
test('Markdown evidence rejects foreign, partial, unverified and absent outputs rather than trusting intent',()=>{
  const context=fixture(),presentation={...intent,evidenceOutputIds:[id(5)]};
  assert.equal(requirePresentationEvidence(presentation,context).status,'current');
  for(const [patch,status] of [[{documentId:id(9)},'wrong-document'],[{completeness:'truncated'},'incomplete'],[{duplicateColumns:true},'incomplete'],[{outputOwnershipHint:'implicit-python'},'unverified'],[{outputId:id(9)},'missing']]){
    const invalid={...context,outputs:[{...context.outputs[0],...patch}]};
    assert.equal(presentationEvidence(presentation,invalid).outputs[0].status,status);
    assert.throws(()=>requirePresentationEvidence(presentation,invalid),{code:'PRESENTATION_EVIDENCE_INVALID'});
  }
});
test('same-source reruns and pending/failed producers invalidate previous conclusion evidence',()=>{
  const presentation={...intent,evidenceOutputIds:[id(5)]};
  for(const status of ['running','failed','succeeded']){
    const context=fixture();context.states.set(id(2),{...beginExecution(context.sources,id(2),context.states,id(10),id(11)),status});
    assert.equal(presentationEvidence(presentation,context).outputs[0].status,'stale');
    assert.throws(()=>requirePresentationEvidence(presentation,context),{code:'PRESENTATION_EVIDENCE_INVALID'});
  }
});
test('candidate upstream source changes invalidate simultaneous new conclusions; display-only edits do not change code fingerprint',()=>{
  const context=fixture(),presentation={...intent,evidenceOutputIds:[id(5)]},fingerprint=codeFingerprint(context.sources,id(2));
  const displaySources=context.sources.map(source=>({...source,presentation:intent,visibility:{codeHidden:true,resultHidden:false}}));
  assert.equal(codeFingerprint(displaySources,id(2)),fingerprint);
  assert.equal(requirePresentationEvidence(presentation,{...context,sources:displaySources}).status,'current');
  const edited=context.sources.map(source=>({...source,source:'SELECT 999 AS sales'}));
  assert.throws(()=>requirePresentationEvidence(presentation,{...context,sources:edited}),{code:'PRESENTATION_EVIDENCE_INVALID'});
});
test('native editor cannot forge old execution lineage or insert output claims while saving presentation',()=>{
  const previous=block(),next=block();previous.setAttribute('notebookExecution',{executionId:'new',status:'failed'});next.setAttribute('notebookExecution',{executionId:'new',status:'failed'});
  const before=new Map([[id(2),previous]]),after=new Map([[id(2),next]]);
  applyPresentation(next,intent);requireServerOwnedLineage(before,after);
  for(const key of ['notebookExecution','notebookOutputs','notebookStale']){
    next.setAttribute(key,key==='notebookExecution'?{executionId:'old',status:'succeeded'}:key==='notebookOutputs'?[{outputId:id(5)}]:false);
    assert.throws(()=>requireServerOwnedLineage(before,after),{code:'PROTECTED_STATE'});
    next.attrs.set(key,previous.getAttribute(key));
  }
  const forged=block();forged.setAttribute('notebookOutputs',[{outputId:id(5)}]);assert.throws(()=>requireServerOwnedLineage(before,new Map([[id(9),forged]])),{code:'PROTECTED_STATE'});
  requireServerOwnedLineage(before,new Map()); // deleting a block remains a normal edit
});
test('result metadata alone remains pending until its own output has current verified lineage',()=>{
  const context=fixture();
  assert.equal(presentationEvidence(intent,{...context,language:'sql',blockId:id(2),outputs:[]}).status,'pending');
  assert.equal(presentationEvidence(intent,{...context,language:'sql',blockId:id(2)}).status,'current');
  assert.equal(presentationEvidence(intent,{...context,language:'python',blockId:id(8)}).status,'pending');
  assert.equal(presentationEvidence(intent,context).status,'missing');
});
test('evidence persists as immutable output references across OutputStore reopening',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'presentation-output-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const context=fixture(),original=context.outputs[0];
  const saved=await new OutputStore(directory).put({...original,workspaceId:id(7)},{name:'sales',columns:[{key:'sales',type:'number'}],rows:[{sales:123}],rowCount:1});
  const loaded=await new OutputStore(directory).list(id(7),id(1));
  assert.equal(requirePresentationEvidence({...intent,evidenceOutputIds:[saved.outputId]},{...context,outputs:loaded}).status,'current');
  assert.equal(await new OutputStore(directory).read(id(7),id(9),saved.outputId),null);
});
test('model read projection preserves purpose, visibility and evidence status needed for delivery checks',()=>{
  const document={documentId:id(1),revision:'a'.repeat(64),blocks:[{id:id(2),language:'python',source:'sales = data',presentation:intent,visibility:{codeHidden:true,resultHidden:false,collapsed:false},presentationEvidence:{status:'pending',outputs:[]}}]};
  const read=projectNotebookRead(document);
  for(const key of ['presentation','visibility','presentationEvidence'])assert.deepEqual(read.blocks[0][key],document.blocks[0][key]);
});
test('saved evidence is a frozen snapshot and records stale analysis without blocking Save',()=>{
  const context=fixture(),presentation={...intent,evidenceOutputIds:[id(5)]},saved=block();
  const checked={id:id(6),presentationEvidence:presentationEvidence(presentation,context)};
  stampPresentationEvidence(new Map([[id(6),saved]]),[checked]);
  context.sources[0].source='SELECT 999 AS sales';checked.presentationEvidence=presentationEvidence(presentation,context);
  assert.equal(saved.getAttribute('notebookPresentationEvidence').status,'current');
  const nextSaved=block();stampPresentationEvidence(new Map([[id(6),nextSaved]]),[checked]);
  assert.equal(nextSaved.getAttribute('notebookPresentationEvidence').status,'invalid');
  assert.equal(nextSaved.getAttribute('notebookPresentationEvidence').outputs[0].status,'stale');
  checked.presentationEvidence.outputs[0].status='current';assert.equal(nextSaved.getAttribute('notebookPresentationEvidence').outputs[0].status,'stale');
});
test('prepare editor migration preserves same-ID snapshots, downgrades copies, and reapplies idempotently',async()=>{
  const script=await readFile(new URL('../scripts/prepare-briefer.mjs',import.meta.url),'utf8');
  const invocation=script.slice(script.indexOf("await patch('packages/editor/src/blocks/index.ts'"),script.indexOf("await patch('apps/api/src/yjs/v2/documents.ts'"));
  let edits;
  await runInNewContext(`(async()=>{${invocation}})()`,{patch:async(_relative,value)=>{edits=value;}});
  const expected=edits.map(([,after])=>after).join('\n');
  let content=expected.replace("'notebookPresentation', 'notebookPresentationCollapsed', ",'').replace(", 'notebookPresentationEvidence'",'').split('\n').filter(line=>!line.includes('const {evidenceOutputIds, ...intent}')).join('\n');
  const hash=value=>createHash('sha256').update(value.replaceAll('\r\n','\n')).digest('hex');
  const path='packages/editor/src/blocks/index.ts',record={[path]:hash(content)},writes=[];
  const implementation=script.slice(script.indexOf('async function patch('),script.indexOf("await patch('apps/api/src/index.ts'"));
  await runInNewContext(`(async()=>{${implementation}\n${invocation}\n${invocation}})()`,{source:'isolated-fixture',resolve:()=>path,record,hash,readFile:async()=>content,writeFile:async(_path,value)=>{content=value;writes.push(value);}});
  assert.equal(writes.length,2);assert.equal(writes[0],writes[1]);assert.equal(content,expected);
  assert.equal(content.split('const {evidenceOutputIds, ...intent}').length-1,1);
  assert(content.includes("role: intent.role === 'caveat' ? 'caveat' : 'verification'"));
  assert(content.includes("newBlockId === block.getAttribute('id') ? ['notebookOutputs', 'notebookExecution', 'notebookStale', 'notebookPresentationEvidence']"));
});
test('metadata-only service edits preserve scope, obey drafts and never enqueue computation',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'presentation-service-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const calls=[],events=[];const service=new BrieferService({draftPath:join(directory,'drafts.json'),analysis:{call:async()=>[{id:wire.projectId,name:'Test'}]},adapter:{call:async(method,args)=>{calls.push({method,args});return {documentId:wire.documentId,blockId:id(2),revision:'b'.repeat(64)};}}});
  await service.initialize();t.after(()=>service.dispose());service.subscribe(value=>events.push(value));
  const args={...wire,blockId:id(2),presentation:intent,visibility:{codeHidden:true,resultHidden:false}};
  await service.call('presentation.write',args);
  assert.deepEqual(calls.map(value=>value.method),['presentation.write']);assert.deepEqual(calls[0].args.visibility,args.visibility);assert(events.some(value=>value.type==='changed'));
  const view=await service.call('view.register',{projectId:wire.projectId,documentId:wire.documentId});await service.call('view.report',{...view,projectId:wire.projectId,documentId:wire.documentId,dirty:true});await service.call('view.close',{...view,projectId:wire.projectId});
  await assert.rejects(service.call('presentation.write',{...args,operationId:'blocked-by-draft'}),{code:'DRAFT_CONFLICT'});assert.equal(calls.length,1);
});
