import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {upsertOrReadExact,readOrCreateDataWorkspace} from '../integrations/briefer-extensions/local-project-initialization.js';

test('an ordinary upsert returns its row without an extra database lookup',async()=>{
  const row={id:'expected'},args={where:{id:row.id},create:row,update:{}};
  assert.equal(await upsertOrReadExact({upsert:async actual=>{assert.equal(actual,args);return row},findUnique:()=>assert.fail('unexpected read')},args),row);
});
for(const where of [{id:'local-user'},{id:'workspace-a'},{userId_workspaceId:{userId:'local-user',workspaceId:'workspace-a'}}]){
  test(`concurrent initialization recovers only the exact identity ${JSON.stringify(where)}`,async()=>{
    const rows=new Map(),key=JSON.stringify(where),collision=Object.assign(new Error('duplicate identity'),{code:'P2002'});
    const model={upsert:async()=>{const existing=rows.get(key);if(existing)return existing;await new Promise(resolve=>setImmediate(resolve));if(rows.has(key))throw collision;const row={id:key,role:'existing-role'};rows.set(key,row);return row},findUnique:async args=>{assert.deepEqual(args,{where});return rows.get(key)}};
    const result=await Promise.all(Array.from({length:20},()=>upsertOrReadExact(model,{where,create:{},update:{}})));
    assert.equal(rows.size,1);assert.ok(result.every(row=>row===result[0]));assert.equal(result[0].role,'existing-role');
  });
}
test('another unique-field conflict is not accepted when the requested row is absent',async()=>{
  const error=Object.assign(new Error('email belongs to a different user'),{code:'P2002'});
  await assert.rejects(upsertOrReadExact({upsert:async()=>{throw error},findUnique:async args=>{assert.deepEqual(args,{where:{id:'requested-user'}});return null}},{where:{id:'requested-user'},create:{email:'occupied@example.invalid'},update:{}}),e=>e===error);
});
test('non-unique database failures and failed conflict lookups are propagated',async()=>{
  const connectionError=Object.assign(new Error('connection unavailable'),{code:'P1001'});
  await assert.rejects(upsertOrReadExact({upsert:async()=>{throw connectionError},findUnique:()=>assert.fail('must not swallow database failure')},{}),e=>e===connectionError);
  await assert.rejects(upsertOrReadExact({upsert:async()=>{throw Object.assign(new Error(),{code:'P2002'})},findUnique:async()=>{throw connectionError}},{where:{id:'x'}}),e=>e===connectionError);
});
async function temporary(t){const folder=await mkdtemp(join(tmpdir(),'dsh-agent-project-init-'));t.after(async()=>{assert.ok(resolve(folder).startsWith(resolve(tmpdir())+sep+'dsh-agent-project-init-'));await rm(folder,{recursive:true,force:true})});return folder}
test('concurrent metadata initialization never exposes partial JSON',async t=>{
  const folder=await temporary(t),path=join(folder,'workspace','data-workspace.json');
  const rows=await Promise.all(Array.from({length:40},()=>readOrCreateDataWorkspace(path,'p_same')));
  assert.ok(rows.every(row=>row.dataWorkspaceId==='p_same'));assert.deepEqual(JSON.parse(await readFile(path,'utf8')),{dataWorkspaceId:'p_same'});
  assert.deepEqual(await readdir(join(folder,'workspace')),['data-workspace.json']);
});
test('competing data workspace bindings preserve one complete winner, never overwrite it',async t=>{
  const folder=await temporary(t),path=join(folder,'data-workspace.json'),requested=Array.from({length:30},(_,i)=>`p_scope_${i}`);
  const rows=await Promise.all(requested.map(id=>readOrCreateDataWorkspace(path,id))),winner=JSON.parse(await readFile(path,'utf8'));
  assert.ok(requested.includes(winner.dataWorkspaceId));assert.ok(rows.every(row=>row.dataWorkspaceId===winner.dataWorkspaceId));
  assert.deepEqual(await readOrCreateDataWorkspace(path,'p_other'),winner);
});
test('invalid existing metadata fails without silently rebinding a workspace',async t=>{
  const folder=await temporary(t),path=join(folder,'data-workspace.json');await writeFile(path,'{');
  await assert.rejects(readOrCreateDataWorkspace(path,'p_new'),SyntaxError);assert.equal(await readFile(path,'utf8'),'{');
});
