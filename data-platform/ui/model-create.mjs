import css from './model-create.css';
import {createModelDataBrowser} from './model-data-browser.mjs';
import {mountModelEditor} from './model-editor.mjs';
import {DataSourcesClient} from './sources-client.mjs';
import {blankSourceForm,selectFormSource,createSourceDraft} from './model-source-draft.mjs';

export async function remoteTablePreview(api,source,{signal}={}){
  const job=await api.query(source.connectionId,{kind:'preview',table:{...(source.provider==='snowflake'?{database:source.databaseName}:{}),schema:source.physicalSchema,name:source.physicalTable},limit:100,offset:0});
  const deadline=Date.now()+90000;
  while(Date.now()<deadline){
    signal?.throwIfAborted();const value=await api.queryJob(job.id,{signal});
    if(value.status==='succeeded')return {...value.result,hasMore:false,schema:{columns:source.columns,status:'ready',version:source.currentVersion,rowCount:value.result.rowCount},previewOnly:true,queryJobId:job.id};
    if(['failed','cancelled','interrupted'].includes(value.status))throw new Error(value.error?.message??'数据表预览失败');
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  throw new Error('预览仍在执行，请在数据源查询记录查看状态。');
}

export const blankModelForm=blankSourceForm;
export function createModelForm(React,Icon,Grid){
  const {createElement:h,useState,useEffect,useRef}=React;
  const DataTree=createModelDataBrowser(React,Icon);
  function SqlEditor({value,onChange,busy,onRun}){
    const node=useRef(null),editor=useRef(null),latest=useRef();latest.current={onChange,onRun};
    useEffect(()=>{editor.current=mountModelEditor(node.current,{text:value,language:'sql',onChange:value=>latest.current.onChange(value),onSave:()=>latest.current.onRun()});return()=>editor.current.dispose();},[]);
    useEffect(()=>editor.current?.replace(value),[value]);useEffect(()=>editor.current?.readOnly(busy),[busy]);
    return h('div',{className:'model-create-sql',ref:node});
  }
  function TablePicker({catalog,projectId,semanticProjectId,api,appearance,onSelect,onClose}){
    const [source,setSource]=useState(null),[page,setPage]=useState(null),[tab,setTab]=useState('preview'),[search,setSearch]=useState(''),[offset,setOffset]=useState(0),[error,setError]=useState(''),[retry,setRetry]=useState(0),[loading,setLoading]=useState(false);
    useEffect(()=>{let stale=false;const controller=new AbortController();setPage(null);setError('');if(!source)return;setLoading(true);
      (source.remote?remoteTablePreview(new DataSourcesClient(projectId),source,{signal:controller.signal}):Promise.all([api.schema(source.id,source.currentVersion),api.preview(source.id,source.currentVersion,offset)]).then(([schema,rows])=>({...rows,schema}))).then(value=>{if(!stale)setPage(value);}).catch(e=>{if(!stale)setError(e.message);}).finally(()=>{if(!stale)setLoading(false);});return()=>{stale=true;controller.abort();};
    },[source?.id,source?.currentVersion,offset,retry]);
    const columns=(page?.schema.columns??[]).filter(c=>c.name.toLowerCase().includes(search.toLowerCase()));
    return h('dialog',{className:'model-table-picker',ref:node=>{if(node&&!node.open)node.showModal();},'aria-label':'选择模型数据表',onCancel:e=>{e.preventDefault();onClose();}},
      h('header',null,h(Icon,{name:'database',size:20}),h('strong',null,'数据浏览器'),h('button',{'aria-label':'关闭选表窗口',onClick:onClose},'×')),
      h('div',{className:'model-table-picker-body'},h(DataTree,{catalog,projectId,semanticProjectId,api,onSelect:value=>{setSource(value);setOffset(0);setTab('preview');setSearch('');}}),
        h('main',{className:'model-table-picker-detail'},!source?h('div',{className:'model-create-empty'},h(Icon,{name:'table',size:52}),h('h3',null,'尚未选择数据表'),h('p',null,'在左侧展开数据库，选择数据表以查看详情。')):h(React.Fragment,null,
          h('div',{className:'data-browser-breadcrumb'},[source.displayDatabaseName??source.databaseName,source.displaySchemaName??source.physicalSchema,source.name].filter(Boolean).join(' / ')),
          h('div',{className:'data-browser-dataset-head'},h('h2',null,h(Icon,{name:'table',size:18}),source.name),h('span',{className:'data-browser-badge'},source.remote?'真实数据库表':`v${source.currentVersion}`)),
          h('div',{className:'data-browser-detail-toolbar'},h('div',{className:'data-browser-subtabs',role:'tablist','aria-label':'选表预览'},h('button',{role:'tab','aria-selected':tab==='preview',onClick:()=>setTab('preview')},'预览'),h('button',{role:'tab','aria-selected':tab==='columns',onClick:()=>setTab('columns')},`字段 (${page?.schema.columns.length??source.columns.length})`)),h('label',{className:'data-browser-column-search'},h(Icon,{name:'search',size:14}),h('input',{'aria-label':'搜索待选表字段',placeholder:'搜索字段',value:search,onChange:e=>setSearch(e.target.value)}))),
          h('div',{className:'data-browser-actions model-picker-select'},h('button',{className:'data-browser-button',disabled:loading||!page||page.schema.status!=='ready',onClick:()=>onSelect({...source,columns:page.schema.columns,currentVersion:page.schema.version})},'+ 选择此表')),
          loading&&h('p',{role:'status',className:'data-browser-muted'},'正在读取表预览…'),
          error&&h('div',{role:'alert',className:'data-browser-error'},error,h('button',{className:'data-browser-button',onClick:()=>setRetry(n=>n+1)},'重试')),
          page&&(columns.length?h(Grid,{key:tab,snapshot:tab==='preview'?{label:'数据表预览',columns:columns.map(c=>({key:c.name,label:c.name})),rows:page.rows,theme:appearance,offset,scopeLabel:'当前页'}:{label:'数据表字段',columns:[{key:'name',label:'字段名称'},{key:'type',label:'类型'}],rows:columns,theme:appearance}}):h('p',null,'没有匹配的字段')),
          page&&tab==='preview'&&h('footer',{className:'data-browser-pagination'},h('span',null,page.previewOnly?`只读预览 ${page.rows.length} 行；不代表全表。查询 ${page.queryJobId}`:`${offset+1}–${offset+page.rows.length} / ${page.schema.rowCount} 行`),!page.previewOnly&&h('button',{className:'data-browser-button',disabled:!offset||loading,onClick:()=>setOffset(v=>Math.max(0,v-100))},'上一页'),!page.previewOnly&&h('button',{className:'data-browser-button',disabled:!page.hasMore||loading||offset+page.rows.length>=page.schema.rowCount,onClick:()=>setOffset(v=>v+100)},'下一页'))))));
  }
  return function ModelCreate({form,onChange,catalog,projectId,semanticProjectId,api,appearance,onCreated,onBusy}){
    const [choosing,setChoosing]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[preview,setPreview]=useState(null);
    const active=useRef(true),lock=useRef(false);
    useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
    const update=patch=>{onChange({...form,...patch,pending:undefined});setError('');setPreview(null);};
    const definition={datasetId:form.source?.id,datasetVersion:form.source?.currentVersion,...(form.mode==='query'?{sourceSql:form.sql}:{})};
    const valid=!!form.source&&(form.source.remote||catalog.datasets.some(d=>d.id===form.source.id))&&(form.mode==='table'||!!form.sql.trim());
    async function run(create){
      if(lock.current||!valid)return;lock.current=true;setBusy(true);onBusy(true);setError('');
      try{
        if(create){
          const draft=await createSourceDraft({api,projectId,semanticProjectId,form});
          if(active.current)onCreated(draft);
        }else{const result=await api.modelRequest(projectId,'source',{...definition,semanticProjectId,limit:100});if(active.current)setPreview(result);}
      }catch(e){if(active.current)setError(e.message);}finally{lock.current=false;if(active.current)setBusy(false);onBusy(false);}
    }
    return h('div',{className:'model-create'},h('style',null,css),h('h2',null,'创建模型'),h('p',{className:'model-create-subtitle'},`数据源：${catalog.project?.sourceLabel??'正在加载项目来源…'}。仅可使用此来源的数据表。`),
      h('form',{onSubmit:e=>{e.preventDefault();run(true);}},h('fieldset',{disabled:busy},h('legend',null,'DATA · 数据来源'),
        h('div',{className:'model-create-row'},h('span',null,'数据源'),h('div',null,h('div',{className:'data-browser-subtabs',role:'tablist','aria-label':'模型数据源类型'},h('button',{type:'button',role:'tab','aria-selected':form.mode==='table',onClick:()=>update({mode:'table'})},h(Icon,{name:'table',size:14}),' Table · 数据表'),h('button',{type:'button',role:'tab','aria-selected':form.mode==='query',disabled:!!form.source?.remote,title:form.source?.remote?'远端表通过 Agent 构建并验证；自由 SQL 来源暂不支持':undefined,onClick:()=>update({mode:'query'})},h(Icon,{name:'measure',size:14}),' Query · SQL')),
          h('button',{type:'button',className:'model-create-source',onClick:()=>setChoosing(true)},h(Icon,{name:'database',size:15}),form.source?`${form.source.name} · ${form.source.remote?'真实数据库表':`v${form.source.currentVersion}`}`:'Choose table · 选择数据表',h(Icon,{name:'arrow',size:14})),
          form.mode==='query'&&h(React.Fragment,null,h('p',{className:'model-create-help'},'source 代表所选数据表。支持 SELECT、筛选、计算与分组聚合。'),h(SqlEditor,{value:form.sql,onChange:sql=>update({sql}),busy,onRun:()=>run(false)}),h('button',{type:'button',className:'data-browser-button',disabled:!valid||busy,onClick:()=>run(false)},busy?'运行中…':'运行查询预览')))),
        h('div',{className:'model-create-row'},h('span',null,'导入选项'),h('div',{className:'model-create-options'},
          h('label',null,h('input',{type:'checkbox',checked:form.importDimensions!==false,onChange:e=>update({importDimensions:e.target.checked})}),'将所有字段导入为维度'),
          h('label',null,h('input',{type:'checkbox',checked:form.importDescriptions!==false,disabled:form.importDimensions===false,onChange:e=>update({importDescriptions:e.target.checked})}),'导入字段说明'),
          h('small',{className:'model-create-help'},'导入数据源已有的字段说明；没有说明的字段保持空白。'))),
        h('div',{className:'model-create-general'},'GENERAL · 基本信息'),
        h('label',{className:'model-create-row'},h('span',null,'名称'),h('input',{required:true,maxLength:120,value:form.name,onChange:e=>update({name:e.target.value}),placeholder:'模型名称'})),
        h('label',{className:'model-create-row'},h('span',null,'业务描述'),h('textarea',{maxLength:200,rows:3,value:form.description,onChange:e=>update({description:e.target.value}),placeholder:'简短说明模型的业务用途；计算口径与验证结果分别记录'})),
        h('p',{className:'model-create-help'},'创建后进入 YAML 草稿，自动添加记录数指标。草稿保留在当前浏览器，可继续编辑或交给模型助手完善。'),
        error&&h('p',{role:'alert',className:'model-create-error'},error),h('button',{type:'submit',className:'data-browser-button primary',disabled:!valid||!form.name.trim()||busy},busy?'正在创建草稿…':'创建模型'))),
      preview&&h('section',{className:'model-create-preview','aria-label':'SQL 查询预览'},h('h3',null,`查询预览 · ${preview.rowCount} 行 · ${preview.columns.length} 列`),h(Grid,{snapshot:{label:'SQL 查询预览',columns:preview.columns.map(c=>({key:c.name,label:c.name})),rows:preview.rows,theme:appearance,scopeLabel:'前 100 行'}})),
      choosing&&h(TablePicker,{catalog,projectId,semanticProjectId,api,appearance,onSelect:source=>{update(selectFormSource(form,source));setChoosing(false);},onClose:()=>setChoosing(false)}));
  };
}
