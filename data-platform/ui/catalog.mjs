import { visibleActivity } from './activity.mjs';
import { catalogSchemas } from './schemas.mjs';

const number = value => Number(value??0).toLocaleString('zh-CN');
const description = dataset => dataset.source?.kind==='analysis-snapshot'?'来自已有分析数据的固定版本':dataset.description || '工作区共享数据';
const actionNames = {preview:'查看预览',gw:'GW 分析',briefer:'Briefer 笔记本'};
function when(time) {
  const minutes=Math.max(0,Math.floor((Date.now()-time)/60000));
  if(minutes<1)return '刚刚';if(minutes<60)return `${minutes} 分钟前`;
  if(minutes<1440)return `${Math.floor(minutes/60)} 小时前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

/** A grouped catalog and persistent activity shortcuts; independent of the editor. */
export function createCatalog(React, Icon) {
  const {createElement:h,useState}=React;
  return function Catalog({catalog,section,projectId,search,onSearch,loading,activity,onChoose,onFavorite,onCreateModel}) {
    const [filter,setFilter]=useState('all'),[sort,setSort]=useState('name'),[descending,setDescending]=useState(false);
    const files=section==='files';
    const rows=(files?catalog.files:catalog.datasets.filter(d=>d.workspaceId===(section==='workspace'?projectId:'default')))
      .filter(d=>`${d.name} ${d.id} ${d.description??''} ${(d.columns??[]).map(c=>c.name).join(' ')}`.toLowerCase().includes(search.toLowerCase()))
      .filter(d=>filter==='all'||filter==='favorites'&&activity.favorites.includes(d.id)||filter==='ready'&&d.status==='ready')
      .sort((a,b)=>{
        const cmp=sort==='name'?a.name.localeCompare(b.name,'zh-CN',{numeric:true}):sort==='rows'?Number(a.rowCount??a.sizeBytes??0)-Number(b.rowCount??b.sizeBytes??0):new Date(a.versionCreatedAt??a.createdAt??0)-new Date(b.versionCreatedAt??b.createdAt??0);
        return (descending?-1:1)*cmp || a.id.localeCompare(b.id);
      });
    const grouped=Map.groupBy(rows,d=>files?'Files · 文件':'Tables · 数据表');
    const models=section==='workspace'?(catalog.models??[]).filter(m=>`${m.name} ${m.description}`.toLowerCase().includes(search.toLowerCase())).filter(m=>filter!=='favorites'||activity.favorites.includes(m.id)):[];
    const schemas=files?[]:catalogSchemas(catalog.datasets.filter(d=>d.workspaceId===(section==='workspace'?projectId:'default'))).filter(s=>`${s.name} ${s.databaseName}`.toLowerCase().includes(search.toLowerCase())||s.datasets.some(d=>rows.includes(d)));
    const {recent,favorites}=visibleActivity(activity,[...catalog.datasets,...(catalog.models??[])]);
    const title=files?'工作区文件':section==='workspace'?'工作区数据':'示例数据';
    const favoriteButton=d=>h('button',{className:'data-browser-favorite','aria-label':`${activity.favorites.includes(d.id)?'取消收藏':'收藏'} ${d.name}`,'aria-pressed':activity.favorites.includes(d.id),onClick:()=>onFavorite(d.id),title:activity.favorites.includes(d.id)?'取消收藏':'收藏'},h(Icon,{name:'star',size:16}));
    const shortcut=(d,extra)=>h('div',{className:'data-browser-shortcut',key:d.id},
      h('button',{onClick:()=>onChoose(d),title:d.name},h(Icon,{name:d.kind==='model'?'model':'table',size:15}),h('span',null,h('strong',null,d.name),extra&&h('small',null,extra))),favoriteButton(d));
    return h('div',{className:'data-browser-catalog'},
      h('section',{className:'data-browser-results','aria-label':title},
        h('h2',{className:'data-browser-section-title'},h('span',{className:'data-browser-section-icon'},h(Icon,{name:files?'file':'database',size:18})),title),
        h('div',{className:'data-browser-tools'},
          h('label',{className:'data-browser-search'},h(Icon,{name:'search',size:15}),h('input',{'aria-label':'搜索数据',placeholder:files?'搜索文件':'搜索数据、字段',value:search,onChange:e=>onSearch(e.target.value)})),
          h('label',{className:'data-browser-filter'},h(Icon,{name:'filter',size:14}),h('select',{'aria-label':'筛选数据',value:filter,onChange:e=>setFilter(e.target.value)},h('option',{value:'all'},'全部'),!files&&h('option',{value:'favorites'},'已收藏'),h('option',{value:'ready'},'可用数据'))),
          h('div',{className:'data-browser-sort'},h('select',{'aria-label':'数据排序',value:sort,onChange:e=>setSort(e.target.value)},h('option',{value:'name'},'名称'),h('option',{value:'updated'},'更新时间'),h('option',{value:'rows'},files?'文件大小':'行数')),h('button',{'aria-label':descending?'改为升序':'改为降序',onClick:()=>setDescending(v=>!v),title:descending?'降序':'升序'},descending?'↓':'↑'))),
        h('div',{className:'data-browser-results-scroll','data-testid':'catalog-results'},
          !loading&&!files&&!search&&filter==='all'&&h('section',{className:'data-browser-group','aria-label':'Views · 视图'},h('h3',null,'Views · 视图'),h('p',{className:'data-browser-view-empty'},'暂无视图')),
          !loading&&section==='workspace'&&(filter==='all'||models.length>0)&&h('section',{className:'data-browser-group','aria-label':'Models · 业务模型'},
            h('h3',null,'Models · 业务模型',h('span',null,models.length),filter==='all'&&h('button',{className:'data-browser-model-create',onClick:onCreateModel},'+ 新建模型')),
            ...models.map(m=>h('article',{className:'data-browser-entry',key:m.id},h('button',{className:'data-browser-item',onClick:()=>onChoose(m)},h('strong',null,m.name),h('p',null,m.description||'统一业务维度与指标口径'),h('div',{className:'data-browser-entry-meta'},h(Icon,{name:'columns',size:14}),`${m.dimensions.length} 个维度 · ${m.measures.length} 个指标 · v${m.version}`)),favoriteButton(m))),
            !models.length&&!search&&h('p',{className:'data-browser-model-empty'},'尚无业务模型。选择数据集，保存维度和指标口径后，可供 GW 与 Briefer 使用。')),
          loading?h('p',{role:'status',className:'data-browser-muted'},'正在读取数据目录…'):rows.length===0?(models.length||schemas.length&&filter==='all'?null:h('p',{className:'data-browser-empty-list'},search?'没有匹配的结果':filter==='favorites'?'暂无收藏的数据':'暂无数据，可通过右上角导入。')):
          [...grouped].map(([label,items])=>h('section',{className:'data-browser-group',key:label,'aria-label':label},h('h3',null,label,h('span',null,items.length)),...items.map(d=>h('article',{className:'data-browser-entry',key:d.id},
            h('button',{className:'data-browser-item',onClick:()=>onChoose(d)},h('strong',null,d.name),h('p',null,files?(d.mimeType??'工作区原始文件'):description(d)),h('div',{className:'data-browser-entry-meta'},h('span',null,h(Icon,{name:files?'file':'columns',size:14}),files?`${Math.ceil(Number(d.sizeBytes??0)/1024)} KB`:`${d.columns?.length??0} 列`),!files&&h('span',null,`${number(d.rowCount)} 行`),h('span',null,`v${d.currentVersion??d.version}`))),!files&&favoriteButton(d))))),
          !loading&&schemas.length>0&&filter==='all'&&h('section',{className:'data-browser-group','aria-label':'Schemas · 数据库分组'},h('h3',null,'Schemas · 数据库分组',h('span',null,schemas.length)),...schemas.map(s=>h('article',{className:'data-browser-entry',key:s.id},h('button',{className:'data-browser-item',onClick:()=>onChoose(s)},h('strong',null,h(Icon,{name:'folder',size:14}),' ',s.name),h('p',null,s.databaseName),h('div',{className:'data-browser-entry-meta'},`${s.datasets.length} 个已登记数据表`))))))),
      h('aside',{className:'data-browser-activity','aria-label':'数据使用记录'},
        h('section',{'aria-label':'最近使用的数据'},h('h2',{className:'data-browser-section-title'},h('span',{className:'data-browser-section-icon'},h(Icon,{name:'recent',size:18})),'最近使用'),
          recent.length?h('div',{className:'data-browser-shortcuts'},...recent.slice(0,6).map(row=>shortcut(row.dataset,`${actionNames[row.action]??'查看数据'} · ${when(row.usedAt)}`))):h('p',{className:'data-browser-empty-activity'},'尚无使用记录，打开数据后会显示在这里。')),
        h('section',{'aria-label':'收藏的数据'},h('h2',{className:'data-browser-section-title'},h('span',{className:'data-browser-section-icon'},h(Icon,{name:'star',size:18})),'收藏'),
          favorites.length?h('div',{className:'data-browser-shortcuts'},...favorites.map(d=>shortcut(d))):h('p',{className:'data-browser-empty-activity'},'暂无收藏的数据'))));
  };
}
