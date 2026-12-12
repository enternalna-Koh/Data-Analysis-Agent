import styles from './workspace.css';
import {createDshNavigation,analysisSessionOwner} from './navigation.mjs';
export {analysisSessionOwner};
import {createNotebookSurface} from '../../briefer-integration/frontend/surface.mjs';
import {createDataBrowser} from '../../data-platform/ui/browser.mjs';
import {createDataSources} from '../../data-platform/ui/data-sources.mjs';
import {quoteModelInConversation} from './model-assistant.mjs';
import {createModelContextBridge} from './model-context-bridge.mjs';
import {createNotebookManager,notebookManagementEntries} from './notebook-manager.mjs';
import {createModelApiModal} from './model-api-modal.mjs';
import {createTabNavigation,readNotebookDestination,notebookUrl,notebookEventForTab,resolveNotebookDestination} from './tab-navigation.mjs';
export {createAnalysisSessionView} from './session-view.mjs';
export {createAgentMenu} from './agent-menu.mjs';

async function rpc(method,args={},api='briefer'){
  const response=await fetch(`/api/${api}/v1/rpc`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,args}),signal:AbortSignal.timeout(60000)});
  const result=await response.json();if(!result.ok)throw Object.assign(new Error(result.error?.message||'请求失败'),result.error);return result.value;
}

