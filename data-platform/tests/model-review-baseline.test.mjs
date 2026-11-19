import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {loadReviewModelBaseline,reviewBaselineTarget,reviewDiffBaseline} from '../ui/model-review-baseline.mjs';
import {createSharedDataHttp} from '../integration/http.mjs';
import {DataBrowserClient} from '../ui/client.mjs';

const model={id:'mdl_test',version:1,workspaceId:'p_test',semanticProjectId:'smp_test',name:'订单',description:'原始说明',datasetId:'ds_test',datasetVersion:1,dimensions:['状态'],measures:[{name:'订单数',aggregate:'sum',field:'订单数'}]};
const run={status:'published',baseModelRef:{id:model.id,version:1},publishTarget:{modelId:model.id,expectedVersion:1},modelRef:{id:model.id,version:2},yaml:'description: 新说明'};
const args={workspaceId:'p_test',semanticProjectId:'smp_test',run};

test('published model revisions load the immutable old version after catalog advances, including a fresh mount',async()=>{
  const calls=[],api={getModel:async(...value)=>{calls.push(value);return model;}};
  const catalog={models:[{...model,version:2,description:'新说明'}]};
  const first=await loadReviewModelBaseline({...args,api,catalog});
  const reloaded=await loadReviewModelBaseline({...args,api,catalog});
  assert.deepEqual(calls,[['p_test','mdl_test',1],['p_test','mdl_test',1]]);
  assert.equal(first.version,1);
  assert.match(first.yaml,/原始说明/);
  assert.deepEqual(reloaded,first);
  const display=reviewDiffBaseline({run,baseline:reloaded,history:[{yaml:run.yaml},{yaml:'description: 中间候选'}]});
  assert.match(display.label,/正式模型 v1/);
  assert.equal(display.yaml,first.yaml,'formal baseline is preferred to an intermediate candidate');
});

test('an exact catalog version can be reused but another project, workspace or version cannot become the baseline',async()=>{
  const baseline=await loadReviewModelBaseline({...args,catalog:{models:[model]},api:{getModel:()=>assert.fail('exact immutable version already present')}});
  assert.equal(baseline.version,1);
  for(const patch of [{version:2},{workspaceId:'other'},{semanticProjectId:'other'},{id:'other'}])await assert.rejects(loadReviewModelBaseline({...args,catalog:{models:[]},api:{getModel:async()=>({...model,...patch})}}),/不一致/);
});

test('pending or failed historical baseline never masquerades as a new model; dirty drafts still compare to loaded text',()=>{
  assert.equal(reviewDiffBaseline({run}).pending,true);
  const failed=reviewDiffBaseline({run,baselineError:'离线'});
  assert.equal(failed.unavailable,true);
  assert.match(failed.label,/v1.*离线/);
  assert.doesNotMatch(failed.label,/首次创建/);
  assert.deepEqual(reviewDiffBaseline({run,dirty:true,base:'loaded draft'}),{label:'当前编辑相对载入的候选',yaml:'loaded draft'});
  assert.deepEqual(reviewBaselineTarget({...run,baseModelRef:null}),{id:model.id,version:1});
});

test('new models retain candidate history or an explicitly empty creation baseline',()=>{
  const fresh={yaml:'new',publishTarget:{modelId:null,expectedVersion:null}};
  assert.deepEqual(reviewDiffBaseline({run:fresh,history:[{yaml:'new'},{yaml:'old'}]}),{label:'当前候选相对上一份不同内容的候选',yaml:'old'});
  assert.deepEqual(reviewDiffBaseline({run:fresh}),{label:'首次创建：全部为新增定义',yaml:''});
});

async function invoke(handler,url){
  const request=Readable.from([]);request.method='GET';request.url=url;
  let status,body;
  await handler(request,{writeHead:code=>{status=code;},end:text=>{body=JSON.parse(text);}});
  return {status,body};
}

test('authenticated model history proxy keeps workspace and explicit version; deeper paths are not directory reads',async()=>{
  const calls=[];
  const handler=createSharedDataHttp({reject:()=>false,adapter:{getModel:async(...args)=>{calls.push(args);return model;},listModels:()=>assert.fail('model history must not fall through to directory')}});
  const result=await invoke(handler,'/api/analysis/v1/shared/models/mdl_test?workspaceId=p_test&version=1');
  assert.equal(result.status,200);
  assert.deepEqual(calls,[['p_test','mdl_test',1]]);
  assert.equal(result.body.value.description,'原始说明');
  const invalid=await invoke(handler,'/api/analysis/v1/shared/models/mdl_test/unknown?workspaceId=p_test');
  assert.equal(invalid.status,404);
  const denied=await invoke(createSharedDataHttp({reject:()=>403,adapter:{getModel:()=>assert.fail('authorization required')}}),'/api/analysis/v1/shared/models/mdl_test?version=1');
  assert.equal(denied.status,403);
});

test('browser history request is a scoped read of the exact version',async()=>{
  const client=new DataBrowserClient(),calls=[];client.request=async(...args)=>{calls.push(args);return model;};
  assert.equal(await client.getModel('workspace/1','model/1',1),model);
  assert.deepEqual(calls,[['/api/analysis/v1/shared/models/model%2F1?workspaceId=workspace%2F1&version=1']]);
});
