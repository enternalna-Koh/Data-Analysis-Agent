import css from './semantic-projects.css';
import {emptySemanticView,semanticDirectory,semanticProjectStatus} from './semantic-project-state.mjs';

export const sourceKey=source=>source?`${source.kind}:${source.connectionId??source.fileId??source.datasetId}`:'';
export function projectSourceOptions(catalog,workspaceId){
  const files=(catalog.files??[]).filter(f=>f.workspaceId===workspaceId);
  const datasets=(catalog.datasets??[]).filter(d=>d.workspaceId===workspaceId&&!d.source?.connectionId&&!d.source?.documentId&&d.source?.kind!=='model-result');
  return [
    ...(catalog.connections??[]).map(c=>({key:`connection:${c.id}`,kind:'connection',label:c.name,detail:[c.provider,c.config?.database].filter(Boolean).join(' · '),source:{kind:'connection',connectionId:c.id}})),
    ...files.map(f=>({key:`file:${f.id}`,kind:'file',label:f.name,detail:'文件',source:{kind:'file',fileId:f.id}})),
    ...datasets.filter(d=>!d.fileId).map(d=>({key:`dataset:${d.id}`,kind:'file',label:d.name,detail:'已导入的数据集',source:{kind:'dataset',datasetId:d.id}})),
  ];
}
export function createSemanticProjects(React,Icon){
  const {createElement:h,useState,useEffect}=React;
  return function SemanticProjects({catalog,project,projectId,api,loading,onChooseProject,onChooseModel,onEdit,onSaved,activity,onFavorite,view=emptySemanticView,onViewChange,createOnOpen,onCreateOpened}){
    const {search,sort,filter}=view;
    const updateView=patch=>onViewChange({...view,...patch});
    const [form,setForm]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
    const options=projectSourceOptions(catalog,projectId),{models,shown,projects}=semanticDirectory(catalog,project?.id,view,activity.favorites);
    const openForm=value=>{setError('');setForm(value?{id:value.id,name:value.name,description:value.description,source:value.source??null,sourceType:value.source?.kind==='connection'?'connection':'file',locked:!!value.source,expectedVersion:value.version}:{id:'smp_'+crypto.randomUUID().replaceAll('-',''),name:'',description:'',source:null,sourceType:'connection',locked:false});};
    useEffect(()=>{if(createOnOpen){openForm(null);onCreateOpened?.();}},[createOnOpen]);
    async function save(event){
      event.preventDefault();if(busy)return;setBusy(true);setError('');
      try{const {sourceType,locked,...input}=form;const saved=await api.saveSemanticProject(projectId,input);onSaved(saved);setForm(null);}catch(e){setError(e.message);}finally{setBusy(false);}
    }
    const ready=project?.sourceStatus==='ready',edit=create=>ready?onEdit(project,create):openForm(project);
    const sourceLine=p=>h('span',{className:'semantic-source',title:p.sourceLabel},h(Icon,{name:p.source?.kind==='connection'?'database':'file',size:14}),p.sourceLabel||'待绑定数据源',p.sourceProvider&&h('span',{className:'semantic-provider'},p.sourceProvider==='file'?'文件':p.sourceProvider==='dataset'?'数据集':p.sourceProvider));
    const status=p=>{const value=semanticProjectStatus(p,(catalog.models??[]).filter(m=>m.semanticProjectId===p.id).length);return h('span',{className:'semantic-status','data-state':value.state},value.label);};
    return h('main',{className:'semantic-projects','aria-label':project?'语义项目详情':'数据模型'},h('style',null,css),
      project&&h('button',{className:'data-browser-overview',onClick:()=>onChooseProject(null)},h(Icon,{name:'back',size:13}),'全部语义项目'),
      project?h('header',{className:'semantic-project-head'},h('div',null,h('h2',null,project.name,status(project)),h('p',null,project.description||'暂无项目说明'),sourceLine(project)),h('div',{className:'data-browser-actions'},h('button',{className:'data-browser-button',onClick:()=>openForm(project)},'项目信息'),h('button',{className:'data-browser-button',onClick:()=>edit(false)},h(Icon,{name:'code',size:14}),ready?'编辑项目':'绑定数据源'))):
        h('header',{className:'semantic-project-intro'},h('div',null,h('h2',null,'数据模型'),h('p',null,'每个项目绑定一个数据库或文件，统一管理其中的模型、维度与指标。')),h('button',{className:'data-browser-button primary',onClick:()=>openForm(null)},'+ 新建语义项目')),
      project&&!ready&&h('div',{className:'semantic-source-notice',role:'status'},project.source?'绑定的来源暂不可用，请在数据源中恢复连接或文件。':'该项目尚未绑定数据源。请补选来源；已有模型和会话会保留。'),
      h('div',{className:'semantic-project-tools'},h('label',{className:'semantic-search'},h(Icon,{name:'search',size:15}),h('input',{'aria-label':project?'搜索模型':'搜索语义项目',placeholder:project?'搜索模型和说明':'搜索项目、说明或数据源',value:search,onChange:e=>updateView({search:e.target.value})})),
        project&&h('select',{'aria-label':'筛选模型',value:filter,onChange:e=>updateView({filter:e.target.value})},h('option',{value:'all'},'全部模型'),h('option',{value:'favorites'},'已收藏')),
        (search||filter!=='all')&&h('button',{className:'data-browser-button',onClick:()=>updateView({search:'',filter:'all'})},'清除筛选'),
        h('button',{className:'semantic-sort','aria-label':sort==='asc'?'按名称降序':'按名称升序',onClick:()=>updateView({sort:sort==='asc'?'desc':'asc'})},`名称 ${sort==='asc'?'↑':'↓'}`)),
      loading&&h('p',{role:'status',className:'data-browser-muted'},'正在加载模型目录…'),
      project?h(React.Fragment,null,h('div',{className:'semantic-list-title'},h('h3',null,`已发布模型 (${models.length})`),h('button',{className:'data-browser-model-create',onClick:()=>edit(true)},'+ 创建模型')),
        h('div',{className:'semantic-cards'},...shown.map(m=>h('article',{className:'semantic-card semantic-model-card',key:m.id},h('button',{className:'semantic-model-open',onClick:()=>onChooseModel(m)},h('strong',null,m.name),m.description&&h('p',null,m.description),h('footer',null,h('span',null,h(Icon,{name:'columns',size:14}),m.dimensions.length,' 个维度'),h('span',null,`${m.measures.length} 个指标`),h('span',{className:'data-browser-badge'},`v${m.version}`))),h('button',{className:'data-browser-favorite','aria-label':`${activity.favorites.includes(m.id)?'取消收藏':'收藏'} ${m.name}`,'aria-pressed':activity.favorites.includes(m.id),onClick:()=>onFavorite(m.id)},h(Icon,{name:'star',size:16}))))),
        !loading&&!shown.length&&h('div',{className:'semantic-empty'},h(Icon,{name:'model',size:32}),h('h3',null,models.length?'没有匹配的模型':'创建第一个模型'),h('p',null,models.length?'调整搜索或筛选条件。':ready?'从项目绑定的数据源选择数据表，定义业务维度和指标。':'绑定一个数据库或文件后开始建模。'),!models.length&&h('button',{className:'data-browser-button',onClick:()=>edit(true)},ready?'创建模型':'选择数据源'))):
        h('div',{className:'semantic-cards semantic-project-grid'},...projects.map(p=>h('button',{className:'semantic-card semantic-project-card',key:p.id,onClick:()=>onChooseProject(p)},h('div',{className:'semantic-card-title'},h('strong',null,p.name),status(p)),h('p',null,p.description||'暂无项目说明'),h('footer',null,sourceLine(p),h('span',{className:'semantic-model-count'},`${(catalog.models??[]).filter(m=>m.semanticProjectId===p.id).length} 个已发布模型`)))),
          !loading&&!projects.length&&h('div',{className:'semantic-empty'},h(Icon,{name:'model',size:32}),h('h3',null,search?'没有匹配的项目':'建立你的语义项目'),h('p',null,search?'试试其他项目名或数据源名称。':'选择一个数据库或文件，把相关模型组织在同一个项目中。'))),
      form&&h('dialog',{ref:element=>{if(element&&!element.open)element.showModal();},className:'semantic-project-dialog',onCancel:e=>{e.preventDefault();if(!busy)setForm(null);},'aria-label':form.expectedVersion?'编辑项目信息':'新建语义项目'},h('form',{onSubmit:save},
        h('header',null,h('h2',null,form.expectedVersion?'编辑项目信息':'新建语义项目'),h('button',{type:'button','aria-label':'关闭项目表单',disabled:busy,onClick:()=>setForm(null)},'×')),
        h('label',null,'项目名称',h('input',{autoFocus:true,required:true,maxLength:120,value:form.name,onChange:e=>setForm({...form,name:e.target.value})})),
        h('fieldset',{className:'semantic-source-fieldset',disabled:busy||form.locked},h('legend',null,'项目数据源'),
          h('div',{className:'semantic-source-types'},...['connection','file'].map(kind=>h('button',{key:kind,type:'button','aria-pressed':form.sourceType===kind,onClick:()=>setForm({...form,sourceType:kind,source:null})},h(Icon,{name:kind==='connection'?'database':'file',size:17}),kind==='connection'?'数据库':'文件'))),
          h('label',null,form.sourceType==='connection'?'选择数据库连接':'选择文件或已导入数据',h('select',{required:true,'aria-label':form.sourceType==='connection'?'选择数据库连接':'选择文件或已导入数据',value:sourceKey(form.source),onChange:e=>setForm({...form,source:options.find(o=>o.key===e.target.value)?.source??null})},
            h('option',{value:''},form.sourceType==='connection'?'请选择一个数据库连接':'请选择一个文件'),
            form.locked&&!options.some(o=>o.key===sourceKey(form.source))&&h('option',{value:sourceKey(form.source)},project?.sourceLabel||'来源不可用'),
            ...options.filter(o=>o.kind===form.sourceType).map(o=>h('option',{key:o.key,value:o.key},`${o.label} · ${o.detail}`))))),
        h('p',{className:'semantic-source-help'},form.locked?'项目数据源已固定。需要其他来源时，请建立新项目。':form.sourceType==='connection'?'选择已配置的连接。没有可用连接时，先在「数据源」中添加。':'选择已上传的文件；CSV / JSON 的历史导入也可按数据集绑定。没有文件时，先从数据浏览器导入。'),
        h('label',null,'项目说明',h('textarea',{maxLength:2000,rows:3,value:form.description,onChange:e=>setForm({...form,description:e.target.value}),placeholder:'例如：统一管理客户、订单和收入指标'})),
        error&&h('p',{role:'alert'},error),h('footer',null,h('button',{type:'button',className:'data-browser-button',disabled:busy,onClick:()=>setForm(null)},'取消'),h('button',{type:'submit',className:'data-browser-button primary',disabled:busy||!form.name.trim()||!form.source},busy?'保存中…':form.expectedVersion?'保存':'创建项目')))));
  };
}
