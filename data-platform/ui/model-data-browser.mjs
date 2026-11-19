import css from './model-data-browser.css';
import {databaseDirectory,isDirectoryDataset} from './directory-data.mjs';

/** Read-only catalog/field adapter. Creating a model delegates to the workbench draft owner. */
export function createModelDataBrowser(React, Icon) {
  const {createElement:h,useState,useEffect,useMemo,useRef}=React;
  return function ModelDataBrowser({catalog,projectId,semanticProjectId,api,busy,hidden,onCreate,onCollapse,onSelect,modelForSource,activeSource}) {
    const [data,setData]=useState(catalog),[search,setSearch]=useState(''),[collapsed,setCollapsed]=useState({});
    const [selected,setSelected]=useState(null),[columnSearch,setColumnSearch]=useState(''),[detail,setDetail]=useState(null),[retry,setRetry]=useState(0);
    const [refreshing,setRefreshing]=useState(false),[catalogError,setCatalogError]=useState('');
    useEffect(()=>{if(activeSource?.id)setSelected(activeSource.id);},[activeSource?.id]);
    const refreshId=useRef(0);
    useEffect(()=>{setData(catalog);},[catalog]);
    useEffect(()=>()=>{refreshId.current++;},[]);
    const datasets=useMemo(()=>[...(data.remote?.catalog.schemas??[]).flatMap(schema=>schema.tables.map(table=>({id:`remote:${schema.name}:${table.name}`,name:table.name,workspaceId:projectId,remote:true,connectionId:data.remote.connection.id,provider:data.remote.connection.provider,databaseName:data.remote.catalog.database,physicalSchema:schema.name,physicalTable:table.physicalName??table.name,columns:table.columns,status:'ready',currentVersion:data.remote.connection.revision,displayDatabaseName:data.remote.catalog.database||data.remote.connection.name,displaySchemaName:schema.name}))),...data.datasets.filter(d=>isDirectoryDataset(d)&&[projectId,'default'].includes(d.workspaceId))],[data,projectId]);
    const directory=useMemo(()=>databaseDirectory(datasets,projectId,search),[datasets,projectId,search]);
    const source=datasets.find(d=>d.id===selected),key=source?`${source.id}:${source.currentVersion}`:null;
    const linked=source&&modelForSource?.(source),actionLabel=linked?(linked.form?'继续创建模型':'编辑模型'):'从此表创建模型';
    const current=detail?.key===key?detail:null;
    useEffect(()=>{
      let stale=false;
      setColumnSearch('');setDetail(null);
      if(source)(source.remote?Promise.resolve({columns:source.columns,status:'ready',version:source.currentVersion}):api.schema(source.id,source.currentVersion)).then(schema=>{
        if(!stale)setDetail({key,schema});
      }).catch(error=>{if(!stale)setDetail({key,error:error.message});});
      return()=>{stale=true;};
    },[key,retry,api]);
    async function refresh() {
      const own=++refreshId.current;setRefreshing(true);setCatalogError('');
      try{const next=await api.catalog(projectId,semanticProjectId);if(own===refreshId.current)setData(next);}
      catch(e){if(own===refreshId.current)setCatalogError(e.message);}
      finally{if(own===refreshId.current)setRefreshing(false);}
    }
    const toggle=id=>setCollapsed(all=>({...all,[id]:!all[id]}));
    const open=id=>!!search.trim()||!collapsed[id];
    const choose=id=>{setSelected(id);setColumnSearch('');onSelect?.(datasets.find(d=>d.id===id));};
    const fields=(current?.schema?.columns??[]).filter(c=>`${c.name} ${c.type}`.toLowerCase().includes(columnSearch.trim().toLowerCase()));
    const branch=(item,icon,label)=>h('button',{className:'model-data-branch','aria-label':`${label} ${item.name}`,'aria-expanded':open(item.id),onClick:()=>toggle(item.id)},
      h('span',{className:'model-data-chevron','data-open':open(item.id)},'›'),h(Icon,{name:icon,size:14}),h('span',null,item.name));
    return h('aside',{className:'model-data-browser',hidden,'aria-label':'工作台数据浏览器'},h('style',null,css),
      h('header',null,h('strong',null,'数据浏览器'),
        h('button',{'aria-label':'刷新数据库目录',title:'刷新目录',disabled:refreshing,onClick:refresh},h(Icon,{name:'refresh',size:14})),
        onCollapse&&h('button',{'aria-label':'收起工作台数据浏览器',onClick:onCollapse,title:'收起数据浏览器'},h(Icon,{name:'collapse',size:14}))),
      h('p',{className:'model-data-subtitle'},data.project?.sourceLabel??'项目绑定的数据源'),
      data.remoteError&&h('p',{className:'model-data-message',role:'alert'},`真实数据库结构读取失败：${data.remoteError}`),
      !datasets.length&&h('p',{className:'model-data-message'},'此来源尚无可选数据表。数据库连接可先在数据源中查询并保存结果，或通过模型助手建立模型；文件请先完成导入。'),
      h('label',{className:'model-data-search'},h(Icon,{name:'search',size:13}),h('input',{'aria-label':'搜索数据库和表',placeholder:'搜索表、Schema、字段',value:search,onChange:e=>setSearch(e.target.value)})),
      catalogError&&h('div',{className:'model-data-message',role:'alert'},catalogError),
      h('nav',{className:'model-data-tree','aria-label':'数据库目录','aria-busy':refreshing},...directory.map(database=>h('section',{key:database.id},
        branch(database,'database','数据库'),open(database.id)&&h('div',{className:'model-data-schemas'},...database.schemas.map(schema=>h('section',{key:schema.id},
          branch(schema,'folder','Schema'),open(schema.id)&&h('div',{className:'model-data-tables'},...schema.datasets.map(dataset=>h('button',{
            key:dataset.id,className:'model-data-table','data-dataset-id':dataset.id,'aria-label':`查看字段 ${dataset.name}`,'aria-current':dataset.id===selected?'true':undefined,
            title:[dataset.name,[dataset.databaseName,dataset.physicalSchema,dataset.physicalTable].filter(Boolean).join('.'),`v${dataset.currentVersion}`].join('\n'),onClick:()=>choose(dataset.id)
          },h(Icon,{name:'table',size:13}),h('span',null,dataset.name))))))))),
        !directory.length&&h('p',{className:'model-data-empty'},search?'没有匹配的数据表':'暂无已登记的数据表')),
      selected&&!onSelect&&h('section',{className:'model-data-detail','aria-label':'数据表字段','aria-busy':!!source&&!current},
        h('header',null,h('strong',{title:source?.name},source?.name??'数据表已不可用'),h('button',{'aria-label':'关闭字段面板',title:'关闭字段面板',onClick:()=>setSelected(null)},'×')),
        source?h(React.Fragment,null,
          h('p',{className:'model-data-path',title:[source.databaseName,source.physicalSchema,source.physicalTable].filter(Boolean).join('.')},[source.physicalSchema,source.physicalTable].filter(Boolean).join('.')||source.name),
          h('div',{className:'model-data-actions'},h('span',null,source.remote?'真实数据库表':`v${source.currentVersion}`,current?.schema&&` · ${current.schema.columns.length} 列`),h('button',{
            className:'model-data-create',disabled:busy||!current?.schema||current.schema.status!=='ready','aria-label':actionLabel,onClick:()=>onCreate({...source,columns:current.schema.columns,currentVersion:current.schema.version})
          },linked?(linked.form?'继续创建':'编辑模型'):'+ 创建模型')),
          h('label',{className:'model-data-search'},h(Icon,{name:'search',size:13}),h('input',{'aria-label':'搜索数据表字段',placeholder:'搜索字段',value:columnSearch,onChange:e=>setColumnSearch(e.target.value)})),
          !current&&h('p',{className:'model-data-message',role:'status'},'正在加载字段…'),
          current?.error&&h('div',{className:'model-data-message',role:'alert'},current.error,h('button',{onClick:()=>setRetry(n=>n+1)},'重试加载字段')),
          current?.schema&&h(React.Fragment,null,h('dl',{className:'model-data-columns'},...fields.map(column=>h('div',{key:column.name},h('dt',{title:column.name},column.name),h('dd',{title:column.type},column.type)))),
            !fields.length&&h('p',{className:'model-data-message'},columnSearch?'没有匹配的字段':'暂无字段'),h('footer',null,source.remote?'字段来自连接结构快照；关联基数仍需查询验证':'字段类型来自共享数据目录'))
        ):h('p',{className:'model-data-message'},'该表已不在当前目录中，请选择其他表。')));
  };
}
