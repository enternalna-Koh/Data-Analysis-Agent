import test from 'node:test';
import assert from 'node:assert/strict';
import {parse} from 'yaml';
import {blankSourceForm,selectFormSource,createSourceDraft,draftForSource,readSourceDraft} from '../data-platform/ui/model-source-draft.mjs';
import {modelDraftStore,readModelYaml} from '../data-platform/models/yaml.mjs';
import {modelEditorContext} from '../data-platform/ui/model-workbench-state.mjs';
import {editorContextEnvelope} from '../graphic-analysis/dsh-adapter/model-context-bridge.mjs';

const source={id:'remote:public:events',name:'events',remote:true,connectionId:'con_events',databaseName:'warehouse',physicalSchema:'public',physicalTable:'events',columns:[{name:'invented'}]};
const columns=[{name:'event_id',type:'bigint',description:'事件编号'},{name:'amount',type:'numeric'}];
function fixture(){
  const calls=[];
  return {calls,api:{workflow:async(...args)=>{calls.push(args);return {connection:{id:source.connectionId,revision:1},catalog:{database:'warehouse',schemas:[{name:'public',tables:[{name:'events',columns}]}]}};},
    catalog:async()=>({datasets:[{id:'ds_events'}]}),schema:async()=>({version:1,columns}),
    modelRequest:async(_p,action)=>{assert.equal(action,'source','Creating a draft must never call the save endpoint');return {columns:[{name:'total',type:'number'}]};}}};
}
test('table selection fills defaults and preserves authored names and descriptions',()=>{
  const first=selectFormSource(blankSourceForm(),source);assert.equal(first.name,'events');
  const second={...source,name:'orders',physicalTable:'orders'};
  assert.equal(selectFormSource(first,second).name,'orders');
  const authored=selectFormSource({...first,name:'业务名称',description:'用户说明'},second);
  assert.equal(authored.name,'业务名称');assert.equal(authored.description,'用户说明');
});
test('remote creation uses real discovered columns and existing candidate syntax without claiming a grain',async()=>{
  const f=fixture(),draft=await createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:blankSourceForm(source)});
  const yaml=parse(draft.text);assert.equal(yaml.type,'semantic_candidate');assert.equal(yaml.base.table,'events');
  assert.deepEqual(yaml.dimensions.map(d=>d.field.column),['event_id','amount']);assert.equal(yaml.dimensions[0].description,'事件编号');
  assert.deepEqual(yaml.grain,[]);assert.equal(yaml.measures[0].aggregate,'count');assert.match(draft.text,/数据类型：bigint/);
  assert.ok(f.calls.every(call=>call[2].action==='discover'));assert.equal(readSourceDraft(draft.text,draft.origin).name,'events');
  assert.throws(()=>readSourceDraft(draft.text.replace('column: event_id','column: missing'),draft.origin),/missing/);
  assert.throws(()=>readSourceDraft('name: [',draft.origin));
  assert.throws(()=>readSourceDraft(draft.text.replace('table: events','table: forbidden'),draft.origin),/来源/);
});
test('dimension/description options are honored independently and missing tables cannot be fabricated',async()=>{
  const f=fixture(),form=blankSourceForm(source),create=value=>createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:{...form,...value}});
  assert.deepEqual(parse((await create({importDimensions:false})).text).dimensions,[]);
  assert.equal(parse((await create({importDescriptions:false})).text).dimensions[0].description,undefined);
  await assert.rejects(create({source:{...source,physicalTable:'missing'}}),/数据表/);
  await assert.rejects(create({source:{...source,databaseName:'another'}}),/连接/);
});
test('dataset and SQL creation return unsaved drafts and use actual output fields',async()=>{
  const f=fixture(),form=blankSourceForm({id:'ds_events',name:'events',currentVersion:1});
  const normal=await createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form});
  assert.deepEqual(readModelYaml(normal.text).dimensions,['event_id','amount']);assert.equal(parse(normal.text).id,undefined);
  assert.deepEqual(readModelYaml(normal.text).dimensionDescriptions,{event_id:'事件编号'});
  assert.deepEqual(parse(normal.text).dimensions,[{name:'event_id',description:'事件编号'},'amount']);
  const noDescriptions=await createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:{...form,importDescriptions:false}});
  assert.equal(readModelYaml(noDescriptions.text).dimensionDescriptions,undefined);
  const noDimensions=await createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:{...form,importDimensions:false}});
  assert.deepEqual(readModelYaml(noDimensions.text).dimensions,[]);assert.equal(readModelYaml(noDimensions.text).dimensionDescriptions,undefined);
  const query=await createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:{...form,mode:'query',sql:'SELECT SUM(amount) AS total FROM source'}});
  assert.deepEqual(readModelYaml(query.text).dimensions,['total']);assert.match(readModelYaml(query.text).sourceSql,/SUM/);
  assert.equal(readModelYaml(query.text).dimensionDescriptions,undefined,'computed SQL output must not inherit unrelated source descriptions');
  await assert.rejects(createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:{...form,source:{...form.source,id:'other'}}}),/项目来源/);
});
test('YAML draft source, import settings and name survive storage and context forwarding',async()=>{
  const f=fixture(),draft=await createSourceDraft({api:f.api,projectId:'p',semanticProjectId:'sp',form:blankSourceForm(source)});
  const entry={key:'draft',model:null,clean:'',semanticProjectId:'sp',...draft},storage=new Map();
  const store=modelDraftStore('p',{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)});
  store.write({draft:entry});const restored=store.read()[0];assert.deepEqual(restored,entry);
  assert.equal(draftForSource({draft:restored},source).key,'draft');assert.equal(draftForSource({draft:restored},{...source,connectionId:'other'}),undefined);
  const context=modelEditorContext({projectId:'p',semanticProject:{id:'sp',name:'项目'},entry:restored});
  assert.equal(context.editorMode,'yaml');assert.equal(context.name,'events');assert.equal(context.modelId,null);
  assert.equal(editorContextEnvelope('session',context).context.creationDraft.source.connectionId,source.connectionId);
});
