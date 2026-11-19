import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DataRepository } from '../service/repository.mjs';
import { readProjectFile } from '../service/file-content.mjs';
import { createGwDataAdapter } from '../adapters/gw.mjs';
import { createBrieferDataAdapter } from '../adapters/briefer.mjs';

test('file content checks project ownership before storage access and rejects changed bytes', async()=>{
  let reads=0;
  const bytes=Buffer.from('id,value\n1,91'),sha256=createHash('sha256').update(bytes).digest('hex');
  const file={id:'f',workspaceId:'p',filename:'表.csv',storageKey:'private',sizeBytes:bytes.length,sha256};
  const repository={file:async(project,id)=>{if(project!=='p'||id!=='f')throw Object.assign(new Error('no file'),{code:'FILE_NOT_FOUND'});return file;}};
  const storage={get:async()=>{reads++;return bytes;}};
  await assert.rejects(readProjectFile(repository,storage,'other','f'),{code:'FILE_NOT_FOUND'});
  assert.equal(reads,0);
  assert.deepEqual((await readProjectFile(repository,storage,'p','f')).bytes,bytes);
  await assert.rejects(readProjectFile(repository,{get:async()=>Buffer.from('different')},'p','f'),{code:'FILE_INTEGRITY_FAILED'});
});

test('project file repository binds workspace and file IDs in the same query', async()=>{
  let observed;
  const repository=new DataRepository({pool:{query:async(sql,params)=>{observed={sql,params};return {rows:[]};}}});
  await assert.rejects(repository.file('current','someone-elses-file'),{code:'FILE_NOT_FOUND'});
  assert.deepEqual(observed.params,['current','someone-elses-file']);
  assert.match(observed.sql,/f\.workspace_id=\$1 and f\.id=\$2/);
});

test('duplicate uploads reuse their project original inside a transaction without another insert', async()=>{
  const calls=[];
  const client={query:async(sql,params)=>{calls.push({sql,params});return {rows:sql.includes('where f.workspace_id=$1')?[{fileId:'original',workspaceId:'p',filename:'same.xlsx',version:1,sha256:'hash',sizeBytes:'123'}]:[]};},release(){calls.push({sql:'release'});}};
  const repository=new DataRepository({pool:{connect:async()=>client}});
  const result=await repository.registerFile({workspaceId:'p',filename:'same.xlsx',sha256:'hash',sizeBytes:123,storageKey:'unused'});
  assert.equal(result.fileId,'original'); assert.equal(result.idempotent,true); assert.equal(result.sizeBytes,123);
  assert.equal(calls.some(call=>call.sql.startsWith('insert')),false);
  assert.deepEqual(calls.find(call=>call.sql.includes('pg_advisory')).params,[JSON.stringify(['p','same.xlsx','hash'])]);
  assert.deepEqual(calls.slice(-2).map(call=>call.sql),['commit','release']);
});

test('both notebook and analysis adapters preserve Unicode names and raw bytes', async()=>{
  for(const factory of [createGwDataAdapter,createBrieferDataAdapter]){
    const filename='聊天 (1).xlsx', bytes=Buffer.from([0x50,0x4b,0,255]); let uploaded;
    const adapter=factory({baseUrl:'http://local',fetcher:async(url,options)=>{
      if(options?.method==='POST'){uploaded={url,options};return new Response(JSON.stringify({ok:true,value:{fileId:'file_one'}}),{headers:{'content-type':'application/json'}});}
      assert.equal(url,'http://local/api/data/v1/workspaces/project%20one/files/file_one/content');
      return new Response(bytes,{headers:{'x-file-name':encodeURIComponent(filename),'x-file-sha256':'abc','x-file-version':'1'}});
    }});
    await adapter.uploadFile('project one',filename,bytes);
    assert.equal(uploaded.options.headers['x-file-name'],encodeURIComponent(filename));
    assert.equal(uploaded.options.headers['x-file-name-encoding'],'uri');
    const read=await adapter.readFile('project one','file_one');
    assert.equal(read.file.filename,filename); assert.deepEqual(read.bytes,bytes);
  }
});