export function createWorkspace(React,ctx){
  const {createElement:h,useEffect,useState,useRef,useCallback,useSyncExternalStore}=React;
  let notebookHandle=null,notebookUnavailable=false;
  const Surface=createNotebookSurface(React,handle=>{notebookHandle=handle;if(handle)notebookUnavailable=false;});
  const NotebookManager=createNotebookManager(React);
  const ModelApiModal=createModelApiModal(React);
  const DataBrowser=createDataBrowser(React),DataSources=createDataSources(React);
  const prepareLeave=async()=>{if(!notebookUnavailable)await notebookHandle?.flush();};
  const paths={
    logo:'M4 4h7v6H4zM13 4h7v6h-7zM4 13h7v7H4zM13 13h7v7h-7z',chart:'M4 3v17h17M8 16v-5M13 16V7M18 16v-8',menu:'M4 6h16M4 12h16M4 18h16',plus:'M12 5v14M5 12h14',close:'m6 6 12 12M6 18 18 6',
    home:'M3 11 12 3l9 8M5 10v11h5v-7h4v7h5V10',agent:'M4 4h16v12H9l-5 4V4',sparkles:'M12 3l1.8 4.8L19 9.5l-5.2 1.7L12 16l-1.8-4.8L5 9.5l5.2-1.7L12 3zM18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z',
    notebook:'M5 3h14v18H5zM8 3v18M11 8h5M11 12h5',folder:'M3 6h7l2 2h9v12H3V6',
    data:'M4 5c0-4 16-4 16 0s-16 4-16 0m0 0v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0',
    source:'M3 5h18M3 12h18M3 19h18M8 2v6M16 9v6M9 16v6',search:'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
    history:'M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v5l3 2',chevron:'m9 5 7 7-7 7',bot:'M4 7h16v13H4zM12 3v4M8 12h.01M16 12h.01M9 16h6',
    model:'M12 3l1.9 4.5L18.5 9l-4.6 1.5L12 15l-1.9-4.5L5.5 9l4.6-1.5L12 3zM5 17h14M8 21h8'
  };
  function Icon({kind,size=22}){return h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:paths[kind]||paths.notebook}));}

  return function AnalysisWorkspace({conversationContent,useSessions}){
    const [tabNavigation]=useState(()=>createTabNavigation());
    const [navigation]=useState(()=>createDshNavigation(ctx,undefined,undefined,tabNavigation));
    const navigationEpoch=useRef(0);
    const requestedNotebook=useRef(null);
    const assertCurrent=epoch=>{if(epoch!==navigationEpoch.current)throw new DOMException('Navigation replaced','AbortError');};
    const scope=useSyncExternalStore(navigation.subscribe,navigation.getSnapshot);
    const sessions=useSessions(s=>s),ownerSessionId=analysisSessionOwner(sessions,sessions.current);
    const [projects,setProjects]=useState([]),[context,setContext]=useState(null),[notebookContext,setNotebookContext]=useState(null);
    const [notebookError,setNotebookError]=useState(''),[notebookAttempt,setNotebookAttempt]=useState(0);
    const [catalog,setCatalog]=useState({documents:[],bindings:[],trash:[]}),[page,setPage]=useState('analysis');
    const [manager,setManager]=useState(null),[managerLoading,setManagerLoading]=useState(false),[managerError,setManagerError]=useState('');
    const [modelSettings,setModelSettings]=useState(null);
    const [hidden,setHidden]=useState(false),[menu,setMenu]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
    const anchor=useRef(null),homeButton=useRef(null);
    const widthDefault=Number(localStorage.getItem('analysis-agent-width'))||360;
    const [width,setWidth]=useState(()=>Math.max(300,Math.min(520,widthDefault)));
    const [dataDestination,setDataDestination]=useState(null),[modelContext,setModelContext]=useState(null),[modelSync,setModelSync]=useState({phase:'idle'});
    const fileInput=useRef(null),importTarget=useRef(null),importHandle=useRef(null),root=useRef(null),drag=useRef(null);
    const modelBridge=useRef(null),modelOpen=useRef(false),activeProject=useRef(null),navigationBusy=useRef(false),catalogRead=useRef(0);
    const modelWorkbench=page==='data'&&!!modelContext,expectedScope=modelWorkbench?modelContext.semanticProjectId:null;
    const conversationReady=!!context&&scope.ready&&scope.projectId===context.projectId&&scope.semanticProjectId===expectedScope;
    const modelPreset=sessions.byId[ownerSessionId]?.projectionValues?.agentPreset,contextPreview=modelPreset==='semantic-modeling-agent';
    const rows=conversationReady?sessions.ids.map(id=>sessions.byId[id]).filter(s=>s&&s.origin!=='subagent'):[];
    const docFor=id=>catalog.documents.find(doc=>doc.documentId===catalog.bindings.find(row=>row.sessionId===id)?.documentId);
    const titleFor=session=>{const title=docFor(session?.id)?.title;return (title&&title!=='未命名分析'?title:null)||session?.title||title||((session?.displayTitle&&session.displayTitle!==context?.name)?session.displayTitle:'未命名会话');};
    const currentNotebook=useRef(null);currentNotebook.current=notebookContext;
    const deletedOwner=catalog.trash.some(row=>[...(row.sessionIds??[]),row.sessionId].includes(ownerSessionId));
    const handleModelContext=useCallback(value=>{if(value&&!modelOpen.current)setHidden(false);modelOpen.current=!!value;setModelContext(value);},[]);
    useEffect(()=>{const bridge=createModelContextBridge(undefined,{onStatus:setModelSync});modelBridge.current=bridge;return()=>{modelBridge.current=null;void bridge.dispose();};},[]);
    useEffect(()=>{modelBridge.current?.update(ownerSessionId,conversationReady&&modelWorkbench&&ownerSessionId?modelContext:null);},[ownerSessionId,conversationReady,modelWorkbench,modelContext]);
    useEffect(()=>{if(context)void navigation.setModelProject(expectedScope?{id:expectedScope,name:modelContext.semanticProjectName}:null).catch(e=>{if(e.name!=='AbortError')setError(e.message);});},[context?.projectId,expectedScope]);
    useEffect(()=>()=>{navigationEpoch.current++;navigation.dispose();importHandle.current?.dispose();ctx.setNotebookTitle?.(null);},[]);
    useEffect(()=>{ctx.setNotebookTitle?.(notebookContext?catalog.documents.find(doc=>doc.documentId===notebookContext.documentId)?.title??null:null);},[notebookContext?.documentId,catalog.documents]);
    useEffect(()=>{
      if(!menu)return;
      homeButton.current?.focus();
      const outside=e=>{if(!anchor.current?.contains(e.target))setMenu(false);};
      const key=e=>{if(e.key==='Escape'){setMenu(false);anchor.current?.querySelector('button')?.focus();}};
      document.addEventListener('pointerdown',outside);document.addEventListener('keydown',key);
      return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',key);};
    },[menu]);
    useEffect(()=>{if(ownerSessionId&&conversationReady)navigation.remember(ownerSessionId);},[ownerSessionId,conversationReady]);

    const refreshCatalog=useCallback(async projectId=>{
      const read=++catalogRead.current;
      const [documents,bindings,trash]=await Promise.all([rpc('documents',{projectId}),rpc('session.notebooks',{projectId}),rpc('trash.list',{projectId})]);
      if(activeProject.current===projectId&&read===catalogRead.current){
        if(trash.some(row=>row.documentId&&row.documentId===currentNotebook.current?.documentId)){
          notebookUnavailable=true;setNotebookContext(null);
        }
        setCatalog({documents,bindings,trash});
        const deletedDocuments=new Set(trash.map(row=>row.documentId).filter(Boolean));
        navigation.setTrashedSessions(trash.flatMap(row=>[...(row.sessionIds??[]),row.sessionId]).filter(Boolean),{
          projectId,activeSessionIds:bindings.filter(row=>!row.deletedAt&&!deletedDocuments.has(row.documentId)&&documents.some(doc=>doc.documentId===row.documentId&&!doc.deletedAt)).map(row=>row.sessionId)});
      }
      return {documents,bindings,trash};
    },[navigation]);
    const connectProject=useCallback(async(project,options={},epoch=++navigationEpoch.current)=>{
      await prepareLeave();
      assertCurrent(epoch);
      requestedNotebook.current=options.documentId?{projectId:project.id,sessionId:options.sessionId,documentId:options.documentId}:null;
      tabNavigation.clearContext();setNotebookContext(null);currentNotebook.current=null;
      const result=await navigation.connectProject(project,options);assertCurrent(epoch);
      activeProject.current=project.id;setContext({...result,workspace:project.workspace,name:project.name});
      setCatalog({documents:[],bindings:[],trash:[]});setNotebookContext(null);setModelContext(null);setDataDestination(null);setPage('analysis');setManager(null);
      tabNavigation.rememberProject(project.id);await refreshCatalog(project.id);assertCurrent(epoch);return result;
    },[navigation,refreshCatalog,tabNavigation]);
    const action=async fn=>{
      if(navigationBusy.current)return;
      navigationBusy.current=true;setBusy(true);setError('');
      try{return await fn();}catch(e){if(e.name!=='AbortError')setError(e.message);}finally{navigationBusy.current=false;setBusy(false);}
    };
    const openDocument=async(value,project=context)=>{
      const epoch=++navigationEpoch.current;
      await prepareLeave();assertCurrent(epoch);
      if(!project||project.projectId!==value.projectId){
        const list=await rpc('projects',{},'analysis');assertCurrent(epoch);setProjects(list);
        const target=list.find(p=>p.id===value.projectId);if(!target)throw new Error('找不到笔记本所属项目');
        const linked=await connectProject(target,{},epoch);project={...target,...linked};assertCurrent(epoch);
      }
      if(scope.semanticProjectId){await navigation.setModelProject(null);assertCurrent(epoch);}
      const lifecycle=await rpc('trash.state',{projectId:value.projectId,documentId:value.documentId});
      assertCurrent(epoch);
      if(lifecycle.deletedAt)throw new Error('这份笔记本已在回收站中，请先恢复再打开。');
      const bindings=await rpc('session.notebooks',{projectId:value.projectId});
      assertCurrent(epoch);
      const bound=bindings.find(row=>row.documentId===value.documentId);
      if(value.sessionId&&bound?.sessionId!==value.sessionId)throw new Error('笔记本与链接中的会话不匹配');
      if(bound){requestedNotebook.current={projectId:value.projectId,sessionId:bound.sessionId,documentId:value.documentId};await navigation.select(bound.sessionId);}
      else await navigation.newAnalysis(undefined,{beforeOpen:sessionId=>rpc('session.notebook',{projectId:value.projectId,sessionId,documentId:value.documentId})});
      assertCurrent(epoch);await refreshCatalog(value.projectId);assertCurrent(epoch);setPage('analysis');
    };
    const openDocumentRef=useRef(openDocument);openDocumentRef.current=openDocument;
    useEffect(()=>{
      let cancelled=false;
      const epoch=navigationEpoch.current;
      void (async()=>{
        const list=await rpc('projects',{},'analysis');if(cancelled)return;assertCurrent(epoch);setProjects(list);
        const destination=readNotebookDestination(location.href)||tabNavigation.context();
        if(destination){
          const verified=await resolveNotebookDestination(destination,list,rpc);if(cancelled)return;assertCurrent(epoch);
          await connectProject(verified.project,verified.destination);return;
        }
        const saved=tabNavigation.project();
        const selected=list.find(p=>p.id===saved)||list[0];if(!selected)throw new Error('没有可用项目');
        await connectProject(selected);
      })().catch(e=>{if(!cancelled&&e.name!=='AbortError')setError(e.message);});
      return()=>{cancelled=true;};
    },[connectProject]);
    useEffect(()=>{
      if(!context)return;let disposed=false,polling=false;
      const poll=async()=>{if(polling||disposed)return;polling=true;try{await refreshCatalog(context.projectId);}catch(e){if(!disposed)setError(e.message);}finally{polling=false;}};
      const timer=setInterval(poll,5000);return()=>{disposed=true;clearInterval(timer);};
    },[context?.projectId,refreshCatalog]);
    useEffect(()=>{
      if(!conversationReady||expectedScope||!ownerSessionId||deletedOwner){setNotebookContext(null);return;}
      let cancelled=false;
      const epoch=navigationEpoch.current;
      void (async()=>{
        await prepareLeave();
        if(cancelled)return;assertCurrent(epoch);
        setNotebookContext(null);setNotebookError('');
        const requested=requestedNotebook.current;
        const documentId=requested?.projectId===context.projectId&&requested?.sessionId===ownerSessionId?requested.documentId:undefined;
        const binding=await rpc('session.notebook',{projectId:context.projectId,sessionId:ownerSessionId,documentId,title:(sessions.byId[ownerSessionId]?.title||'未命名分析').slice(0,200)});
        if(!cancelled){
          assertCurrent(epoch);
          if(activeProject.current!==context.projectId||navigation.current()!==ownerSessionId)throw new DOMException('Navigation replaced','AbortError');
          const confirmed={projectId:context.projectId,sessionId:ownerSessionId,documentId:binding.documentId};
          if(binding.projectId!==confirmed.projectId||binding.sessionId!==confirmed.sessionId||(documentId&&binding.documentId!==documentId))throw new Error('笔记本连接与当前会话不一致');
          setNotebookContext(binding);tabNavigation.rememberContext(confirmed);
          history.replaceState(history.state,'',notebookUrl(confirmed,location.href));
          await refreshCatalog(context.projectId);
        }
      })().catch(e=>{if(!cancelled&&e.name!=='AbortError')setNotebookError(e.message);});
      return()=>{cancelled=true;};
    },[context?.projectId,ownerSessionId,conversationReady,expectedScope,deletedOwner,refreshCatalog,notebookAttempt]);
    useEffect(()=>{
      const receive=event=>{if(notebookEventForTab(event.detail,currentNotebook.current))void action(()=>openDocumentRef.current(event.detail));};
      const catalog=()=>{void action(async()=>{await prepareLeave();setPage('data');});};
      const openModelSettings=event=>{setModelSettings(event.detail?.tab==='notebook'?'notebook':'providers');};
      window.addEventListener('briefer-open',receive);window.addEventListener('analysis-data-browser',catalog);window.addEventListener('analysis-open-model-settings',openModelSettings);
      return()=>{window.removeEventListener('briefer-open',receive);window.removeEventListener('analysis-data-browser',catalog);window.removeEventListener('analysis-open-model-settings',openModelSettings);};
    },[]);
    const newConversation=useCallback(async()=>{
      await prepareLeave();
      return navigation.newAnalysis(undefined,expectedScope?{}:{beforeOpen:sessionId=>rpc('session.notebook',{projectId:context.projectId,sessionId})});
    },[navigation,context?.projectId,expectedScope]);
    useEffect(()=>{ctx.sessions.setNewConversationHandler(newConversation);return()=>ctx.sessions.setNewConversationHandler(null);},[newConversation]);
    const selectSession=id=>action(async()=>{const epoch=++navigationEpoch.current;await prepareLeave();assertCurrent(epoch);await navigation.select(id);assertCurrent(epoch);setPage(modelWorkbench?'data':'analysis');});
    const createConversation=()=>action(newConversation);
    const showManager=async(tab='active')=>{
      if(!context||busy)return;
      setManager(tab);setManagerError('');setManagerLoading(true);
      try{await refreshCatalog(context.projectId);}catch(e){setManagerError(e.message);}finally{setManagerLoading(false);}
    };
    const manageMutation=async(row,restore=false)=>{
      if(navigationBusy.current)return false;
      navigationBusy.current=true;setBusy(true);setManagerError('');
      const projectId=context.projectId,target=row.documentId?{documentId:row.documentId}:{sessionId:row.sessionId};
      try{
        await prepareLeave();
        const state=await rpc('trash.state',{projectId,...target});
        const method=row.documentId?(restore?'restore':'trash'):(restore?'session.restore':'session.trash');
        await rpc(method,{projectId,...target,title:row.title,expectedRevision:state.revision,operationId:crypto.randomUUID()});
        if(!restore&&row.documentId===currentNotebook.current?.documentId){notebookUnavailable=true;setNotebookContext(null);}
        await refreshCatalog(projectId);
        return true;
      }catch(e){setManagerError(e.message);return false;}finally{navigationBusy.current=false;setBusy(false);}
    };
    const openManaged=async row=>{
      const result=await action(async()=>{
        if(row.documentId)await openDocumentRef.current({projectId:context.projectId,documentId:row.documentId});
        else{await prepareLeave();await navigation.select(row.sessionId);setPage('analysis');}
        return true;
      });
      if(result)setManager(null);
    };
    const showCatalog=()=>action(async()=>{await prepareLeave();setPage('data');});
    const showDataSources=()=>action(async()=>{await prepareLeave();setDataDestination(null);setPage('sources');});
    const showSemanticProjects=(project,create=false)=>{setDataDestination({section:'models',semanticProjectId:project?.id??null,create,requestId:crypto.randomUUID()});setPage('data');};
    const showImportedDataset=dataset=>{setDataDestination({section:'workspace',datasetId:dataset.id??dataset.datasetId,requestId:crypto.randomUUID()});setPage('data');};
    const quoteModel=value=>{if(!conversationReady||!modelWorkbench)throw new Error('请等待当前模型项目的会话加载完成');quoteModelInConversation(ctx,navigation.current(),value);setHidden(false);};
    const importFile=async file=>{try{setError('');const module=await import('/features/graphic-analysis/import.js');importHandle.current?.dispose();importHandle.current=module.mountDataImport(importTarget.current,{projectId:context.projectId,file,beforeImport:prepareLeave,onImported:result=>{setDataDestination({section:'workspace',datasetId:result.shared?.datasetId,requestId:crypto.randomUUID()});setPage('data');},onClose:()=>{importHandle.current?.dispose();importHandle.current=null;}});}catch(e){setError(e.message);}};
    const leave=target=>action(async()=>{const epoch=++navigationEpoch.current;await prepareLeave();assertCurrent(epoch);navigation.remember(sessions.current);const url=new URL(location.href);for(const key of ['analysis','projectId','sessionId','documentId'])url.searchParams.delete(key);history.replaceState(history.state,'',url);target==='bot'?navigation.bot():navigation.home();});
    const setAgentWidth=value=>{const next=Math.max(300,Math.min(520,(root.current?.clientWidth??1400)-500,value));setWidth(next);localStorage.setItem('analysis-agent-width',String(next));};
    const showNotebook=()=>setPage('analysis');

    return h('div',{ref:root,className:'dsh-analysis-workspace','data-testid':'analysis-workspace','data-agent-hidden':hidden||(page!=='analysis'&&!modelWorkbench),'data-model-workbench':modelWorkbench,style:{'--analysis-agent-width':`${width}px`}},
      h('style',null,styles),
      h('nav',{className:'dsh-analysis-rail','aria-label':'分析导航'},
        h('div',{ref:anchor,className:'dsh-analysis-menu-anchor'},
          h('button',{'aria-label':'工作台菜单','aria-haspopup':'menu','aria-expanded':menu,onClick:()=>setMenu(!menu)},h(Icon,{kind:'logo',size:20})),
          menu&&h('div',{className:'dsh-analysis-menu',role:'menu'},h('button',{ref:homeButton,role:'menuitem',disabled:busy,onClick:()=>void leave()},h(Icon,{kind:'home',size:18}),busy?'正在保存…':'返回首页'),
            h('label',{style:{display:'block',padding:'8px 10px',fontSize:12}},'工作区',h('select',{'aria-label':'分析工作区',value:context?.projectId??'',disabled:busy||!projects.length,style:{display:'block',width:'100%',marginTop:6,padding:6,background:'transparent',color:'inherit'},onChange:e=>{const project=projects.find(p=>p.id===e.target.value);if(project)void action(async()=>{await connectProject(project);setMenu(false);});}},projects.map(project=>h('option',{key:project.id,value:project.id},project.name)))))),
        h('button',{'aria-label':'显示 Agent 对话','aria-pressed':(page==='analysis'||modelWorkbench)&&!hidden,title:hidden?'展开 AI 助手（双栏模式）':'收起 AI 助手（专注画布）',onClick:()=>{if(modelWorkbench){setHidden(!hidden);return;}if(page!=='analysis'){setPage('analysis');setHidden(false);}else{setHidden(!hidden);}}},h(Icon,{kind:'agent',size:20}),'AI'),
        h('button',{'aria-label':'显示数据分析','aria-pressed':page==='analysis',title:'分析工作台',onClick:()=>{showNotebook();}},h(Icon,{kind:'chart',size:20}),'分析'),
        h('button',{'aria-label':'打开数据浏览器','aria-pressed':page==='data',title:'数据目录与建模',onClick:()=>void showCatalog()},h('svg',{width:20,height:20,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6,'aria-hidden':true},h('ellipse',{cx:12,cy:5,rx:8,ry:3}),h('path',{d:'M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0'})),'数据'),
        h('button',{className:'dsh-analysis-model-link','aria-label':'打开模型 API 设置','aria-pressed':!!modelSettings,title:'配置多模型 API（OpenAI / Claude / Gemini / 中转 / Ollama / 笔记本 AI）',onClick:()=>setModelSettings('providers')},h(Icon,{kind:'model',size:20}),'模型'),
        h('button',{className:'dsh-analysis-sources-link','aria-label':'打开数据源设置','aria-pressed':page==='sources',title:'数据源设置',onClick:()=>void showDataSources()},h(Icon,{kind:'source',size:20}),'来源')),
      h('section',{className:'dsh-analysis-agent','aria-label':'Agent 对话'},
        h('header',{className:'dsh-analysis-agent-head'},h('strong',null,modelWorkbench?'模型助手':'AI 助手'),
          h('select',{'aria-label':modelWorkbench?'模型项目会话':'分析会话',title:modelWorkbench?`仅显示“${modelContext.semanticProjectName}”的会话`:'工作区分析会话',value:conversationReady?ownerSessionId??'':'',disabled:!conversationReady||busy,onChange:e=>selectSession(e.target.value)},!ownerSessionId&&h('option',{value:'',disabled:true},'选择分析会话'),rows.map(s=>h('option',{key:s.id,value:s.id},modelWorkbench?s.title||`模型会话 · ${s.id.slice(-6)}`:titleFor(s)))),
          !modelWorkbench&&h('button',{className:'dsh-notebook-manage-button','aria-label':'管理分析笔记本',title:'删除笔记本或从回收站恢复',disabled:!conversationReady||busy,onClick:()=>void showManager()},'管理'),
          !modelWorkbench&&notebookContext&&conversationReady&&!busy&&h('a',{className:'dsh-agent-open-tab',href:notebookUrl(notebookContext,location.href),target:'_blank',rel:'noopener noreferrer','aria-label':'在新标签页打开当前笔记本',title:'在新标签页打开当前笔记本'},'↗'),
          h('button',{'aria-label':modelWorkbench?'新建建模对话':'新建分析对话',title:modelWorkbench?(contextPreview?'新建语义建模 Agent 测试对话，保留已有记录':'新建主 Agent 对话，由分析、建模和审核 Agent 分工完成，保留已有会话'):'新建分析对话',disabled:!conversationReady||busy,onClick:createConversation},'+'),
          h('button',{'aria-label':'收起 Agent 对话',title:modelWorkbench?'收起模型会话':'收起 AI 助手（进入纯净画布）',onClick:()=>setHidden(true)},modelWorkbench?'›':'‹')),
        modelWorkbench&&conversationReady&&h('div',{className:'dsh-model-context-bar'},
          h('span',{role:modelSync.phase==='error'?'alert':'status'},modelSync.phase==='error'?`上下文同步失败：${modelSync.error}`:modelSync.phase==='syncing'?'正在同步编辑器上下文…':modelSync.phase==='ready'?`${modelContext.name} · ${modelContext.dirty?'未应用的编辑':modelContext.workflowRunId?`候选 r${modelContext.workflowRevision}`:modelContext.version?`v${modelContext.version}`:'项目上下文'}`:'等待编辑器上下文'),
          modelSync.phase==='error'&&h('button',{onClick:()=>void modelBridge.current?.flush()},'重试'),
          contextPreview&&h('div',{'data-testid':'modeling-context-test-status'},'建模测试 · 真实 DSH · 构建草稿，发布需确认'),
          modelPreset!=='semantic-coordinator'&&!contextPreview&&h('div',null,h('span',null,'当前会话保留原有 Agent 模式。'),h('button',{disabled:busy,onClick:createConversation},'新建建模对话'))),
        conversationReady&&sessions.byId[sessions.current]?.blank&&(modelWorkbench?h('div',{className:'dsh-model-assistant-intro'},h('span',null,'YML'),h('h3',null,contextPreview?'测试新版语义建模 Agent':'团队协作建立业务模型'),h('p',null,contextPreview?'选择左侧模型，或修改中间 YAML 后直接提问。Agent 会读取当前对象、真实字段和未保存的草稿；本阶段尚未开放模型写入、数据查询与发布。':'主 Agent 协调分析、建模与独立审核，核对证据后由用户确认发布。工作流面板保留产物和原生任务记录。'),modelContext.text&&h('button',{onClick:()=>{try{quoteModel(modelContext);}catch(e){setError(e.message);}}},'引用当前模型')):h('div',{className:'dsh-analysis-agent-hint'},({'data-analyst':'数据分析员统筹任务，调用 Notebook 工作流专家依次完成查询、计算和按需绘图，并核对运行结果。','notebook-workflow':'Notebook 工作流专家在笔记本中依次创建 SQL / Python、展示结果，并按需要添加 GW 图表。','briefer-analyst':'Briefer 专家负责笔记本工作流、Python / SQL 和内嵌 GW，核对每一步运行结果。','gw-visualizer':'GW 可视化专家负责独立图表工作台，根据需求创建或修改右侧图表。'})[sessions.byId[sessions.current]?.projectionValues?.agentPreset]??'可在输入框右下角的菜单中选择 Agent 模式。')),
        h('div',{className:'dsh-analysis-conversation','data-testid':'analysis-native-conversation','data-session-id':conversationReady?sessions.current:undefined,'data-owner-session-id':conversationReady?ownerSessionId:undefined},conversationReady?(ownerSessionId&&!deletedOwner?conversationContent:h('p',{className:'dsh-notebook-empty-hint'},'选择已有分析，或新建笔记本开始。')):h('div',{role:scope.error?'alert':'status',style:{padding:20}},scope.error||'正在连接当前项目会话…',scope.error&&h('button',{onClick:()=>void navigation.retry().catch(e=>setError(e.message))},'重新连接')))),
      h('div',{className:'dsh-analysis-divider',role:'separator',tabIndex:0,'aria-label':'调整 Agent 宽度','aria-orientation':'vertical','aria-valuenow':width,'aria-valuemin':320,'aria-valuemax':540,
        onPointerDown:e=>{if(e.button!==0)return;drag.current={x:e.clientX,width};e.currentTarget.setPointerCapture(e.pointerId);},
        onPointerMove:e=>{if(drag.current)setAgentWidth(drag.current.width+(modelWorkbench?-1:1)*(e.clientX-drag.current.x));},
        onPointerUp:e=>{drag.current=null;if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);},
        onPointerCancel:()=>{drag.current=null;},onKeyDown:e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();setAgentWidth(width+(modelWorkbench?-1:1)*(e.key==='ArrowRight'?20:-20));}}}),
      modelWorkbench&&hidden&&h('aside',{className:'dsh-model-assistant-rail','aria-label':'模型会话入口'},
        h('button',{className:'dsh-model-assistant-reopen','aria-label':'展开模型会话','aria-expanded':false,title:'展开当前项目的模型会话',onClick:()=>setHidden(false)},h('span',{'aria-hidden':true},'‹'),h(Icon,{kind:'agent'}),h('span',null,'展开会话'))),
      h('main',{className:'dsh-analysis-canvas','aria-label':page==='sources'?'数据源设置':page==='data'?'工作区数据':'Briefer 笔记本'},
        h('div',{style:{height:'100%',display:page==='analysis'?'block':'none',position:'relative'}},conversationReady&&(!ownerSessionId||deletedOwner)?h('section',{className:'dsh-notebook-empty'},h('h2',null,'选择或新建分析笔记本'),h('p',null,'已删除的笔记本可以从回收站恢复。'),h('div',null,h('button',{disabled:busy,onClick:createConversation},'新建笔记本'),h('button',{disabled:busy,onClick:()=>void showManager()},'管理笔记本'),h('button',{disabled:busy,onClick:()=>void showManager('trash')},'打开回收站'))):h(Surface,{context:notebookContext,connectionError:notebookError,onReconnect:()=>setNotebookAttempt(value=>value+1),projects,projectId:context?.projectId,disabled:busy,onProjectChange:id=>void action(()=>connectProject(projects.find(p=>p.id===id))),documents:catalog.documents,onOpenDocument:documentId=>action(()=>openDocumentRef.current({projectId:context.projectId,documentId})),onNewConversation:createConversation,onManageNotebooks:()=>void showManager()}),
          hidden&&h('button',{type:'button',className:'dsh-analysis-ai-fab','aria-label':'展开 AI 助手',title:'展开 AI 助手（双栏模式）',onClick:()=>setHidden(false)},h(Icon,{kind:'sparkles',size:14}),h('span',null,'AI 助手'))),
        page==='sources'&&(context?h(DataSources,{key:context.projectId,projectId:context.projectId,workspaceName:context.name,onBack:()=>setPage('data'),onSemanticProjects:options=>showSemanticProjects(null,!!options?.create),onOpenSemanticProject:project=>showSemanticProjects(project),onOpenDataset:showImportedDataset}):h('p',{role:'status',style:{padding:24}},'正在加载工作区数据源…')),
        page==='data'&&context&&h(DataBrowser,{key:`${context.projectId}:${dataDestination?.requestId??''}`,projectId:context.projectId,workspaceName:context.name,
          initialDestination:dataDestination,onDataSources:()=>void showDataSources(),
          onModelContext:handleModelContext,onQuoteModel:quoteModel,onOpenModelSession:id=>{setHidden(false);void navigation.select(id).catch(e=>setError(e.message));},
          onNotebook:value=>void action(()=>openDocumentRef.current({projectId:context.projectId,documentId:value.documentId})),
          onImport:()=>fileInput.current?.click()})),
      h('input',{ref:fileInput,type:'file',accept:'.csv,.json,.xlsx,.xls',hidden:true,'aria-label':'导入 CSV、JSON 或 Excel',onChange:e=>{const file=e.target.files?.[0];if(file)void importFile(file);e.target.value='';}}),
      h('div',{ref:importTarget,style:{position:'absolute',width:0,height:0}}),
      manager&&h(NotebookManager,{key:context.projectId,entries:notebookManagementEntries({...catalog,sessions:rows}),currentSessionId:ownerSessionId,currentDocumentId:notebookContext?.documentId,initialTab:manager,loading:managerLoading,busy,error:managerError,onClose:()=>setManager(null),onOpen:openManaged,onTrash:row=>manageMutation(row),onRestore:row=>manageMutation(row,true)}),
      modelSettings&&h(ModelApiModal,{initialTab:modelSettings,onClose:()=>setModelSettings(null),onSaved:()=>window.dispatchEvent(new CustomEvent('analysis-model-settings-updated'))}),
      error&&h('div',{role:'alert',className:'dsh-analysis-message'},error));
  };
}
