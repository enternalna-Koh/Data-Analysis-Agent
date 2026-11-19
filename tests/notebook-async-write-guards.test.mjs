import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {planNotePosition} from '../integrations/briefer-extensions/local-note-position.js';

// Execute the actual server branches with deterministic I/O boundaries. Loading
// the complete server would require its deployed Briefer imports and database.
const source=await readFile(new URL('../integrations/briefer-extensions/local-analysis.js',import.meta.url),'utf8');
const select=(start,end)=>{const a=source.indexOf(start),b=source.indexOf(end,a+start.length);assert.ok(a>=0&&b>a);return source.slice(a,b);};
const guards=select('function version(', '// Never replay a persisted queue');
const branches={
  'presentation.write':select("    if(method==='presentation.write'){", "    if (method === 'write' || method === 'rename')"),
  'write':select("    if (method === 'write' || method === 'rename')", "    if (method === 'run')"),
  'gw.write':select("    if (method === 'gw.write')", "    if (method === 'state')"),
};
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const makeBlock=(id,language)=>({id,language,attrs:{renderer:language==='gw'?'gw':undefined},text:{value:'original'},getAttribute(name){return this.attrs[name];},setAttribute(name,value){this.attrs[name]=value;}});
function fixture(method,{onValidate=()=>{},failFirstPersist=false}={}){
  const state={revision:'r1',transactions:0,persists:0,validations:0,moves:0,persisted:null};
  const active=new Map(),operations=new Map(),block=makeBlock('target',method==='write'?'python':method==='gw.write'?'gw':'markdown');
  const blocks=new Map([[block.id,block]]),groupIds=['target','anchor'];
  const doc={blocks,layout:{toArray:()=>groupIds.map(id=>({getAttribute:key=>key==='id'?'group-'+id:{toArray:()=>[{getAttribute:()=>id}]}}))},ydoc:{getMap:()=>operations,transact:fn=>{state.transactions++;fn();state.revision='r'+(state.transactions+1);}}};
  const readDoc=()=>({documentId:'doc',revision:state.revision,blocks:[...blocks.values()].map(b=>({id:b.id,source:b.text.value,language:b.language,presentation:b.attrs.notebookPresentation}))});
  const check=(ok,code,message)=>{if(!ok)throw Object.assign(new Error(message),{code});};
  const args={documentId:'doc',blockId:'target',operationId:'operation',expectedRevision:'r1',presentation:{role:'summary'}};
  if(method==='presentation.write')args.afterBlockId='anchor';
  if(method==='write')Object.assign(args,{language:'python',source:'updated'});
  if(method==='gw.write')args.gw={schemaVersion:1,input:{outputName:'frame',binding:'upstream'},spec:{}};
  const deps={method,doc,document:{title:'Notebook'},workspaceId:'workspace',active,readDoc,check,
    hash:text=>createHash('sha256').update(text).digest('hex'),clone:structuredClone,
    persistor:{async persist(){state.persists++;if(failFirstPersist&&state.persists===1)throw new Error('Injected disk failure');state.persisted=structuredClone(readDoc());}},
    validateBlockPresentation:async()=>{state.validations++;await onValidate({state,active,doc,block,blocks,groupIds});},
    validateGwPresentationInput:async()=>{},validatePresentationVisibility:()=>{},
    blockValue:b=>({language:b.language}),isRichTextBlock:b=>b.language==='markdown',isPythonBlock:b=>b.language==='python',isSQLBlock:b=>b.language==='sql',
    getPythonAttributes:b=>({source:b.text}),updateYText:(text,value)=>{text.value=value;},
    applyPresentation:(b,presentation)=>b.setAttribute('notebookPresentation',presentation),applyPresentationVisibility:()=>{},setDirty:()=>{},
    readPresentationEvidence:async(_doc,_workspace,value)=>value,planNotePosition,
    updateOrder:(_layout,groupId,targetIndex)=>{state.moves++;const id=groupId.replace('group-',''),old=groupIds.indexOf(id);groupIds.splice(targetIndex,0,id);groupIds.splice(old+(old>=targetIndex?1:0),1);},
    markStale:()=>{},
  };
  const execute=new AsyncFunction(...Object.keys(deps),'input',`${guards}\nlet args=input;\n${branches[method]}\nthrow new Error('Branch did not execute');`);
  return {state,block,blocks,groupIds,args,invoke:input=>execute(...Object.values(deps),input??args)};
}

for(const method of Object.keys(branches)){
  test(`${method}: external edit during validation cannot overwrite newer revision`,async()=>{
    const f=fixture(method,{onValidate:async({state,block})=>{await Promise.resolve();block.text.value='collaborator edit';state.revision='external-newer';}});
    await assert.rejects(f.invoke(),{code:'VERSION_CONFLICT'});
    assert.equal(f.state.transactions,0);assert.equal(f.block.text.value,'collaborator edit');assert.equal(f.state.persists,0);
  });
  test(`${method}: a queue becoming active during validation prevents mutation`,async()=>{
    const f=fixture(method,{onValidate:async({active})=>{active.set('concurrent-run',{run:{documentId:'doc'}});}});
    await assert.rejects(f.invoke(),{code:'EXECUTION_BUSY'});assert.equal(f.state.transactions,0);
  });
  test(`${method}: re-resolves identical replacement object before committing`,async()=>{
    const f=fixture(method,{onValidate:async({blocks,block})=>{blocks.set('target',makeBlock('target',block.language));}});
    const result=await f.invoke();assert.equal(result.blockId,'target');
    assert.equal(f.block.attrs.notebookPresentation,undefined);
    assert.deepEqual(f.blocks.get('target').attrs.notebookPresentation,{role:'summary'});
    if(method==='write')assert.equal(f.blocks.get('target').text.value,'updated');
  });
  test(`${method}: same operation after failed persist saves once without a second mutation`,async()=>{
    const f=fixture(method,{failFirstPersist:true});
    await assert.rejects(f.invoke(),/Injected disk failure/);
    const retried=await f.invoke();assert.equal(retried.duplicate,true);
    assert.equal(f.state.transactions,1);assert.equal(f.state.validations,1);assert.equal(f.state.persists,2);
    assert.equal(f.state.persisted.revision,retried.revision);
    await assert.rejects(f.invoke({...f.args,presentation:{role:'process'}}),{code:'OPERATION_ID_REUSED'});
    assert.equal(f.state.persists,2);
  });
}
test('presentation.write: an anchor moved during validation cannot use its old index',async()=>{
  const f=fixture('presentation.write',{onValidate:async({groupIds,state})=>{groupIds.reverse();state.revision='reordered';}});
  await assert.rejects(f.invoke(),{code:'VERSION_CONFLICT'});assert.equal(f.state.moves,0);assert.deepEqual(f.groupIds,['anchor','target']);
});
test('presentation.write: a note deleted during validation is not updated off-document',async()=>{
  const f=fixture('presentation.write',{onValidate:async({blocks,state})=>{blocks.delete('target');state.revision='deleted';}});
  await assert.rejects(f.invoke(),{code:'VERSION_CONFLICT'});assert.equal(f.state.transactions,0);assert.equal(f.block.attrs.notebookPresentation,undefined);
});
