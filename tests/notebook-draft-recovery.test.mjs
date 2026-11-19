import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import vm from 'node:vm';

const root=resolve(import.meta.dirname,'..');
const {build}=createRequire(resolve(root,'graphic-walker/package.json'))('esbuild');
const drafts=new Map();
const built=await build({entryPoints:[resolve(root,'briefer-integration/native-ui/runtime.ts')],bundle:true,write:false,format:'cjs',platform:'node',plugins:[{name:'browser-boundaries',setup(builder){
  builder.onResolve({filter:/^(yjs|y-protocols\/awareness|dexie|@briefer\/editor|\/api\/briefer\/v1\/assets\/events.js)$/},args=>({path:args.path,namespace:'stub'}));
  builder.onLoad({filter:/.*/,namespace:'stub'},args=>({loader:'js',contents:args.path==='dexie'?`export default class Dexie {version(){return {stores(){}}} table(){return {get:async key=>globalThis.drafts.get(key),delete:async key=>globalThis.drafts.delete(key),put:async value=>globalThis.drafts.set(value.id,value)}}}`:args.path==='yjs'?`export class UndoManager {} export function encodeStateAsUpdate(){throw new Error("Unused boundary")} export function encodeStateVector(){throw new Error("Unused boundary")} export class Doc {blocks=new Map();getMap(){return this.blocks}destroy(){}} export function applyUpdate(doc,bytes){const data=JSON.parse(new TextDecoder().decode(bytes));for(const block of data.blocks??[])doc.blocks.set(block.id,{getAttribute:key=>block[key]})}`:args.path==='@briefer/editor'?`export function isDirty(){return false}; export function setDirty(){}`:args.path==='y-protocols/awareness'?`export class Awareness {}`:`export const notebookEvents={}` }));
}}]});
const module={exports:{}};
vm.runInNewContext(built.outputFiles[0].text,{module,exports:module.exports,drafts,TextDecoder,btoa,atob,Uint8Array,Map,Set,console});
const {Runtime,NativeDocument}=module.exports;
const id='11223344-1122-3344-5566-112233445566',key=`project:${id}`;

test('backup retains the exact local draft and exposes readable cell source',async()=>{
  const draft={id:key,revision:'old',update:btoa(JSON.stringify({blocks:[{id:'sql',type:'sql',title:'Monthly',source:'select 1'}]}))};
  drafts.set(key,draft);
  const runtime=new Runtime({projectId:'project'});
  runtime.activeId=id;runtime.route='/notebook/edit';
  runtime.docs.set(id,{key,draftConflict:true});
  const backup=await runtime.draftBackup(id);
  assert.equal(backup.update,draft.update);
  assert.equal(backup.blocks[0].source,'select 1');
  assert.equal(backup.baseRevision,'old');
  assert.equal(drafts.get(key),draft);
});

test('explicit recovery deletes only the conflicting local draft and reopens server state',async()=>{
  drafts.set(key,{revision:'old'});drafts.set('unrelated',{revision:'keep'});
  const runtime=new Runtime({projectId:'project'});
  runtime.activeId=id;runtime.route='/notebook/edit';
  let destroyed=false,opened=false;
  runtime.docs.set(id,{key,draftConflict:true,running:Promise.resolve(),destroy(){destroyed=true}});
  runtime.error='conflict';
  runtime.open=async target=>{assert.equal(target,id);assert.equal(drafts.has(key),false);assert.equal(runtime.docs.has(id),false);assert.equal(runtime.activeId,'');opened=true};
  runtime.rpc=()=>{throw new Error('Recovery must not write to the server')};
  await runtime.discardDraftAndOpen(id);
  assert.ok(destroyed&&opened);assert.ok(drafts.has('unrelated'));assert.equal(runtime.error,'');
});

test('a rejected optimistic sync freezes retries and preserves the recoverable draft',async()=>{
  const error=Object.assign(new Error('version changed'),{code:'VERSION_CONFLICT'});
  let calls=0;
  const doc={ready:Promise.resolve(),dirty:true,error:null,running:null,sync:async()=>{calls++;throw error}};
  await assert.rejects(NativeDocument.prototype.flush.call(doc),value=>value===error);
  assert.equal(doc.error,error);assert.equal(doc.running,null);assert.equal(doc.dirty,true);
  await assert.rejects(NativeDocument.prototype.flush.call(doc),value=>value===error);
  assert.equal(calls,1);
  assert.equal(Object.getOwnPropertyDescriptor(NativeDocument.prototype,'draftConflict').get.call(doc),true);
});

test('recovery is unavailable for a clean document',async()=>{
  const runtime=new Runtime({projectId:'project'});
  runtime.docs.set(id,{key,draftConflict:false});
  await assert.rejects(runtime.discardDraftAndOpen(id),/没有待处理/);
});
