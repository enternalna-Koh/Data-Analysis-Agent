import test from 'node:test';
import assert from 'node:assert/strict';
import {createGwDataAdapter} from '../data-platform/adapters/gw.mjs';
import {connectionSecrets} from '../data-platform/connections/secrets.mjs';
import {analysisSourceAdapter} from '../semantic-modeling/dsh-adapter/analysis-source-adapter.mjs';

test('all four wrappers work over the real frozen GW adapter without network or local credentials',async t=>{
  t.mock.method(connectionSecrets,'key',async()=>Buffer.alloc(32,7));
  const binding={kind:'connection',connectionId:'conn',provider:'postgresql',database:'sales',connectionRevision:3};
  const scope={workspaceId:'p_analysis',semanticProjectId:'smp_analysis',analysisSourceBinding:binding};
  const current={id:'mdl_'+'a'.repeat(32),workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,version:1,datasetId:'ds_current',datasetVersion:1};
  const old={...current,id:'mdl_'+'b'.repeat(32),datasetId:'ds_old'};
  const calls=[];
  const base=createGwDataAdapter({baseUrl:'https://unit-test.invalid',fetcher:async(url,options)=>{
    const path=new URL(url).pathname,body=options.body?JSON.parse(options.body):null;
    calls.push({path,body});let value;
    if(path.endsWith('/semantic-workflow')||path.endsWith('/semantic-agent-workflow'))value={accepted:true,binding:body.analysisSourceBinding};
    else if(path.endsWith(`/models/${current.id}`))value=current;
    else if(path.endsWith(`/models/${old.id}`))value=old;
    else if(path.endsWith('/models'))value=[current,old];
    else if(path.includes('/datasets/')){const datasetId=path.split('/')[5];value={id:datasetId,workspaceId:scope.workspaceId,version:1,source:{connectionId:'conn',database:datasetId==='ds_old'?'old_database':'sales',connectionRevision:3}};}
    else throw Error(`Unexpected adapter route: ${path}`);
    return {ok:true,status:200,json:async()=>({ok:true,value})};
  }});
  assert.equal(Object.isFrozen(base),true);
  const wrapped=analysisSourceAdapter(base,scope);
  assert.equal(Object.getPrototypeOf(wrapped),base);assert.equal(wrapped.getSchema,base.getSchema);
  assert.equal(wrapped.query,base.query);assert.equal(analysisSourceAdapter(base,{}),base);
  for(const name of ['semanticWorkflow','semanticAgentWorkflow','getModel','listModels'])assert.equal(Object.hasOwn(wrapped,name),true);
  const input={workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'status',analysisSourceBinding:{...binding,database:'forged'}};
  assert.deepEqual((await wrapped.semanticWorkflow(input)).binding,binding);
  assert.deepEqual((await wrapped.semanticAgentWorkflow(input,{actor:{role:'semantic-modeler',sessionId:'child',ownerSessionId:'root'}})).binding,binding);
  assert.deepEqual(await wrapped.getModel(scope.workspaceId,current.id,1),current);
  assert.deepEqual(await wrapped.listModels(scope.workspaceId),[current]);
  await assert.rejects(wrapped.getModel(scope.workspaceId,old.id,1),{code:'SEMANTIC_SCOPE_MISMATCH'});
  assert.equal(Object.isFrozen(base),true);assert.equal(calls.filter(c=>c.body).length,2);
});
