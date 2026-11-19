import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptReadonlyCodePresentation} from '../briefer-integration/native-ui/readonly-code-presentation.mjs';

test('readonly expansion only affects presentation; missing prop and editable native visibility stay unchanged',()=>{
  const source=`interface Props {\n  isEditable: boolean\n}\nconst isCodeHidden =\n  props.savedCodeHidden;\nconst isResultHidden =\n  props.savedResultHidden;`;
  const adapted=adaptReadonlyCodePresentation(source);
  assert.match(adapted,/readonlyPresentationExpanded\?: boolean/);
  const renderFlags=new Function('props',adapted.slice(adapted.indexOf('const isCodeHidden'))+'\nreturn {isCodeHidden,isResultHidden};');
  const saved={savedCodeHidden:true,savedResultHidden:true,isEditable:false};
  assert.deepEqual(renderFlags(saved),{isCodeHidden:true,isResultHidden:true});
  assert.deepEqual(renderFlags({...saved,readonlyPresentationExpanded:true}),{isCodeHidden:false,isResultHidden:false});
  assert.deepEqual(renderFlags({...saved,isEditable:true,readonlyPresentationExpanded:true}),{isCodeHidden:true,isResultHidden:true});
  assert.deepEqual(saved,{savedCodeHidden:true,savedResultHidden:true,isEditable:false});
});

test('a changed native component boundary fails the build instead of silently hiding saved details',()=>{
  assert.throws(()=>adaptReadonlyCodePresentation('interface Props {}'),/props boundary/);
  assert.throws(()=>adaptReadonlyCodePresentation('  isEditable: boolean\nconst isCodeHidden =\nfalse'),/isResultHidden/);
});
