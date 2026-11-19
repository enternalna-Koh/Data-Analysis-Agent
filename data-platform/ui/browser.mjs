import css from './browser.css';
import { DataBrowserClient } from './client.mjs';
import { createDataActivity } from './activity.mjs';
import { createCatalog } from './catalog.mjs';
import { catalogSchemas } from './schemas.mjs';
import { createModelPanel } from './models.mjs';
import { createDirectoryNavigation } from './navigation.mjs';
import { createModelWorkbench } from './model-workbench.mjs';
import { isDirectoryDataset } from './directory-data.mjs';
import {createSemanticProjects} from './semantic-projects.mjs';
import semanticCss from './semantic-projects.css';
import {emptySemanticView,mergePublishedModel,currentCatalogModel} from './semantic-project-state.mjs';
import {connectionSnapshotProvenance} from './dataset-provenance.mjs';

const number = value => Number(value??0).toLocaleString('zh-CN');
const types = {text:'文本',number:'数值',date:'日期',boolean:'布尔'};
const size = bytes => bytes>1048576?`${(bytes/1048576).toFixed(1)} MB`:`${Math.ceil((bytes??0)/1024)} KB`;

/** Host React is injected; data access, usage history and table rendering have separate boundaries. */
export function createDataBrowser(React) {
  const {createElement:h,useState,useEffect,useRef,useMemo}=React;
  function Icon({name='table',size=18}) {
    const paths={table:'M3 3h18v18H3zM3 9h18M9 9v12',columns:'M4 4h16v16H4zM9 4v16M15 4v16',database:'M3 6c0-5 18-5 18 0s-18 5-18 0m0 0v12c0 5 18 5 18 0V6M3 12c0 5 18 5 18 0',search:'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',folder:'M3 6h7l2 3h9v11H3z',arrow:'M5 12h14m-5-5 5 5-5 5',back:'m14 5-7 7 7 7',file:'M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 17h6',refresh:'M20 7v5h-5M4 17v-5h5M5 8a8 8 0 0 1 13-3l2 3M4 16l2 3a8 8 0 0 0 13-3',check:'m5 12 4 4L19 6',code:'m8 6-6 6 6 6m8-12 6 6-6 6',recent:'M3 11a9 9 0 1 1 3 8M3 5v6h6M12 7v5l3 2',star:'m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3z',filter:'M4 6h16M7 12h10M10 18h4'};
    Object.assign(paths,{model:'M5 3h14v18H5zM8 7h8M8 11h8M8 15h5',measure:'M15 4c-4-2-5 1-6 6l-1 7c-.5 3-2 4-4 2M5 10h9M16 13l5 7M21 13l-5 7',joins:'M4 3h6v6H4zM4 15h6v6H4zM16 9h6v6h-6zM10 6h3v12h-3M13 12h3',collapse:'m12 7-5 5 5 5m6-10-5 5 5 5',expand:'m6 7 5 5-5 5m6-10 5 5-5 5'});
    return h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:paths[name]??paths.table}));
  }
  const Catalog=createCatalog(React,Icon);
  const DirectoryNavigation=createDirectoryNavigation(React,Icon);
  function Grid({snapshot}) {
    const target=useRef(null),handle=useRef(null),latest=useRef(snapshot),[error,setError]=useState('');latest.current=snapshot;
    useEffect(()=>{let cancelled=false;import('/features/graphic-analysis/table-sdk.js').then(({createTable})=>{if(!cancelled)handle.current=createTable(target.current,latest.current);}).catch(e=>{if(!cancelled)setError(e.message);});return()=>{cancelled=true;handle.current?.dispose();handle.current=null;};},[]);
    useEffect(()=>{handle.current?.update(snapshot);},[snapshot]);
    return h('div',{className:'data-browser-grid'},error&&h('div',{role:'alert'},error),h('div',{ref:target,style:{height:'100%',minHeight:240},'data-testid':'catalog-vtable'}));
  }
  const metadata=rows=>h('dl',null,...rows.flatMap(([label,value])=>[h('dt',{key:label},label),h('dd',{key:label+'value'},String(value))]));
  const ModelPanel=createModelPanel(React,Grid,Icon);
  const ModelWorkbench=createModelWorkbench(React,Icon,Grid);
  const SemanticProjects=createSemanticProjects(React,Icon);

  return function DataBrowser({projectId,workspaceName,onAnalyze,onNotebook,onImport,onModelContext,onQuoteModel,onOpenModelSession,onDataSources,initialDestination}) {
    const api=useMemo(()=>new DataBrowserClient(),[]);
    const activityStore=useMemo(()=>createDataActivity(projectId),[projectId]);
    const [activity,setActivity]=useState(()=>activityStore.read());
    const [catalog,setCatalog]=useState({datasets:[],files:[]}),[section,setSection]=useState('workspace'),[search,setSearch]=useState(''),[selected,setSelected]=useState(null),[tab,setTab]=useState('preview'),[offset,setOffset]=useState(0),[schema,setSchema]=useState(null),[page,setPage]=useState(null),[loading,setLoading]=useState(true),[detailLoading,setDetailLoading]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(''),[refresh,setRefresh]=useState(0);
    const [appearance,setAppearance]=useState(()=>document.body.hasAttribute('data-ds-dark-theme')?'dark':'light');
    const [special,setSpecial]=useState(null);
    const [editingModel,setEditingModel]=useState(null);
    const [semanticProjectId,setSemanticProjectId]=useState(initialDestination?.semanticProjectId??null);
    const [projectViews,setProjectViews]=useState({});
    const projectViewKey=`${projectId}:${semanticProjectId??'projects'}`;
    const [createProjectOnOpen,setCreateProjectOnOpen]=useState(!!initialDestination?.create);
    const semanticProject=catalog.semanticProjects?.find(p=>p.id===semanticProjectId);
    const [directoryCollapsed,setDirectoryCollapsed]=useState(false),[columnSearch,setColumnSearch]=useState('');
    // Hide generated results in the browser only; keep them available to models and analysis adapters.
    const directoryCatalog=useMemo(()=>({...catalog,datasets:catalog.datasets.filter(isDirectoryDataset)}),[catalog]);
    const pendingNotebooks=useRef(new Map()),pendingUse=useRef(null);
    useEffect(()=>{setEditingModel(null);setSpecial(null);setSelected(initialDestination?.datasetId??null);setSection(initialDestination?.section??'workspace');setSemanticProjectId(initialDestination?.semanticProjectId??null);setCreateProjectOnOpen(!!initialDestination?.create);setOffset(0);setSearch('');pendingUse.current=initialDestination?.datasetId??null;},[projectId,initialDestination]);
    useEffect(()=>{const observer=new MutationObserver(()=>setAppearance(document.body.hasAttribute('data-ds-dark-theme')?'dark':'light'));observer.observe(document.body,{attributes:true,attributeFilter:['data-ds-dark-theme']});return()=>observer.disconnect();},[]);
    useEffect(()=>{setActivity(activityStore.read());const receive=event=>{if(event.key===activityStore.key||event.key===null)setActivity(activityStore.read());};window.addEventListener('storage',receive);return()=>window.removeEventListener('storage',receive);},[activityStore]);
    const markUsed=(dataset,action)=>setActivity(activityStore.record(dataset,action));
    const favorite=id=>setActivity(activityStore.toggleFavorite(id));

    useEffect(()=>{let stale=false;setLoading(true);setError('');api.catalog(projectId).then(value=>{if(!stale){setCatalog(value);setSelected(prior=>[...value.datasets,...value.files].some(d=>d.id===prior)?prior:null);}}).catch(e=>{if(!stale)setError(e.message);}).finally(()=>{if(!stale)setLoading(false);});return()=>{stale=true;};},[api,projectId,refresh]);
    useEffect(()=>{const update=()=>setRefresh(n=>n+1);window.addEventListener('focus',update);return()=>window.removeEventListener('focus',update);},[]);
    const source=catalog.datasets.find(d=>d.id===selected);
    useEffect(()=>{
      let stale=false;setSchema(null);setPage(null);
      if(!source){setDetailLoading(false);return;}
      setDetailLoading(true);setError('');
      Promise.all([api.schema(source.id,source.currentVersion),api.preview(source.id,source.currentVersion,offset)]).then(([meta,rows])=>{
        if(stale)return;setSchema(meta);setPage(rows);
        if(pendingUse.current===source.id){markUsed(source,'preview');pendingUse.current=null;}
      }).catch(e=>{if(!stale)setError(e.message);}).finally(()=>{if(!stale)setDetailLoading(false);});
      return()=>{stale=true;};
    },[api,source?.id,source?.currentVersion,offset,refresh,activityStore]);

    const isWorkspace=d=>d.workspaceId===projectId;
    const files=section==='files';
    const choose=d=>{
      if(d.kind==='schema'||d.kind==='model'){setSection(d.workspaceId==='default'?'examples':'workspace');setSelected(null);pendingUse.current=null;setSpecial(d);return;}
      setSpecial(null);
      const isDataset=Object.hasOwn(d,'currentVersion');
      const next=isDataset?(isWorkspace(d)?'workspace':'examples'):'files';
      if(next!==section)setSearch('');setSection(next);setSelected(d.id);setOffset(0);setTab('preview');setColumnSearch('');
      pendingUse.current=isDataset?d.id:null;
    };
    const back=()=>{setSelected(null);setSpecial(null);pendingUse.current=null;};
    const perform=async(kind,fn)=>{if(busy)return;setBusy(kind);setError('');try{await fn();}catch(e){setError(e.message);}finally{setBusy('');}};
    const filteredColumns=(schema?.columns??[]).filter(c=>c.name.toLowerCase().includes(columnSearch.toLowerCase()));
    const previewSnapshot={label:`${source?.name??'数据'} · 预览`,columns:filteredColumns.map(c=>({key:c.name,label:c.name,align:c.type==='number'?'right':'left'})),rows:page?.rows??[],offset,scopeLabel:'当前页',theme:appearance,loading:detailLoading};
    const fieldSnapshot={label:'数据字段',columns:[{key:'name',label:'字段名称'},{key:'type',label:'数据类型'},{key:'sourceFieldId',label:'来源字段 ID'}],rows:filteredColumns.map(c=>({...c,type:types[c.type]??c.type,sourceFieldId:c.sourceFieldId??'—'})),offset:0,scopeLabel:columnSearch?'匹配字段':'全部字段',theme:appearance,loading:detailLoading};
    const provenance=schema?.source??source?.source;
    const connectionProvenance=connectionSnapshotProvenance(provenance,catalog.connections);
    const connectionSourceRows=connectionProvenance?.rows??[];
    const sectionTitle=files?'文件':section==='workspace'?'工作区数据':'示例数据';
    const openWorkbench=(model,project,create=false)=>{
      const target=project??catalog.semanticProjects?.find(p=>p.id===model?.semanticProjectId)??catalog.semanticProjects?.[0];
      if(!target){setSection('models');back();return;}
      if(!target.source||target.sourceStatus!=='ready'){setSection('models');back();setSemanticProjectId(target.id);setError('请先在项目信息中绑定可用的数据库或文件。');return;}
      setEditingModel({model,project:target,create,returnToProject:!model});
    };
    const modelProps=value=>({model:currentCatalogModel(catalog,value),catalog,projectId,api,appearance,workspaceName,activity,onFavorite:favorite,onChoose:choose,onViewed:model=>markUsed(model,'preview'),onBack:back,onUse:useModel,allowStandaloneGw:!!onAnalyze,onEdit:model=>openWorkbench(model)});
    async function useModel(model,kind) {
      const dataset=await api.modelRequest(projectId,'materialize',{modelId:model.id,version:model.version});
      setRefresh(n=>n+1);
      if(kind==='gw'){await onAnalyze(await api.openInGw(projectId,dataset));markUsed(model,'gw');}
      else {
        const key=`model:${model.id}:${model.version}`;
        if(!pendingNotebooks.current.has(key))pendingNotebooks.current.set(key,{});
        const doc=await api.newNotebook(projectId,dataset,pendingNotebooks.current.get(key));
        await onNotebook(doc);markUsed(model,'briefer');
      }
    }
    function schemaDetail() {
      const schema=catalogSchemas(directoryCatalog.datasets).find(s=>s.id===special.id);
      return h('main',{key:special.id,className:'data-browser-detail','aria-label':'Schema 详情'},
        h('div',{className:'data-browser-breadcrumb'},special.workspaceId==='default'?'示例数据库':workspaceName,' / ',special.databaseName,' / ',special.name),
        h('div',{className:'data-browser-dataset-head'},h('h2',null,h(Icon,{name:'folder',size:19}),special.name),h('span',{className:'data-browser-badge'},`${schema?.datasets.length??0} 个数据表`)),
        h('p',{className:'data-browser-detail-description'},`${special.databaseName} 中已登记的数据表`),
        h('div',{className:'data-browser-schema-list'},h('table',{'aria-label':'Schema 数据表'},
          h('thead',null,h('tr',null,...['数据表','状态','字段','记录数','版本'].map(name=>h('th',{key:name,scope:'col'},name)))),
          h('tbody',null,...(schema?.datasets??[]).map(d=>h('tr',{key:d.id},
            h('td',null,h('button',{className:'data-browser-schema-link',onClick:()=>choose(d)},d.name),h('p',null,d.description||d.physicalTable)),
            h('td',null,h('span',{className:'data-browser-badge'},d.status==='ready'?'可用':d.status??'未记录')),
            h('td',null,d.columns.length),h('td',null,number(d.rowCount)),h('td',null,`v${d.currentVersion}`)))))));
    }

    function detail() {
      const file=files?catalog.files.find(f=>f.id===selected):null;
      return h('main',{key:selected,className:`data-browser-detail${!files?' data-browser-table-detail':''}`,'aria-label':files?'文件详情':'数据表详情'},
        h('div',{className:'data-browser-breadcrumb'},workspaceName,' / ',connectionProvenance?.semantic?provenance.database??'语义模型快照':source?.databaseName??sectionTitle,' / ',!connectionProvenance?.semantic&&source?.physicalSchema&&`${source.physicalSchema} / `,source?.name??file?.name),
        file?h('div',{className:'data-browser-file'},h(Icon,{name:'file',size:34}),h('h2',null,file.name),h('p',null,`${size(file.sizeBytes)} · 版本 ${file.version}`),metadata([['文件 ID',file.id],['上传时间',new Date(file.createdAt).toLocaleString('zh-CN')],['类型',file.mimeType??'未记录'],['内容校验值',file.sha256??'未记录']]),h('p',{className:'data-browser-muted'},'原始文件与解析后的数据集分别管理。在“工作区数据”中选择数据集开始分析。')):source&&h(React.Fragment,null,
          h('div',{className:'data-browser-dataset-head'},
            h('h2',null,h(Icon,{name:'table',size:19}),source.name,h('button',{className:'data-browser-favorite','aria-label':`${activity.favorites.includes(source.id)?'取消收藏':'收藏'} ${source.name}`,'aria-pressed':activity.favorites.includes(source.id),onClick:()=>favorite(source.id)},h(Icon,{name:'star',size:16}))),h('span',{className:'data-browser-badge'},`v${source.currentVersion} · ${number(source.rowCount)} 行`)),
          h('p',{className:'data-browser-detail-description'},source.description||'工作区共享数据 · GW 与 Briefer 可使用同一版本'),
          h('div',{className:'data-browser-detail-toolbar'},
            h('div',{className:'data-browser-subtabs',role:'tablist','aria-label':'数据集详情'},...[['preview','数据预览'],['fields',`字段 (${source.columns?.length??0})`],['source','来源与版本']].map(([key,label])=>h('button',{key,role:'tab','aria-label':key==='fields'?'字段':label,'aria-selected':tab===key,onClick:()=>setTab(key)},label))),
            tab!=='source'&&h('label',{className:'data-browser-column-search'},h(Icon,{name:'search',size:14}),h('input',{'aria-label':'搜索字段',placeholder:'搜索字段',value:columnSearch,onChange:e=>setColumnSearch(e.target.value)}))),
          tab!=='source'&&h('div',{className:'data-browser-actions data-browser-analysis-actions'},
              h('button',{className:'data-browser-button',disabled:!!busy||source.status!=='ready',onClick:()=>perform('briefer',async()=>{const key=`${projectId}:${source.id}:${source.currentVersion}`;if(!pendingNotebooks.current.has(key))pendingNotebooks.current.set(key,{});const doc=await api.newNotebook(projectId,source,pendingNotebooks.current.get(key));markUsed(source,'briefer');await onNotebook(doc);})},h(Icon,{name:'code',size:16}),busy==='briefer'?'正在创建…':'新建 Briefer 笔记本'),
              onAnalyze&&h('button',{className:'data-browser-button',disabled:!!busy||source.status!=='ready',onClick:()=>perform('gw',async()=>{const value=await api.openInGw(projectId,source);await onAnalyze(value);markUsed(source,'gw');})},busy==='gw'?'正在读取…':'用 GW 分析',h(Icon,{name:'arrow',size:14}))),
          detailLoading&&h('p',{role:'status',className:'data-browser-muted'},'正在读取固定版本…'),
          tab==='source'?h('div',{className:'data-browser-provenance'},h('h3',null,'数据来源'),h('p',null,connectionProvenance?connectionProvenance.description:provenance?.kind==='model-result'?'由业务模型按已保存的维度和指标口径计算生成。':provenance?.kind==='analysis-snapshot'?'由已有分析数据登记的固定版本快照。':source.workspaceId==='default'?'来自示例数据库，供调试与探索使用。':'来自工作区共享数据目录。'),metadata([['共享数据集 ID',source.id],...connectionSourceRows,...(provenance?.kind==='model-result'?[['业务模型 ID',provenance.modelId],['模型版本',provenance.modelVersion],['分组维度',provenance.definition.dimensions.join(' / ')||'整体汇总']]:[]),['当前版本',`v${source.currentVersion}`],...(!connectionProvenance?[['来源数据集',provenance?.datasetId??'未记录'],['来源版本',provenance?.datasetVersion??'未记录'],['原文件',provenance?.filename??'该数据集未关联原始文件']]:[]),['内容校验值',provenance?.contentSha256??'未记录']]),h('div',{className:'data-browser-source-note'},'GW 与 Briefer 使用明确的数据集和版本引用。临时计算留在笔记本中，需要复用时再发布结果。')):
          h(React.Fragment,null,schema&&(filteredColumns.length?h(Grid,{key:tab,snapshot:tab==='preview'?previewSnapshot:fieldSnapshot}):h('p',{className:'data-browser-muted'},'没有匹配的字段')),tab==='preview'&&h('footer',{className:'data-browser-pagination'},h('span',null,`第 ${source.rowCount?offset+1:0}–${offset+(page?.rows.length??0)} 行，共 ${number(source.rowCount)} 行`),h('button',{className:'data-browser-button',disabled:offset===0||detailLoading,onClick:()=>setOffset(n=>Math.max(0,n-100))},'上一页'),h('button',{className:'data-browser-button',disabled:!page?.hasMore||detailLoading,onClick:()=>setOffset(n=>n+100)},'下一页')))));
    }

    if(editingModel)return h('section',{className:'data-browser','aria-label':'数据浏览器','data-testid':'data-browser'},h('style',null,css),h(ModelWorkbench,{key:`${projectId}:${editingModel.project.id}`,model:editingModel.model,semanticProject:editingModel.project,createOnOpen:editingModel.create,catalog,projectId,workspaceName,appearance,api,onContext:onModelContext,onQuote:onQuoteModel,onOpenSession:onOpenModelSession,
      onSaved:saved=>{setCatalog(value=>mergePublishedModel(value,saved));setRefresh(n=>n+1);},onCatalogChanged:()=>setRefresh(n=>n+1),
      onClose:model=>{setEditingModel(null);setRefresh(n=>n+1);if(editingModel.returnToProject){setSection('models');setSemanticProjectId(editingModel.project.id);setSpecial(null);}else setSpecial(model??editingModel.model);}}));
    return h('section',{className:'data-browser','aria-label':'数据浏览器','data-testid':'data-browser'},h('style',null,css),h('style',null,semanticCss),
      h('header',{className:'data-browser-header'},h('div',{className:'data-browser-title'},h('span',{className:'data-browser-logo'},h(Icon,{name:'database',size:22})),h('h1',null,'数据浏览器')),h('span',{className:'data-browser-workspace'},h(Icon,{name:'folder',size:15}),workspaceName??'当前工作区'),onDataSources&&h('button',{className:'data-browser-button',onClick:onDataSources,'aria-label':'管理数据源'},h(Icon,{name:'database',size:15}),'数据源'),h('button',{className:'data-browser-button',onClick:()=>setRefresh(n=>n+1),disabled:loading,'aria-label':'刷新数据目录'},h(Icon,{name:'refresh',size:15}),'刷新'),h('button',{className:'data-browser-button primary',onClick:onImport},'+ 导入数据')),
      h('nav',{className:'data-browser-tabs','aria-label':'数据来源'},...[['workspace','工作区数据',directoryCatalog.datasets.filter(isWorkspace).length],['examples','示例数据',directoryCatalog.datasets.filter(d=>d.workspaceId==='default').length],['models','数据模型',catalog.semanticProjects?.length??0],['files','文件',catalog.files.length]].map(([key,label,count])=>h('button',{key,'aria-pressed':section===key,onClick:()=>{setSection(key);back();setSemanticProjectId(null);setSearch('');}},h(Icon,{name:key==='models'?'model':key==='files'?'file':key==='examples'?'database':'folder',size:15}),label,h('span',null,count)))),
      error&&h('div',{className:'data-browser-error',role:'alert'},error),
      !activityStore.persistent&&h('div',{className:'data-browser-error',role:'status'},'浏览器暂时无法保存使用记录和收藏，本次打开期间仍可使用。'),
      section==='models'?(special?.kind==='model'?h(ModelPanel,{key:`${special.id}:${currentCatalogModel(catalog,special).version}`,...modelProps(special),fullLayout:true}):h(SemanticProjects,{key:semanticProjectId??'projects',catalog,project:semanticProject,projectId,api,loading,activity,onFavorite:favorite,view:projectViews[projectViewKey]??emptySemanticView,onViewChange:value=>setProjectViews(prior=>({...prior,[projectViewKey]:value})),createOnOpen:createProjectOnOpen,onCreateOpened:()=>setCreateProjectOnOpen(false),onChooseProject:project=>{setSemanticProjectId(project?.id??null);back();},onChooseModel:model=>{setSelected(null);setSpecial(model);},onEdit:(project,create)=>openWorkbench(null,project,create),onSaved:project=>{setCatalog(value=>({...value,semanticProjects:[...(value.semanticProjects??[]).filter(p=>p.id!==project.id),project]}));setSemanticProjectId(project.id);setRefresh(n=>n+1);}})):
      special||selected?h('div',{className:'data-browser-explorer'},
        h(DirectoryNavigation,{key:`${projectId}:${section}`,catalog:directoryCatalog,section,projectId,selected:special?.id??selected,activity,onChoose:choose,onFavorite:favorite,onBack:back,collapsed:directoryCollapsed,onToggle:()=>setDirectoryCollapsed(v=>!v)}),
        special?.kind==='schema'?schemaDetail():special?h(ModelPanel,{key:`${special.id}:${currentCatalogModel(catalog,special).version}`,...modelProps(special)}):detail()):
      h(Catalog,{key:section,catalog:directoryCatalog,section,projectId,search,onSearch:setSearch,loading,activity,onChoose:choose,onFavorite:favorite,onCreateModel:()=>openWorkbench(null,null,true)}));
  };
}
