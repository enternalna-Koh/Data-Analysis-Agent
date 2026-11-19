import css from './model-workbench.css';
import {modelYaml,readModelYaml,validateModelYaml,formatModelYaml,modelDraftStore} from '../models/yaml.mjs';
import {mountModelEditor} from './model-editor.mjs';
import {createModelDataBrowser} from './model-data-browser.mjs';
import {createModelForm,blankModelForm} from './model-create.mjs';
import createCss from './model-create.css';
import {isModelDraft,reconcileModelEntries,modelEditorContext} from './model-workbench-state.mjs';
import {createSemanticWorkflowPanel} from './semantic-workflow-panel.mjs';
import {createModelReview} from './model-review.mjs';
import reviewCss from './model-review.css';
import {parseDocument} from 'yaml';
import {draftForSource,readSourceDraft,selectFormSource} from './model-source-draft.mjs';
import {createBuilderDraftReview,importBuilderDraft} from './model-builder-draft.mjs';

const filename=entry=>entry?.form?(entry.form.name||'new_model'):`${(entry?.name??entry?.model?.name??'新建模型').replace(/[<>:"/\\|?*]/g,'_')}.yml`;
export function createModelWorkbench(React,Icon,Grid) {
  const {createElement:h,useState,useEffect,useMemo,useRef}=React;
  const ModelDataBrowser=createModelDataBrowser(React,Icon);
  const ModelCreate=createModelForm(React,Icon,Grid);
  const SemanticWorkflowPanel=createSemanticWorkflowPanel(React,Icon);
  const ModelReview=createModelReview(React,Grid);
  const BuilderDraftReview=createBuilderDraftReview(React);
  function Editor({entry,busy,onChange,onSave,onPosition,controller}) {
    const target=useRef(null),latest=useRef({onChange,onSave,onPosition});latest.current={onChange,onSave,onPosition};
    useEffect(()=>{
      const handle=mountModelEditor(target.current,{text:entry.text,onChange:text=>latest.current.onChange(text),onSave:()=>latest.current.onSave(),onPosition:p=>latest.current.onPosition(p)});
      controller.current=handle;return()=>{controller.current=null;handle.dispose();};
    },[entry.key]);
    useEffect(()=>controller.current?.replace(entry.text),[entry.text]);
    useEffect(()=>controller.current?.readOnly(busy),[busy]);
    return h('div',{className:'model-workbench-editor',ref:target});
  }
  return function ModelWorkbench({model,semanticProject,createOnOpen,catalog,projectId,workspaceName,appearance,api,onSaved,onCatalogChanged,onClose,onContext,onQuote,onOpenSession}) {
    const store=useMemo(()=>modelDraftStore(projectId),[projectId]);
    const belongs=draft=>{const id=draft.semanticProjectId??draft.model?.semanticProjectId??catalog.models?.find(m=>m.id===draft.key)?.semanticProjectId;return id===semanticProject.id||!id&&!draft.model&&semanticProject.isDefault;};
    const [initial]=useState(()=>{
      const all=Object.fromEntries((catalog.models??[]).filter(m=>m.semanticProjectId===semanticProject.id).map(m=>{const text=modelYaml(m);return [m.id,{key:m.id,model:m,text,clean:text,semanticProjectId:semanticProject.id}];}));
      for(const draft of store.read())if(belongs(draft))all[draft.key]={...draft,semanticProjectId:semanticProject.id};
      if(createOnOpen){const key=`draft_${crypto.randomUUID()}`;all[key]={key,model:null,text:'',clean:'',form:blankModelForm(),semanticProjectId:semanticProject.id};}
      return all;
    });
    const [entries,setEntries]=useState(initial);
    const [confirmSave,setConfirmSave]=useState(false);
    const [chooseAgentTarget,setChooseAgentTarget]=useState(false),[agentTarget,setAgentTarget]=useState(null);
    const [builderDrafts,setBuilderDrafts]=useState([]),[builderDraft,setBuilderDraft]=useState(null);
    const [runs,setRuns]=useState([]),[selectedRun,setSelectedRun]=useState(null);
    const [liveCatalog,setLiveCatalog]=useState({...catalog,datasets:[],files:[]}),[refreshing,setRefreshing]=useState(false),[syncError,setSyncError]=useState(''),[workflowRefresh,setWorkflowRefresh]=useState(0);
    const [selected,setSelected]=useState(createOnOpen?Object.keys(initial).at(-1):model?.id??Object.keys(initial)[0]),[search,setSearch]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState(''),[storageError,setStorageError]=useState(''),[diagnostic,setDiagnostic]=useState(null),[position,setPosition]=useState({line:1,column:1}),[folded,setFolded]=useState(false),[sidePanel,setSidePanel]=useState('files');
    const editor=useRef(null),schemas=useRef(new Map()),saving=useRef(false),refreshRequest=useRef(0),mounted=useRef(true),entry=entries[selected];
    const dirty=isModelDraft(entry);
    const builderChecked=entry?.builderValidationPassed&&entry.text===entry.builderYaml;
    const currentDiagnostic=entry&&!entry.form&&diagnostic?.key===selected&&diagnostic?.text===entry.text?diagnostic:null;
    const getSchema=(id,version)=>{const key=`${id}:${version}`;if(!schemas.current.has(key))schemas.current.set(key,api.schema(id,version).catch(e=>{schemas.current.delete(key);throw e;}));return schemas.current.get(key);};
    useEffect(()=>{try{const other=Object.fromEntries(store.read().filter(d=>!belongs(d)).map(d=>[d.key,d]));store.write({...other,...entries});setStorageError('');}catch{setStorageError('本地草稿保存失败，请保存模型或复制 YAML 后再离开。');}},[entries,store]);
    useEffect(()=>{if(selectedRun)return;onContext?.(modelEditorContext({projectId,semanticProject,entry}));},[projectId,selected,selectedRun,entry,semanticProject.id,semanticProject.name,onContext]);
    useEffect(()=>()=>onContext?.(null),[onContext]);
    useEffect(()=>{setEntries(all=>reconcileModelEntries(all,catalog.models,semanticProject.id));},[catalog,semanticProject.id]);
    async function refreshModels(manual=false) {
      const request=++refreshRequest.current;if(manual)setRefreshing(true);
      try {
        const value=await api.catalog(projectId,semanticProject.id);
        if(!mounted.current||request!==refreshRequest.current)return;
        setLiveCatalog(value);setEntries(all=>reconcileModelEntries(all,value.models,semanticProject.id));setSelected(prior=>prior??value.models?.find(m=>m.semanticProjectId===semanticProject.id)?.id);setSyncError('');
        if(api.workflow){const workflows=await api.workflow(projectId,semanticProject.id,{action:'status'});if(mounted.current&&request===refreshRequest.current)setRuns(workflows.runs??[]);}
        if(api.builderDrafts){const drafts=await api.builderDrafts(projectId,semanticProject.id);if(mounted.current&&request===refreshRequest.current)setBuilderDrafts(drafts);}
        if(manual){setNotice('已刷新模型；未提交的草稿会保留。');setWorkflowRefresh(n=>n+1);}
        return value;
      }catch(e){if(mounted.current&&request===refreshRequest.current)setSyncError(`模型同步失败：${e.message}`);}
      finally{if(mounted.current&&request===refreshRequest.current)setRefreshing(false);}
    }
    useEffect(()=>{
      mounted.current=true;void refreshModels();
      const timer=setInterval(()=>{if(!document.hidden&&!saving.current)void refreshModels();},5000);
      const focus=()=>{if(!saving.current)void refreshModels();};window.addEventListener('focus',focus);
      return()=>{mounted.current=false;refreshRequest.current++;clearInterval(timer);window.removeEventListener('focus',focus);};
    },[api,projectId,semanticProject.id]);
    useEffect(()=>{
      let stale=false;
      if(!entry||entry.form){setDiagnostic(null);return;}
      const timer=setTimeout(async()=>{let message='';try{if(entry.sourceKind==='remote'){readSourceDraft(entry.text,entry.origin);editor.current?.fields(entry.origin.source.columns);}else{const input=readModelYaml(entry.text,entry.model);let schema=await getSchema(input.datasetId,input.datasetVersion);if(input.sourceSql!==undefined)schema={...schema,columns:(await api.modelRequest(projectId,'source',{...input,limit:1})).columns};editor.current?.fields(schema.columns);validateModelYaml(entry.text,entry.model,schema,projectId);}}catch(e){message=e.message;}if(!stale)setDiagnostic({key:selected,text:entry.text,message});},500);
      return()=>{stale=true;clearTimeout(timer);};
    },[selected,entry?.text]);
    const change=text=>{let name;try{name=parseDocument(text).get('name');}catch{}setEntries(all=>({...all,[selected]:{...all[selected],...(typeof name==='string'?{name}:{}),text,pending:undefined}}));setNotice('');setError('');};
    const select=key=>{setSelectedRun(null);setSelected(key);setPosition({line:1,column:1});setFolded(false);setNotice('');setError('');};
    function inspectRun(id){const run=runs.find(r=>r.id===id);setSelectedRun(id);if(run?.ownerSessionId)onOpenSession?.(run.ownerSessionId);}
    async function save(confirmed=false) {
      if(busy||saving.current||!dirty||!entry||entry.form||entry.sourceKind==='remote')return;
      if(confirmed!==true){setConfirmSave(true);return;}
      saving.current=true;setBusy(true);setError('');setNotice('');
      const own=entry;
      try {
        const input=readModelYaml(own.text,own.model);let schema=await getSchema(input.datasetId,input.datasetVersion);
        if(input.sourceSql!==undefined)schema={...schema,columns:(await api.modelRequest(projectId,'source',{...input,limit:1})).columns};
        const definition=validateModelYaml(own.text,own.model,schema,projectId);
        const pending=own.pending?.text===own.text?own.pending:{text:own.text,operationId:crypto.randomUUID()};
        setEntries(all=>({...all,[own.key]:{...all[own.key],pending}}));
        const saved=await api.modelRequest(projectId,'',{...definition,semanticProjectId:semanticProject.id,id:own.model?.id,expectedVersion:own.model?.version,operationId:pending.operationId});
        const text=own.model?own.text:modelYaml(saved);
        setEntries(all=>{const next={...all};delete next[own.key];next[saved.id]={key:saved.id,model:saved,text,clean:text,semanticProjectId:semanticProject.id};return next;});
        setSelected(saved.id);setConfirmSave(false);onSaved(saved);setNotice(`已发布模型 v${saved.version}`);
      }catch(e){setError(e.message);}finally{saving.current=false;setBusy(false);}
    }
    function create(fromTable) {
      if(busy)return;
      const existing=fromTable&&draftForSource(entries,fromTable);
      if(existing){if(existing.form)setEntries(all=>({...all,[existing.key]:{...all[existing.key],form:selectFormSource(existing.form,fromTable)}}));select(existing.key);setSidePanel('data');return;}
      const key=`draft_${crypto.randomUUID()}`;
      setEntries(all=>({...all,[key]:{key,model:null,text:'',clean:'',form:blankModelForm(fromTable),semanticProjectId:semanticProject.id}}));select(key);if(fromTable)setSidePanel('data');
    }
    async function revert() {
      if(entry.model){
        setBusy(true);setError('');
        try{
          const latest=(await api.catalog(projectId)).models.find(m=>m.id===entry.model.id);
          if(!latest)throw new Error('模型已不可用，草稿仍保留');
          const text=modelYaml(latest);setEntries(all=>({...all,[selected]:{key:selected,model:latest,text,clean:text}}));onSaved(latest);setNotice(`已放弃修改并载入最新版本 v${latest.version}`);
        }catch(e){setError(e.message);}finally{setBusy(false);}
      }
      else {const next=Object.values(entries).find(e=>e.key!==selected);setEntries(all=>{const copy={...all};delete copy[selected];return copy;});select(next?.key);}
    }
    const quote=()=>{try{onQuote?.(modelEditorContext({projectId,semanticProject,entry}));setNotice('已引用到右侧输入框，可补充要求后发送');}catch(e){setError(e.message);}};
    const openPublished=modelId=>{if(liveCatalog.models?.some(m=>m.id===modelId))select(modelId);else void refreshModels(true).then(value=>{if(value?.models.some(m=>m.id===modelId))select(modelId);});};
    function loadBuilderDraft(draft){
      try{const next=importBuilderDraft(entries,draft,semanticProject.id);setEntries(next);select(draft.id);setBuilderDraft(null);onOpenSession?.(draft.ownerSessionId);setNotice('已载入构建草稿；原有编辑保留，发布仍需确认。');}
      catch(e){setBuilderDraft(null);setError(e.message);}
    }
    const modelTargets=Object.values(entries).filter(e=>e.model&&e.model.id!==entry?.model?.id&&(e.semanticProjectId??e.model.semanticProjectId)===semanticProject.id);
    const targetEntry=agentTarget&&entries[agentTarget.id];
    const targetCurrent=targetEntry?.model?.version===agentTarget?.version&&!targetEntry?.remoteVersion;
    function switchAgentTarget(){
      if(!targetCurrent||busy)return;
      select(targetEntry.key);setChooseAgentTarget(false);setSidePanel('files');
      setNotice(`已打开“${targetEntry.model.name}” v${targetEntry.model.version}。原模型草稿已保留；右侧上下文同步后，Agent 可处理当前模型。`);
    }
    return h('section',{className:'model-workbench','data-testid':'model-workbench','aria-label':'模型编辑工作台'},h('style',null,css),h('style',null,createCss),h('style',null,reviewCss),
      h('header',{className:'model-workbench-header'},
        h('button',{'aria-label':'返回模型详情',title:'草稿自动保留在本浏览器',disabled:busy,onClick:()=>onClose(entry?.model)},h(Icon,{name:'back',size:16})),
        h('strong',null,semanticProject.name),h('span',{className:'model-workbench-project'},semanticProject.sourceLabel||workspaceName),
        h('span',{className:'model-workbench-save-state'},busy?'正在处理…':selectedRun?'Agent 工作流':entry?.form?'新建模型':dirty?'草稿 · 未发布':entry?.model?`已发布 · v${entry.model.version}`:'模型工作台'),
        h('button',{'aria-label':'刷新模型与工作流',title:'同步 Agent 保存的版本，保留本地草稿',disabled:busy||refreshing,onClick:()=>void refreshModels(true)},h(Icon,{name:'refresh',size:14})),
        !selectedRun&&entry&&!entry.form&&entry.sourceKind!=='remote'&&h('button',{className:'data-browser-button primary',onClick:()=>save(),disabled:busy||!dirty||!currentDiagnostic||!!currentDiagnostic.message,'aria-label':'发布模型'},'发布')),
      h('div',{className:'model-workbench-body','data-side-panel':sidePanel??'none'},
        h('nav',{className:'model-workbench-rail','aria-label':'工作台侧栏'},...[
          ['files','folder','模型文件'],['data','database','数据浏览器'],['workflow','recent','建模工作流']
        ].map(([id,icon,label])=>h('button',{key:id,'aria-label':`切换${label}`,title:label,'aria-pressed':sidePanel===id,onClick:()=>setSidePanel(value=>value===id?null:id)},h(Icon,{name:icon,size:17})))),
        h('aside',{className:'model-workbench-files','aria-label':'模型文件',hidden:sidePanel!=='files'},
          builderDrafts.length>0&&h('section',{className:'model-workbench-run-list','aria-label':'构建草稿'},h('strong',null,'构建草稿'),...builderDrafts.map(d=>h('button',{key:d.id,onClick:()=>setBuilderDraft(d)},`${d.name} · r${d.revision}`))),
          h('header',null,h('strong',null,'模型文件'),h('button',{'aria-label':'新建模型文件',disabled:busy,onClick:()=>create()},'+'),h('button',{'aria-label':'收起模型文件',onClick:()=>setSidePanel(null)},h(Icon,{name:'collapse',size:14}))),
          h('input',{'aria-label':'搜索模型文件',placeholder:'搜索文件',value:search,onChange:e=>setSearch(e.target.value)}),h('nav',null,...Object.values(entries).filter(e=>filename(e).toLowerCase().includes(search.toLowerCase())).map(e=>h('button',{key:e.key,'aria-current':!selectedRun&&e.key===selected?'page':undefined,disabled:busy,onClick:()=>select(e.key),title:filename(e)},h(Icon,{name:'file',size:14}),h('span',null,filename(e)),isModelDraft(e)&&h('small',{'aria-label':e.form?'尚未创建':!e.model?'新增模型草稿':'模型已修改',title:e.form?'尚未创建':!e.model?'新增 · 未发布':'已修改 · 未发布','data-change':!e.model?'added':'modified'},e.form?'●':!e.model?'A':'M')))),h('section',{className:'model-workbench-run-list','aria-label':'Agent 候选文件'},runs.length>0&&h('strong',null,'Agent 工作流'),...runs.filter(r=>r.candidateName).map(r=>h('button',{key:r.id,'aria-current':selectedRun===r.id?'page':undefined,onClick:()=>inspectRun(r.id)},`${r.candidateName} · r${r.revision}${r.status==='published'?' · 已发布':' · 草稿'}`))),h('footer',null,`${Object.keys(entries).length} 个文件 · ${runs.length} 个工作流`)),
        h(ModelDataBrowser,{catalog:liveCatalog,projectId,semanticProjectId:semanticProject.id,api,busy,hidden:sidePanel!=='data',onCreate:create,modelForSource:source=>draftForSource(entries,source),activeSource:entry?.origin?.source??entry?.form?.source,onCollapse:()=>setSidePanel(null)}),
        h(SemanticWorkflowPanel,{projectId,semanticProject,api,refreshKey:workflowRefresh,hidden:sidePanel!=='workflow',onCollapse:()=>setSidePanel(null),onInspect:inspectRun,onOpenModel:id=>{void refreshModels().then(()=>select(id));},onOpenSession}),
        h('main',{className:'model-workbench-code','aria-label':'模型代码'},
          syncError&&h('div',{className:'model-workbench-diagnostic',role:'status'},syncError),
          entry?.remoteVersion&&h('div',{className:'model-workbench-diagnostic',role:'alert'},`服务端已有 v${entry.remoteVersion}，当前草稿仍基于 v${entry.model.version}。草稿已保留；请先复制需要保留的修改，再使用“放弃当前修改”载入新版本。`),
          storageError&&entry?.form&&h('div',{className:'model-workbench-diagnostic',role:'alert'},storageError),
          selectedRun?h(ModelReview,{key:selectedRun,runId:selectedRun,projectId,semanticProject,api,onQuote,onContext,appearance,catalog:liveCatalog,onOpenPublished:openPublished,onPublished:()=>{onCatalogChanged?.();void refreshModels(true);}}):!entry?h('div',{className:'model-create-empty'},h(Icon,{name:'model',size:64}),h('h3',null,'创建第一个模型'),h('p',null,'从数据表或 SQL 查询开始，为项目配置维度与指标。'),h('button',{className:'data-browser-button',onClick:()=>create()},'创建模型')):h(React.Fragment,null,
          h('div',{className:'model-workbench-tabs'},h('span',null,filename(entry),dirty&&h('small',{'data-change':entry.model?'modified':'added'},entry.form?' •':entry.model?' M':' A')),h('span',{className:'model-workbench-file-version'},entry.model?`基于 v${entry.model.version}`:entry.form?'新建':'草稿 · 未发布'),!entry.form&&h('button',{onClick:()=>{editor.current?.fold(!folded);setFolded(v=>!v);}},folded?'展开定义':'折叠定义'),entry.form&&h('button',{'aria-label':'取消创建模型',disabled:busy,onClick:revert},'×')),
          entry.form?h(ModelCreate,{key:entry.key,form:entry.form,catalog:liveCatalog,projectId,semanticProjectId:semanticProject.id,api,appearance,onBusy:setBusy,onChange:form=>setEntries(all=>({...all,[selected]:{...all[selected],form}})),onCreated:draft=>{const key=entry.key;setEntries(all=>({...all,[key]:{key,model:null,clean:'',semanticProjectId:semanticProject.id,...draft}}));select(key);setNotice('已创建 YAML 草稿，尚未发布。');}}):h(React.Fragment,null,
          h('div',{className:'model-workbench-code-tools'},h('button',{disabled:busy,onClick:()=>{try{if(entry.sourceKind==='remote'){readSourceDraft(entry.text,entry.origin);change(parseDocument(entry.text).toString({lineWidth:100}));}else change(formatModelYaml(entry.text,entry.model));}catch(e){setError(e.message);}}},'格式化'),h('button',{disabled:busy||!dirty,onClick:revert},entry.model?'放弃当前修改':'移除草稿'),onQuote&&h('button',{onClick:quote,disabled:busy},entry.sourceKind==='remote'?'交给 Agent 完善 →':'引用当前模型 →'),modelTargets.length>0&&h('button',{disabled:busy,onClick:()=>{setAgentTarget(null);setChooseAgentTarget(true);}},'切换 Agent 修改目标')),
          h('p',{className:'model-workbench-draft-note','aria-label':'Agent 修改范围'},entry.model?`当前修改目标：${entry.model.name} · v${entry.model.version}。修改其他模型，请先打开目标文件或选择“切换 Agent 修改目标”。`:'Agent 只为当前所选数据创建模型；修改已有模型，请先打开目标文件。'),
          entry.sourceKind==='remote'&&h('p',{className:'model-workbench-draft-note'},builderChecked?`构建草稿 r${entry.builderRevision} 已完成数据检查，证据见左侧「构建草稿」。检查对应保存时的数据；仍待业务审核与发布确认。`:entry.builderYaml?'草稿已有本地修改，保存时的校验证据不再对应当前 YAML。请交给模型助手重新校验。':'字段已导入；粒度、指标与关联仍待验证。完善草稿后由模型助手校验并提交审核，再确认发布。'),
          h(Editor,{key:selected,entry,busy,onChange:change,onSave:save,onPosition:setPosition,controller:editor}),
          (error||storageError||currentDiagnostic?.message)&&h('div',{className:'model-workbench-diagnostic',role:'alert'},error||storageError||currentDiagnostic.message),
          notice&&h('div',{className:'model-workbench-notice',role:'status'},notice),
          h('footer',{className:'model-workbench-status'},h('span',null,`行 ${position.line}，列 ${position.column}`),h('span',null,currentDiagnostic?(currentDiagnostic.message?'校验未通过':builderChecked?'保存时的数据检查通过':entry.sourceKind==='remote'?'草稿字段检查通过 · 数据未验证':'校验通过'):'正在校验…'),h('span',null,'YAML'),dirty&&!storageError&&h('span',null,'本地草稿已保留')))))),
      builderDraft&&h(BuilderDraftReview,{key:`${builderDraft.id}:${builderDraft.revision}`,draft:builderDraft,onClose:()=>setBuilderDraft(null),onLoad:loadBuilderDraft}),
      chooseAgentTarget&&h('dialog',{className:'model-publication-dialog','aria-label':'选择 Agent 修改目标',ref:node=>{if(node&&!node.open)node.showModal();},onCancel:e=>{e.preventDefault();setChooseAgentTarget(false);}},
        h('h2',null,'选择 Agent 修改目标'),h('p',null,'确认后打开所选模型，Agent 的修改范围随当前编辑器切换。原模型未发布的草稿会保留。'),
        h('div',{className:'data-browser-model-form'},h('label',null,'目标模型',h('select',{'aria-label':'Agent 目标模型',value:agentTarget?.id??'',onChange:e=>{const target=entries[e.target.value];setAgentTarget(target?{id:target.key,version:target.model.version}:null);}},h('option',{value:'',disabled:true},'请选择模型'),...modelTargets.map(e=>h('option',{key:e.key,value:e.key},`${e.model.name} · v${e.model.version}${e.remoteVersion?' · 存在新版本':''}`))))),
        targetEntry&&h('p',null,`将打开“${targetEntry.model.name}” v${agentTarget.version}。${isModelDraft(targetEntry)?'该模型也有未发布草稿，Agent 不会覆盖它。':''}`),
        agentTarget&&!targetCurrent&&h('p',{role:'alert'},'目标模型版本已变化，请关闭弹窗，打开该模型核对并载入最新版本后再继续。'),
        h('footer',null,h('button',{className:'data-browser-button',onClick:()=>setChooseAgentTarget(false)},'取消'),h('button',{className:'data-browser-button primary',disabled:busy||!agentTarget||!targetCurrent,onClick:switchAgentTarget},'确认并打开目标模型'))),
      confirmSave&&h('dialog',{className:'model-publication-dialog','aria-label':'确认发布模型',ref:node=>{if(node&&!node.open)node.showModal();},onCancel:e=>{e.preventDefault();if(!busy)setConfirmSave(false);}},
        h('h2',null,'确认发布模型'),h('p',null,entry.model?`将当前草稿发布为 v${entry.model.version+1}，更新模型的当前定义。`:'将当前 YAML 草稿发布为正式模型 v1。'),h('p',null,'数据来源保持所选固定版本。'),h('pre',null,entry.text),error&&h('p',{role:'alert'},error),
        h('footer',null,h('button',{className:'data-browser-button',disabled:busy,onClick:()=>setConfirmSave(false)},'取消'),h('button',{className:'data-browser-button primary',disabled:busy,onClick:()=>save(true)},busy?'发布中…':'确认发布'))));
  };
}
