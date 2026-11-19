import {parseDocument} from 'yaml';
import {mountModelEditor} from './model-editor.mjs';
import {workflowYaml} from '../semantic/yaml.mjs';
import {reviewBaselineTarget,loadReviewModelBaseline,reviewDiffBaseline} from './model-review-baseline.mjs';

export function lineDiff(before='',after=''){
  const a=before.split('\n'),b=after.split('\n');let start=0,end=0;
  while(start<a.length&&start<b.length&&a[start]===b[start])start++;
  while(end<a.length-start&&end<b.length-start&&a[a.length-1-end]===b[b.length-1-end])end++;
  return [...a.slice(Math.max(0,start-2),start).map(text=>({kind:'same',text})),...a.slice(start,a.length-end).map(text=>({kind:'remove',text})),...b.slice(start,b.length-end).map(text=>({kind:'add',text})),...b.slice(b.length-end,b.length-end+2).map(text=>({kind:'same',text}))];
}
export function createModelReview(React,Grid){
  const {createElement:h,useState,useEffect,useRef}=React;
  function YamlEditor({text,onChange,columns,readOnly}){
    const node=useRef(null),editor=useRef(null),latest=useRef(onChange);latest.current=onChange;
    useEffect(()=>{editor.current=mountModelEditor(node.current,{text,onChange:t=>latest.current(t),onSave:()=>{}});return()=>editor.current.dispose();},[]);
    useEffect(()=>editor.current?.replace(text),[text]);
    useEffect(()=>editor.current?.fields(columns),[columns]);
    useEffect(()=>editor.current?.readOnly(!!readOnly),[readOnly]);
    return h('div',{ref:node,className:'model-review-editor'});
  }
  return function ModelReview({runId,projectId,semanticProject,api,onQuote,onContext,onPublished,onOpenPublished,appearance,catalog}){
    const [run,setRun]=useState(null),[history,setHistory]=useState([]),[tab,setTab]=useState('yaml'),[text,setText]=useState(''),[base,setBase]=useState(''),[error,setError]=useState(''),[publication,setPublication]=useState(null),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
    const [panel,setPanel]=useState(null);
    const [baseline,setBaseline]=useState(null),[baselineError,setBaselineError]=useState(''),[baselineRetry,setBaselineRetry]=useState(0);
    const baselineTarget=reviewBaselineTarget(run);
    useEffect(()=>{let cancelled=false;setBaseline(null);setBaselineError('');if(baselineTarget)void loadReviewModelBaseline({api,workspaceId:projectId,semanticProjectId:semanticProject.id,run,catalog}).then(value=>{if(!cancelled)setBaseline(value);}).catch(error=>{if(!cancelled)setBaselineError(error.message);});return()=>{cancelled=true;};},[api,projectId,semanticProject.id,baselineTarget?.id,baselineTarget?.version,baselineRetry]);
    const published=run?.status==='published',publishedModelId=run?.modelRef?.id??run?.modelRef?.modelId;
    const draftKey=`semantic-candidate-draft:${projectId}:${runId}`;
    const local=useRef({dirty:false,runId});local.current.text=text;
    const [loaded,setLoaded]=useState(false),[lint,setLint]=useState(null);
    useEffect(()=>{try{const saved=JSON.parse(localStorage.getItem(draftKey)||'null');if(saved&&typeof saved.text==='string'&&saved.text.length<=100000&&typeof saved.base==='string'){setText(saved.text);setBase(saved.base);local.current.dirty=saved.text!==saved.base;}}catch{setError('无法读取本地候选编辑草稿。');}finally{setLoaded(true);}},[draftKey]);
    useEffect(()=>{if(!loaded)return;try{if(text!==base)localStorage.setItem(draftKey,JSON.stringify({text,base}));else localStorage.removeItem(draftKey);}catch{setError('本地草稿保存失败，请复制 YAML 后再离开。');}},[loaded,draftKey,text,base]);
    useEffect(()=>{let cancelled=false,reading=false;
      async function read(){if(reading)return;reading=true;try{const value=await api.workflow(projectId,semanticProject.id,{action:'status',runId});if(cancelled)return;setRun(prior=>!prior||prior.revision<=value.revision?value:prior);const yaml=value.yaml??workflowYaml(value);if(!local.current.dirty){setText(yaml);setBase(yaml);}const versions=await api.workflow(projectId,semanticProject.id,{action:'history',runId});if(!cancelled)setHistory(versions);}catch(e){if(!cancelled)setError(e.message);}finally{reading=false;}}
      void read();const timer=setInterval(()=>{if(!document.hidden)void read();},4000);return()=>{cancelled=true;clearInterval(timer);};
    },[runId,projectId,semanticProject.id,api]);
    const change=value=>{setText(value);local.current.dirty=value!==base;setNotice('');setLint(null);};
    let syntax='';try{const doc=parseDocument(text,{uniqueKeys:true});if(doc.errors.length)syntax=doc.errors[0].message;}catch(e){syntax=e.message;}
    const latestYaml=run?.yaml??'',dirty=text!==base,remoteChanged=base!==latestYaml;
    useEffect(()=>{if(!run||!loaded)return;onContext?.({projectId,workspaceId:projectId,semanticProjectId:semanticProject.id,semanticProjectName:semanticProject.name,name:run.candidate?.name,workflowRunId:run.id,workflowRevision:run.revision,modelId:run.publishTarget?.modelId??null,expectedVersion:run.publishTarget?.expectedVersion??null,draftId:run.id,editorMode:'yaml',text,dirty});},[run?.revision,text,dirty,loaded,onContext]);
    const columns=(catalog?.remote?.catalog?.schemas??[]).flatMap(s=>s.tables.flatMap(t=>t.columns));
    async function checkDraft(){setBusy(true);setError('');try{const checkedText=text;const result=await api.workflow(projectId,semanticProject.id,{action:'lint',runId,yaml:text});if(local.current.text===checkedText)setLint(result);}catch(e){setError(e.message);}finally{setBusy(false);}}
    const diffBase=reviewDiffBaseline({run,history,dirty,base,baseline,baselineError});
    const evidence=run?.evidence??[],grouped=evidence.findLast(e=>e.id==='grouped'||e.id==='model_edit_sql');
    const ready=run?.status!=='published'&&run?.validation?.passed&&run?.review?.decision==='passed';
    async function prepare(){setBusy(true);setError('');try{const value=await api.publication({action:'prepare',sessionId:run.ownerSessionId,workspaceId:projectId,semanticProjectId:semanticProject.id,runId});setPublication({...value,operationId:crypto.randomUUID()});}catch(e){setError(e.message);}finally{setBusy(false);}}
    async function publish(){setBusy(true);setError('');try{const value=await api.publication({action:'confirm',confirmed:true,sessionId:run.ownerSessionId,workspaceId:projectId,semanticProjectId:semanticProject.id,runId,expectedRevision:publication.run.revision,confirmation:publication.confirmation,contextToken:publication.contextToken,operationId:publication.operationId});setRun(value);setPublication(null);setNotice(`已发布 ${value.modelRef.name} v${value.modelRef.version}`);onPublished?.(value.modelRef);}catch(e){setError(e.message);}finally{setBusy(false);}}
    return h('section',{className:'model-review','aria-label':'候选模型审阅'},
      h('header',null,h('strong',null,run?.candidate?.name??'读取候选模型…'),h('span',null,`${published?'已发布':'候选'} · r${run?.revision??'…'}`),published?h('button',{className:'data-browser-button',disabled:!publishedModelId||!onOpenPublished,onClick:()=>onOpenPublished(publishedModelId)},'打开正式模型'):h('button',{className:'data-browser-button',disabled:busy||!ready||dirty,onClick:prepare},'检查并发布')),
      h('p',{className:'model-review-note'},run?.status==='published'?`已发布 v${run.modelRef?.version}；当前任务已固定。`:'候选已保存到服务端，正式模型尚未更新。验证与审核通过后，仍需用户确认发布。'),
      run&&h('p',{className:'model-review-note'},`数据校验：${run.validation?.passed?`${run.validation.checksPassed}/${run.validation.checksTotal} 通过`:run.status==='validating'?'执行中':'尚未通过'} · 独立审核：${run.review?.decision==='passed'?'通过':run.review?.decision==='changes_requested'?'需要修订':'待审核'}`),run?.error&&h('p',{role:'alert'},run.error.message),error&&h('p',{role:'alert',className:'model-workbench-diagnostic'},error),notice&&h('p',{role:'status'},notice),
      remoteChanged&&dirty&&h('p',{role:'alert'},'Agent 已更新候选；你的编辑草稿已保留。请核对差异后再交给 Agent 修订。'),
      h('nav',{className:'model-review-tabs','aria-label':'候选视图'},...['yaml','diff'].map((id,i)=>h('button',{key:id,'aria-pressed':tab===id,onClick:()=>setTab(id)},['YAML','变更 Diff'][i]))),
      h('div',{className:'model-review-main'},
      tab==='yaml'&&h(React.Fragment,null,h(YamlEditor,{text,onChange:change,columns,readOnly:published}),syntax&&h('p',{role:'alert',className:'model-workbench-diagnostic'},syntax),
        lint&&h('p',{role:lint.valid?'status':'alert',className:lint.valid?'model-workbench-notice':'model-workbench-diagnostic'},lint.message),published?h('p',{className:'model-review-note'},'发布记录只读。如需修改，请打开正式模型，创建新版本。'):h('div',{className:'model-review-actions'},h('button',{className:'data-browser-button',disabled:busy||!!syntax||!text,onClick:checkDraft},'校验草稿'),h('button',{className:'data-browser-button',disabled:!run?.candidate||!onQuote,onClick:()=>{onQuote({projectId,semanticProjectId:semanticProject.id,semanticProjectName:semanticProject.name,workflowRunId:run.id,workflowRevision:run.revision,modelId:run.publishTarget?.modelId,expectedVersion:run.publishTarget?.expectedVersion,editorMode:'yaml',text,dirty:true});setNotice('候选 YAML 已引用到 Agent 输入框，补充修改要求后发送。');}},'引用候选 YAML → Agent 修订'),dirty&&h('button',{className:'data-browser-button',onClick:()=>{setText(latestYaml);setBase(latestYaml);local.current.dirty=false;setLint(null);try{localStorage.removeItem(draftKey);}catch{setError('本地草稿清理失败。');}}},'恢复服务端草稿'))),
      tab==='diff'&&h('div',{className:'model-review-diff-view'},h('p',{role:diffBase.unavailable?'alert':diffBase.pending?'status':undefined},diffBase.label),diffBase.unavailable&&h('button',{className:'data-browser-button',onClick:()=>setBaselineRetry(n=>n+1)},'重试读取基线'),!diffBase.pending&&!diffBase.unavailable&&h('pre',{className:'model-review-diff'},lineDiff(diffBase.yaml,text).map((line,i)=>h('div',{key:i,'data-kind':line.kind},`${line.kind==='add'?'+':line.kind==='remove'?'-':' '} ${line.text}`)))),
      ),
      h('section',{className:'model-review-panel','aria-label':'模型辅助信息'},
        h('nav',{className:'model-review-panel-tabs','aria-label':'辅助信息'},...['sql','preview','relations','history'].map((id,i)=>h('button',{key:id,'aria-expanded':panel===id,onClick:()=>setPanel(value=>value===id?null:id)},['编译 SQL','数据预览','关联与验证','历史版本'][i])),panel&&h('button',{'aria-label':'收起辅助面板',onClick:()=>setPanel(null)},'收起')),
      panel==='sql'&&h('div',{className:'model-review-scroll'},dirty&&h('p',null,'以下 SQL 对应已保存候选，当前编辑尚未应用。'),run?.sql?h('pre',null,run.sql.groupedSql):h('p',null,'固定来源模型的执行 SQL 在验证证据中。'),...evidence.map(e=>h('details',{key:e.id},h('summary',null,`${e.status} · ${e.label}`),h('pre',null,e.sql)))),
      panel==='preview'&&h('div',{className:'model-review-scroll'},dirty&&h('p',null,'以下数据对应已保存候选，当前编辑尚未应用。'),grouped?h(React.Fragment,null,h('p',null,`验证时的预览 ${grouped.rows.length} 行 / 查询结果 ${grouped.rowCount} 行。证据保留最多 5 行；完整性以验证结论为准。`),h(Grid,{snapshot:{label:'候选模型验证预览',columns:grouped.columns.map(c=>({key:c.name,label:c.name})),rows:grouped.rows,theme:appearance}})):h('p',null,'尚无真实查询结果，请先让 Agent 验证候选。')),
      panel==='relations'&&h('div',{className:'model-review-scroll'},h('h3',null,'关联与粒度'),h('p',null,`事实粒度：${run?.candidate?.grain?.join('、')??'固定数据版本'}`),...(run?.candidate?.joins??[]).map((j,i)=>h('p',{key:i},`${j.left.table}.${j.left.column} → ${j.relation.schema}.${j.relation.table}.${j.rightColumn} · ${j.cardinality} · LEFT JOIN`)),h('p',null,'关联候选不能代替基数证据；检查右键重复、空值、未匹配事实行及关联前后指标。'),...evidence.map(e=>h('details',{key:e.id},h('summary',null,`${e.status} · ${e.label}`),h('pre',null,JSON.stringify(e.rows,null,2)),e.error&&h('p',{role:'alert'},e.error.message))),h('pre',null,JSON.stringify(run?.validation??{status:'尚未验证'},null,2))),
      panel==='history'&&h('div',{className:'model-review-scroll'},h('p',null,'最近 30 次不可变工作流记录。展开查看当时的 YAML。'),...history.map(v=>h('details',{key:v.revision},h('summary',null,`r${v.revision} · ${v.status} · ${v.updatedAt}`),h('pre',null,v.yaml)))),
      ),
      publication&&h('dialog',{className:'model-publication-dialog','aria-label':'确认模型发布',ref:node=>{if(node&&!node.open)node.showModal();},onCancel:e=>{e.preventDefault();if(!busy)setPublication(null);}},
        h('h2',null,'确认发布此模型'),h('p',null,`${publication.run.candidate.name} · r${publication.run.revision} · ${publication.targetVersion?`更新 v${publication.targetVersion} → v${publication.targetVersion+1}`:'新建正式模型 v1'}`),h('p',null,`校验 ${publication.run.validation.checksPassed}/${publication.run.validation.checksTotal} · 独立审核通过`),h('p',null,publication.run.kind==='remote'?'发布完整聚合快照，不是实时远端模型；不会写入 Snowflake。':'发布固定数据版本上的模型定义。'),h('details',{open:true},h('summary',null,'本次发布的完整定义'),h('pre',null,publication.run.yaml)),publication.beforeYaml&&h('details',null,h('summary',null,'当前正式版本'),h('pre',null,publication.beforeYaml)),error&&h('p',{role:'alert'},error),h('footer',null,h('button',{className:'data-browser-button',disabled:busy,onClick:()=>setPublication(null)},'取消'),h('button',{className:'data-browser-button primary',disabled:busy,onClick:publish},busy?'发布中…':'确认发布'))));
  };
}
