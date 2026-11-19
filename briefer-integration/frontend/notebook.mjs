import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { createTable } from '../../packages/table-sdk/index.mjs';
import styles from './notebook.css';

const labels={queued:'排队中',running:'运行中',capturing:'正在保存结果',succeeded:'成功',failed:'失败',cancelling:'正在取消',cancelled:'已取消',interrupted:'已中断'};
const terminal=new Set(['succeeded','failed','cancelled','interrupted']);
const element=(tag,text,attrs={})=>{const el=document.createElement(tag);if(text)el.textContent=text;Object.assign(el,attrs);return el;};
export async function mountNotebook(container,options) {
  const {notebookEvents}=await import('/api/briefer/v1/assets/events.js');
  let disposed=false,documents=[],doc=null,run=null,result=null,table=null,editor=null,selectedId='',busy=false,locked=false,dirty=false,saving=null,suppressed=false,lastReport=Promise.resolve();
  const drafts=new Map(),editors=new Map(),projectId=options.projectId;
  const storageKey=`briefer:draft:${projectId}${options.sessionBound?':'+options.sessionId:''}`;
  let stored;try{stored=JSON.parse(localStorage.getItem(storageKey)||'null');}catch{}
  const raw=async(method,args={})=>{const response=await fetch('/api/briefer/v1/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,args:{...args,projectId}})});const body=await response.json();if(!body.ok){const error=new Error(body.error.message);Object.assign(error,body.error);throw error;}return body.value;};
  const binding=await raw('view.register',{viewId:stored?.viewId,sessionId:options.sessionId,documentId:stored?.documentId});
  const call=(method,args={})=>raw(method,{...args,...binding});
  const host=element('div','',{className:'briefer-host'});host.dataset.brieferHost='true';host.style.height='100%';container.append(host);
  const shadow=host.attachShadow({mode:'open'});shadow.append(element('style',styles));
  const root=element('section','',{className:'notebook'});root.setAttribute('aria-label','Briefer 分析笔记本');shadow.append(root);
  const bar=element('header','',{className:'toolbar'}),select=element('select');select.setAttribute('aria-label','Briefer 笔记本');
  const title=element('input','',{placeholder:'笔记本名称'});title.setAttribute('aria-label','笔记本名称');
  const status=element('span','正在连接…',{className:'status'}),error=element('div','',{className:'error'});error.setAttribute('role','alert');error.hidden=true;
  const buttons=[];
  const button=(text,handler,parent=bar)=>{const b=element('button',text,{type:'button'});b.onclick=()=>void action(handler);parent.append(b);buttons.push(b);return b;};
  bar.append(element('strong','Notebook'));if(!options.sessionBound){bar.append(select);button('新建笔记本',createDocument);}button('保存',flush);const runAll=button('运行全部',()=>execute());const cancel=button('取消运行',cancelRun);bar.append(status);root.append(bar,error);
  const nameBar=element('div','',{className:'namebar'});nameBar.append(title);button('重命名',renameDocument,nameBar);button('+ Python',()=>addBlock('python'),nameBar);button('+ SQL',()=>addBlock('sql'),nameBar);button('+ 说明',()=>addBlock('markdown'),nameBar);root.append(nameBar);
  const inputs=element('div','',{className:'inputs'}),datasets=element('select');datasets.setAttribute('aria-label','导入现有分析数据集');inputs.append(element('span','输入数据'),datasets);button('导入到笔记本',importDataset,inputs);inputs.append(element('span','Excel / CSV / JSON 可在“图表与数据”中导入后选择。',{className:'hint'}));root.append(inputs);
  const body=element('div','',{className:'body'}),blocks=element('div','',{className:'blocks'}),outputs=element('aside','',{className:'outputs'});body.append(blocks,outputs);root.append(body);
  const outputBar=element('div','',{className:'outputbar'}),runSelect=element('select'),frameSelect=element('select');runSelect.setAttribute('aria-label','执行历史');frameSelect.setAttribute('aria-label','结果数据帧');outputBar.append(element('strong','执行结果'),runSelect,frameSelect);outputs.append(outputBar);
  const details=element('div','',{className:'run-details'}),log=element('pre','',{className:'logs'}),tableHost=element('div','',{className:'table'});outputs.append(details,log,tableHost);
  const resultBar=element('div','',{className:'resultbar'});const prev=button('上一页',()=>loadFrame(Math.max(0,(result?.offset||0)-100)),resultBar),next=button('下一页',()=>loadFrame((result?.offset||0)+100),resultBar),resultCount=element('span');resultBar.append(resultCount);const publish=button('交给 GW 可视化',publishResult,resultBar);outputs.append(resultBar);
  function showError(e){if(disposed)return;error.textContent=`${e.code?e.code+'：':''}${e.message||e}`;error.hidden=false;}
  async function action(fn){if(busy||disposed)return;busy=true;error.hidden=true;renderState();try{await fn();}catch(e){showError(e);}finally{busy=false;renderState();}}
  function renderState(){if(disposed)return;status.textContent=locked?'正在同步草稿…':dirty?'有未保存编辑':run&&!terminal.has(run.status)?labels[run.status]:'已保存';for(const b of buttons)b.disabled=busy||locked;for(const view of editors.values())if(view.integrationLocked!==locked){view.integrationLocked=locked;view.dispatch({effects:view.integrationEditable.reconfigure(EditorView.editable.of(!locked))});}select.disabled=busy||locked;runAll.disabled ||= !doc||dirty;cancel.disabled=busy||!run||terminal.has(run.status)||run.status==='capturing';publish.disabled ||= !result||!run||run.status!=='succeeded'||result.truncated||result.duplicateColumns;prev.disabled ||= !result?.offset;next.disabled ||= !result?.hasMore;}
  function saveLocal(){if(!doc)return;if(dirty)localStorage.setItem(storageKey,JSON.stringify({viewId:binding.viewId,documentId:doc.documentId,revision:doc.revision,drafts:[...drafts]}));else localStorage.removeItem(storageKey);}
  function report(){const args={documentId:doc?.documentId??stored?.documentId??null,dirty,displayedRevision:doc?.revision??null};lastReport=lastReport.catch(()=>{}).then(()=>call('view.report',args));return lastReport;}
  function markDraft(block,source){if(suppressed)return;drafts.set(block.id,{...block,source});dirty=true;saveLocal();renderState();void report().catch(showError);}
  async function flush(){
    if(saving)return saving;if(!doc||!dirty)return;
    saving=(async()=>{await lastReport;while(drafts.size){const [id,draft]=drafts.entries().next().value;const priorSource=draft.source;const saved=await call('write',{documentId:doc.documentId,blockId:id,language:draft.language,source:priorSource,title:draft.title,isFileDataSource:draft.isFileDataSource,dataSourceId:draft.dataSourceId??undefined,expectedRevision:doc.revision,operationId:crypto.randomUUID()});doc=saved;if(drafts.get(id)?.source===priorSource)drafts.delete(id);dirty=drafts.size>0;saveLocal();}await report();renderState();})();
    try{await saving;}finally{saving=null;}
  }
  function disposeEditors(){for(const view of editors.values())view.destroy();editors.clear();}
  function renderBlocks(){
    disposeEditors();blocks.replaceChildren();for(let i=buttons.length-1;i>=0;i--)if(!buttons[i].isConnected)buttons.splice(i,1);
    if(!doc){blocks.append(element('div','创建笔记本，然后添加 Python 或 SQL 代码块开始分析。',{className:'empty'}));return;}
    title.value=doc.title;
    for(const block of doc.blocks){
      const card=element('article','',{className:'block'});card.dataset.blockId=block.id;
      const head=element('div','',{className:'block-head'});head.append(element('strong',block.title||`${block.language.toUpperCase()} 块`));
      if(block.language!=='markdown')button('运行此块',()=>execute(block.id),head);card.append(head);
      const target=element('div','',{className:'code'});target.setAttribute('aria-label',`${block.language} 代码 ${block.id}`);card.append(target);blocks.append(card);
      const editable=new Compartment();
      const view=new EditorView({parent:target,root:shadow,state:EditorState.create({doc:drafts.get(block.id)?.source??block.source,extensions:[editable.of(EditorView.editable.of(!locked)),lineNumbers(),history(),highlightActiveLine(),keymap.of([...defaultKeymap,...historyKeymap,indentWithTab]),syntaxHighlighting(defaultHighlightStyle),block.language==='python'?python():block.language==='sql'?sql():[],EditorView.lineWrapping,EditorView.contentAttributes.of({'aria-label':`${block.language} 编辑器`}),EditorView.updateListener.of(update=>{if(update.docChanged)markDraft(block,update.state.doc.toString());})]})});view.integrationEditable=editable;view.integrationLocked=locked;editors.set(block.id,view);
    }
    renderState();
  }
  async function refreshDocuments(){documents=await call('documents');select.replaceChildren(element('option','选择笔记本',{value:''}),...documents.map(d=>element('option',d.title||'未命名笔记本',{value:d.documentId})));select.value=doc?.documentId??'';}
  async function choose(id){if(options.sessionBound&&id!==options.documentId)throw new Error('请从项目导航切换会话');await flush();doc=id?await call('read',{documentId:id}):null;selectedId=id;dirty=false;drafts.clear();run=null;result=null;select.value=id;renderBlocks();await report();if(doc)await refreshRuns();}
  async function createDocument(){await flush();const value=await call('create',{title:`分析笔记本 ${documents.length+1}`,operationId:crypto.randomUUID()});await refreshDocuments();await choose(value.documentId);}
  async function renameDocument(){await flush();if(!doc)return;doc=await call('rename',{documentId:doc.documentId,title:title.value,expectedRevision:doc.revision,operationId:crypto.randomUUID()});await refreshDocuments();await report();}
  async function addBlock(language){await flush();if(!doc)await createDocument();doc=await call('write',{documentId:doc.documentId,language,source:language==='python'?'import pandas as pd\n\nresult = pd.DataFrame({"产线": ["A", "B"], "产量": [100, 200]})\nprint(result)':language==='sql'?'SELECT * FROM result':'在这里记录分析问题、指标口径和结论。',isFileDataSource:language==='sql',expectedRevision:doc.revision,operationId:crypto.randomUUID()});renderBlocks();await report();}
  async function execute(blockId){await flush();if(!doc)return;run=await call('run',{documentId:doc.documentId,blockId,expectedRevision:doc.revision,operationId:crypto.randomUUID()});await refreshRuns(run.runId);}
  async function cancelRun(){if(run){run=await call('cancel',{documentId:doc.documentId,runId:run.runId});renderState();}}
  async function refreshRuns(prefer){if(!doc||disposed)return;const state=await call('state',{documentId:doc.documentId});runSelect.replaceChildren(...state.runs.map(r=>element('option',`${new Date(r.createdAt).toLocaleTimeString()} · ${labels[r.status]??r.status}`,{value:r.runId})));const id=prefer||run?.runId||state.runs[0]?.runId;runSelect.value=id??'';const current=state.runs.find(r=>r.runId===id);const changed=current&&(current.status!==run?.status||current.runId!==run?.runId||!result);run=current||null;details.textContent=run?`${labels[run.status]??run.status} · ${run.error||'结果绑定本次执行的代码版本'}`:'尚未执行';if(run&&terminal.has(run.status)&&changed)await loadResult();renderState();}
  async function loadResult(){const value=await call('result',{documentId:doc.documentId,runId:run.runId});log.textContent=(value.outputs||[]).map(o=>{const r=o.result;if(Array.isArray(r))return r.map(v=>v.text??v.evalue??(v.type==='display_data'?'[图形输出，请在原始结果中查看]':JSON.stringify(v))).join('\n');if(r?.type==='success')return '';return r?JSON.stringify(r,null,2):'';}).filter(Boolean).join('\n');if(value.error)log.textContent+='\n'+value.error;frameSelect.replaceChildren(...value.dataframes.map(f=>element('option',`${f.name} · ${f.rowCount} 行${f.truncated?'（快照截断）':''}`,{value:f.name})));result=null;table?.dispose();table=null;tableHost.replaceChildren();if(value.dataframes.length)await loadFrame(0);else renderState();}
  async function loadFrame(offset){if(!run||!frameSelect.value)return;result=await call('result',{documentId:doc.documentId,runId:run.runId,dataframeName:frameSelect.value,offset,limit:100});const snapshot={id:`${run.runId}:${result.name}`,columns:result.columns.map(c=>({key:c.key,label:c.key})),rows:result.rows,label:`${result.name} 执行结果`,scopeLabel:'本次运行快照',theme:document.body.hasAttribute('data-ds-dark-theme')?'dark':'light'};if(table)table.update(snapshot);else table=createTable(tableHost,snapshot);resultCount.textContent=`${result.rowCount} 行 · 当前 ${result.offset+1}–${result.offset+result.rows.length}${result.truncated?' · 快照已截断':''}`;renderState();}
  async function publishResult(){if(!result)return;const value=await call('publish',{documentId:doc.documentId,runId:run.runId,dataframeName:result.name,name:`${doc.title} · ${result.name}`,operationId:crypto.randomUUID()});await options.onPublish?.(value);}
  let availableDatasets=[];
  async function refreshDatasets(){const response=await fetch('/api/analysis/v1/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method:'datasets',args:{projectId}})});const body=await response.json();if(!body.ok)return;availableDatasets=body.value;datasets.replaceChildren(element('option','选择已有数据集',{value:''}),...availableDatasets.map(d=>element('option',`${d.name} · ${d.rowCount} 行`,{value:d.id})));}
  async function importDataset(){await flush();const dataset=availableDatasets.find(d=>d.id===datasets.value);if(!dataset)throw new Error('请先选择数据集');if(!doc)await createDocument();doc=await call('import_dataset',{documentId:doc.documentId,datasetId:dataset.id,datasetVersion:dataset.datasetVersion,expectedRevision:doc.revision,operationId:crypto.randomUUID()});renderBlocks();await report();}
  select.onchange=()=>{const id=select.value;void action(()=>choose(id));};runSelect.onchange=()=>void action(()=>refreshRuns(runSelect.value));frameSelect.onchange=()=>void action(()=>loadFrame(0));
  const stopEvents=notebookEvents.subscribe(e=>{
    if(e.type==='connected'){
      locked=!!e.barriers?.some(b=>b.viewIds.includes(binding.viewId));renderState();
      if(doc&&!dirty&&!saving&&!busy)void call('read',{documentId:doc.documentId}).then(next=>{if(!dirty&&!saving){doc=next;renderBlocks();void report().catch(showError);}}).catch(showError);
    }
    if(e.projectId!==projectId)return;
    if(e.type==='prepare'&&e.viewIds.includes(binding.viewId)){locked=true;renderState();void (async()=>{try{await flush();await report();await call('view.ack',{barrierId:e.barrierId,ok:true});}catch(error){showError(error);await call('view.ack',{barrierId:e.barrierId,ok:false,message:error.message});}})().catch(showError);}
    if(e.type==='release'){locked=false;renderState();}
    if(e.type==='changed'&&e.documentId===doc?.documentId&&!dirty&&!saving&&!busy){void call('read',{documentId:doc.documentId}).then(next=>{if(!dirty&&!saving&&next.revision!==doc?.revision){doc=next;renderBlocks();void report().catch(showError);}}).catch(showError);}
  });
  const leaving=e=>{if(dirty){e.preventDefault();e.returnValue='';}};window.addEventListener('beforeunload',leaving);
  busy=true;renderState();
  try {
  await refreshDocuments();await refreshDatasets();
  const initial=options.documentId||stored?.documentId||documents[0]?.documentId;
  if(initial&&documents.some(d=>d.documentId===initial)){if(stored?.documentId===initial&&stored.drafts?.length){doc=await call('read',{documentId:initial});select.value=initial;for(const [id,value] of stored.drafts)drafts.set(id,value);dirty=true;if(stored.revision!==doc.revision)showError(new Error('恢复的本地草稿基于旧版本；请核对内容后保存。'));doc.revision=stored.revision;renderBlocks();saveLocal();await report();await refreshRuns();}else await choose(initial);}
  else {renderBlocks();await report();}
  } catch(e) {stopEvents();window.removeEventListener('beforeunload',leaving);disposeEditors();table?.dispose();host.remove();await call('view.close').catch(()=>{});throw e;}
  busy=false;renderState();
  let polling=false;const poll=setInterval(()=>{if(disposed||polling)return;polling=true;void report().then(()=>refreshRuns()).catch(showError).finally(()=>{polling=false;});},2500);
  return {
    flush,
    async open(value){if(value.documentId&&value.documentId!==doc?.documentId)await choose(value.documentId);await refreshDatasets();},
    dispose(){if(disposed)return;disposed=true;clearInterval(poll);stopEvents();window.removeEventListener('beforeunload',leaving);disposeEditors();table?.dispose();void lastReport.catch(()=>{}).then(()=>call('view.close')).catch(()=>{});host.remove();},
  };
}
