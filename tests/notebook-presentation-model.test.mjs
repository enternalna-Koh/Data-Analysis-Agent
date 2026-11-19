import test from 'node:test';
import assert from 'node:assert/strict';
import {blockPresentation,presentationCollapsed,presentationNotice,chartPresentationMode,savedPresentationNotice} from '../briefer-integration/native-ui/presentation-model.mjs';

const presentation=(role='preparation')=>({role,purpose:'核对销售数据，支持本次分析'});
test('legacy blocks stay unchanged and caveats cannot be folded by a stale preference',()=>{
  assert.equal(blockPresentation({}),null);
  assert.equal(blockPresentation({notebookPresentation:{role:'unexpected',purpose:'x'}}),null);
  assert.equal(presentationCollapsed({}),false);
  for(const role of ['result','caveat'])assert.equal(presentationCollapsed({notebookPresentation:presentation(role),notebookPresentationCollapsed:true}),false);
});
test('technical Markdown defaults fold while a persisted manual expansion survives rereads',()=>{
  for(const role of ['preparation','verification']){
    const attrs={notebookPresentation:presentation(role)};
    assert.equal(presentationCollapsed(attrs),true);
    attrs.notebookPresentationCollapsed=false;
    assert.equal(presentationCollapsed(JSON.parse(JSON.stringify(attrs))),false);
    assert.equal(presentationCollapsed({...attrs,notebookPresentationCollapsed:true}),true);
  }
});
test('technical code follows existing native visibility controls rather than resetting them',()=>{
  const attrs={notebookPresentation:presentation(),isCodeHidden:true,isResultHidden:true};
  assert.equal(presentationCollapsed(attrs,'code'),true);
  for(const opened of [{isCodeHidden:false},{isResultHidden:false}])assert.equal(presentationCollapsed({...attrs,...opened},'code'),false);
  assert.equal(presentationCollapsed({notebookPresentation:presentation()},'code'),false,'missing native flags must not hide existing code');
});
const summary={outputId:'fixed-one',stale:false,completeness:'complete',outputOwnershipHint:'explicit-python'};
const verified={...presentation('result'),question:'销售额是多少？',evidenceOutputIds:['fixed-one']};
const catalog={loaded:true,checking:false,error:'',outputs:[summary]};
test('fresh complete evidence adds no technical banner to finished business results',()=>{
  assert.equal(presentationNotice(verified,catalog),null);
  assert.equal(presentationNotice(presentation(),catalog),null);
});
test('result Markdown without evidence stays visibly unverified while code and chart bindings remain valid',()=>{
  const copied={...verified,evidenceOutputIds:[]};
  assert.equal(presentationNotice(copied,catalog,{requireEvidence:true}).kind,'unknown');
  assert.equal(presentationNotice(presentation('result'),catalog,{requireEvidence:true}).kind,'unknown');
  assert.equal(presentationNotice(copied,catalog),null);
  assert.equal(presentationNotice(presentation('caveat'),catalog,{requireEvidence:true}),null);
});
test('stale, missing, incomplete and unverified evidence never looks current',()=>{
  assert.equal(presentationNotice(verified,{...catalog,outputs:[{...summary,stale:true}]}).kind,'stale');
  for(const patch of [{stale:undefined},{completeness:'truncated'},{truncated:true},{duplicateColumns:true},{outputOwnershipHint:'implicit-python'}])assert.equal(presentationNotice(verified,{...catalog,outputs:[{...summary,...patch}]}).kind,'unknown');
  assert.equal(presentationNotice(verified,{...catalog,outputs:[]}).kind,'unknown');
  assert.equal(presentationNotice({...verified,evidenceOutputIds:['fixed-one','missing']},catalog).kind,'unknown');
});
test('catalog refresh or errors cannot temporarily certify a previous result',()=>{
  assert.equal(presentationNotice(verified,{...catalog,checking:true}).kind,'checking');
  assert.equal(presentationNotice(verified,{...catalog,loaded:false}).kind,'checking');
  const notice=presentationNotice(verified,{...catalog,error:'internal diagnostic'});
  assert.equal(notice.kind,'unknown');assert.ok(!notice.text.includes('internal diagnostic'));
});
test('result charts honor explicit saved edit preference and legacy charts retain their editor',()=>{
  assert.equal(chartPresentationMode(presentation('result'),{mode:'view'},true),'view');
  assert.equal(chartPresentationMode(presentation('result'),{},true),'view');
  assert.equal(chartPresentationMode(presentation('result'),{mode:'edit'},true),'edit');
  assert.equal(chartPresentationMode(presentation('result'),{mode:'edit'},false),'view');
  assert.equal(chartPresentationMode(null,{mode:'view'},true),'edit');
  assert.equal(chartPresentationMode(null,{mode:'view'},true,true),'view');
});
test('saved result warnings reflect the frozen validation, independent of current live outputs',()=>{
  assert.equal(savedPresentationNotice({status:'current',outputs:[{outputId:'saved',status:'current'}]}),null);
  assert.equal(savedPresentationNotice({status:'invalid',outputs:[{outputId:'saved',status:'stale'}]}).kind,'stale');
  for(const status of ['invalid','missing','pending'])assert.equal(savedPresentationNotice({status,outputs:[]}).kind,'unknown');
  assert.equal(savedPresentationNotice({status:'unknown-new-version',outputs:[]}).kind,'unknown');
});
test('saved legacy blocks and non-evidence blocks do not acquire invented current or stale labels',()=>{
  assert.equal(savedPresentationNotice(undefined),null);
  for(const status of ['input-binding','not-required'])assert.equal(savedPresentationNotice({status,outputs:[]}),null);
});
