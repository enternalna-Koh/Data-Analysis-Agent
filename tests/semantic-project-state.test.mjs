import test from 'node:test';
import assert from 'node:assert/strict';
import {emptySemanticView,semanticDirectory,mergePublishedModel,currentCatalogModel,semanticProjectStatus} from '../data-platform/ui/semantic-project-state.mjs';

const project={id:'orders',name:'订单项目',source:{kind:'connection',connectionId:'snowflake'},sourceLabel:'Snowflake 官方样例库',sourceStatus:'ready',modelCount:0};
const other={...project,id:'customers',name:'客户项目',modelCount:1};
const model={kind:'model',id:'model-orders',semanticProjectId:project.id,name:'订单 2',description:'状态与客户分组',version:1,dimensions:['status','segment'],measures:[{name:'count',aggregate:'count'}]};
const customer={...model,id:'model-customer',semanticProjectId:other.id,name:'客户',description:'客户分组'};
const catalog={models:[customer],semanticProjects:[project,other],datasets:[]};

test('publication replaces the empty project state without adding a duplicate on retry',()=>{
  const published=mergePublishedModel(catalog,model);
  assert.equal(published.models.length,2);
  assert.equal(published.semanticProjects[0].modelCount,1);
  assert.equal(published.semanticProjects[1],other);
  const directory=semanticDirectory(published,project.id);
  assert.deepEqual(directory.shown,[model]);
  assert.deepEqual(semanticProjectStatus(published.semanticProjects[0]),{state:'published',label:'已发布'});
  assert.equal(mergePublishedModel(published,model).models.length,2);
  assert.equal(catalog.models.length,1,'prior React state remains unchanged');
  assert.equal(catalog.semanticProjects[0].modelCount,0);
});

test('publishing a new version updates the selected model without increasing the project count',()=>{
  const first=mergePublishedModel(catalog,model),v2={...model,version:2,description:'已修订'};
  const updated=mergePublishedModel(first,v2);
  assert.equal(updated.semanticProjects[0].modelCount,1);
  assert.equal(currentCatalogModel(updated,model),v2);
  assert.equal(mergePublishedModel(updated,model).models.find(m=>m.id===model.id),v2,'late old save cannot regress the published version');
  assert.equal(currentCatalogModel(first,v2),v2,'late old catalog cannot regress an already selected version');
});

test('model search and favorites stay inside the selected project and do not mutate the catalog',()=>{
  const published=mergePublishedModel(catalog,model),view={search:'  客户  ',sort:'asc',filter:'favorites'};
  assert.deepEqual(semanticDirectory(published,project.id,view,[model.id,customer.id]).shown,[model]);
  assert.deepEqual(semanticDirectory(published,project.id,view,[customer.id]).shown,[]);
  assert.deepEqual(semanticDirectory(published,project.id,{...view,search:'missing'},[model.id]).shown,[]);
  assert.equal(semanticDirectory(published,project.id,view,[customer.id]).models.length,1,'an empty filter result is not an empty project');
  assert.deepEqual(published.models,[customer,model]);
  assert.deepEqual(view,{search:'  客户  ',sort:'asc',filter:'favorites'},'stored navigation view stays intact');
});

test('name sorting is natural, deterministic and reversible',()=>{
  const items=[{...model,id:'ten',name:'订单 10'},{...model,id:'two',name:'订单 2'},{...model,id:'one',name:'订单 1'}];
  assert.deepEqual(semanticDirectory({...catalog,models:items},project.id).shown.map(m=>m.id),['one','two','ten']);
  assert.deepEqual(semanticDirectory({...catalog,models:items},project.id,{...emptySemanticView,sort:'desc'}).shown.map(m=>m.id),['ten','two','one']);
  assert.deepEqual(items.map(m=>m.id),['ten','two','one']);
});

test('project search includes descriptions and source names while availability remains explicit',()=>{
  assert.equal(semanticDirectory(catalog,null,{...emptySemanticView,search:'snowFLAKE'}).projects.length,2);
  assert.equal(semanticDirectory(catalog,null,{...emptySemanticView,search:'订单'}).projects[0],project);
  assert.deepEqual(semanticProjectStatus(project),{state:'draft',label:'草稿'});
  assert.deepEqual(semanticProjectStatus({...project,source:null}),{state:'unbound',label:'待绑定'});
  assert.deepEqual(semanticProjectStatus({...project,sourceStatus:'unavailable',modelCount:2}),{state:'unavailable',label:'来源不可用'});
});
