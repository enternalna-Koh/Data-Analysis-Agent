import test from 'node:test';
import assert from 'node:assert/strict';
import {planNotePosition} from '../integrations/briefer-extensions/local-note-position.js';
import {check,validate,definitions} from '../briefer-integration/contracts/index.mjs';
import {projectNotebookMutation} from '../briefer-integration/dsh-adapter/read-projection.mjs';

const groups = ids => ids.map(id=>({groupId:`group-${id}`,blockIds:[id]}));

test('a late conclusion moves after its calculation without creating another note or rerunning data',()=>{
  const plan=planNotePosition(groups(['source','model','calculation','gw','summary']),{blockId:'summary',afterBlockId:'calculation'},check);
  assert.deepEqual(plan,{groupId:'group-summary',targetIndex:3,changed:true});
});
test('moving a note down uses the native pre-deletion insertion index; its existing position is a no-op',()=>{
  assert.deepEqual(planNotePosition(groups(['summary','calculation','gw']),{blockId:'summary',afterBlockId:'calculation'},check),{groupId:'group-summary',targetIndex:2,changed:true});
  assert.equal(planNotePosition(groups(['calculation','summary','gw']),{blockId:'summary',afterBlockId:'calculation'},check).changed,false);
});
test('unknown, self, duplicated and grouped anchors cannot silently move unrelated cells',()=>{
  const base=groups(['calculation','summary']);
  assert.throws(()=>planNotePosition(base,{blockId:'summary',afterBlockId:'summary'},check),{code:'INVALID_BLOCK_POSITION'});
  for(const patch of [{blockId:'foreign',afterBlockId:'calculation'},{blockId:'summary',afterBlockId:'foreign'}])assert.throws(()=>planNotePosition(base,patch,check),{code:'BLOCK_NOT_FOUND'});
  const args={blockId:'summary',afterBlockId:'calculation'};
  assert.throws(()=>planNotePosition([...base,...groups(['summary'])],args,check),{code:'BLOCK_POSITION_AMBIGUOUS'});
  for(const index of [0,1]){
    const grouped=structuredClone(base);grouped[index].blockIds.push('manual-cell');
    assert.throws(()=>planNotePosition(grouped,args,check),{code:'BLOCK_GROUPED'});
  }
});

test('note moves retain the existing revision/idempotency contract and expose a bounded true receipt',()=>{
  const blockId='11111111-1111-4111-a111-111111111111',afterBlockId='22222222-2222-4222-a222-222222222222';
  const args={documentId:'33333333-3333-4333-a333-333333333333',blockId,afterBlockId,expectedRevision:'a'.repeat(64),operationId:'repair-note-order',presentation:{role:'verification',purpose:'保留当前计算依据'}};
  validate('presentation.write',args);
  assert.ok(definitions.find(value=>value.name==='briefer_set_presentation').parameters.afterBlockId);
  assert.throws(()=>validate('presentation.write',{...args,expectedRevision:undefined}),{code:'REVISION_REQUIRED'});
  assert.throws(()=>validate('presentation.write',{...args,operationId:undefined}),{code:'INVALID_OPERATION'});
  assert.throws(()=>validate('presentation.write',{...args,afterBlockId:blockId}),{code:'INVALID_BLOCK_POSITION'});
  assert.throws(()=>validate('presentation.write',{...args,afterBlockId:'invented'}),{code:'INVALID_ID'});
  const value={documentId:args.documentId,revision:'b'.repeat(64),blockId,blocks:[{id:afterBlockId,language:'python',source:'print(1)'},{id:blockId,language:'markdown',source:'已有结论'}],notePosition:{afterBlockId,moved:true,unneeded:'not copied'}};
  const receipt=projectNotebookMutation(value);
  assert.deepEqual(receipt.notePosition,{afterBlockId,moved:true});
  assert.equal(receipt.blockOffset,1);
  assert.equal(receipt.blocks[0].source,'已有结论');
  assert.equal(receipt.execution,undefined);
});
