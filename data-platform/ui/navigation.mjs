import { catalogSchemas } from './schemas.mjs';

/** Navigation consumes the browser's filtered catalog; it never changes the shared data service. */
export function createDirectoryNavigation(React, Icon) {
  const {createElement:h,useState}=React;
  return function DirectoryNavigation({catalog,section,projectId,selected,activity,onChoose,onFavorite,onBack,collapsed,onToggle}) {
    const [search,setSearch]=useState('');
    const files=section==='files';
    const datasets=catalog.datasets.filter(d=>d.workspaceId===(section==='workspace'?projectId:'default'));
    const matches=d=>`${d.name} ${d.description??''} ${(d.columns??[]).map(c=>c.name).join(' ')}`.toLowerCase().includes(search.toLowerCase());
    const groups=files?[['Files · 文件','file',catalog.files]]:[
      ['Views · 视图','table',[]],
      ['Models · 业务模型','model',section==='workspace'?(catalog.models??[]):[]],
      ['Tables · 数据表','table',datasets],
      ['Schemas · 数据库分组','folder',catalogSchemas(datasets)],
    ];
    const title=files?'工作区文件':section==='workspace'?'工作区数据':'示例数据';
    return h('aside',{className:`data-browser-directory${collapsed?' is-collapsed':''}`,'aria-label':'数据目录导航'},
      !collapsed&&h(React.Fragment,null,
        h('button',{className:'data-browser-overview',onClick:onBack,'aria-label':'返回数据目录'},h(Icon,{name:'back',size:14}),'概览'),
        h('h2',{className:'data-browser-section-title'},h('span',{className:'data-browser-section-icon'},h(Icon,{name:'database',size:16})),title),
        h('label',{className:'data-browser-directory-search'},h(Icon,{name:'search',size:14}),h('input',{'aria-label':'搜索目录',placeholder:'搜索目录',value:search,onChange:e=>setSearch(e.target.value)})),
        h('nav',{className:'data-browser-directory-scroll','aria-label':'数据对象'},...groups.map(([label,icon,items])=>{
          const visible=items.filter(matches);
          return h('section',{key:label,'aria-label':label},h('h3',null,label),
            ...visible.map(item=>h('div',{className:'data-browser-directory-row',key:item.id,'data-selected':item.id===selected},
              h('button',{className:'data-browser-directory-item',onClick:()=>onChoose(item),'aria-current':item.id===selected?'page':undefined,title:item.name},h(Icon,{name:icon,size:14}),h('span',null,item.name)),
              !files&&item.kind!=='schema'&&h('button',{className:'data-browser-favorite','aria-label':`${activity.favorites.includes(item.id)?'取消收藏':'收藏'} ${item.name}`,'aria-pressed':activity.favorites.includes(item.id),onClick:()=>onFavorite(item.id)},h(Icon,{name:'star',size:14})))),
            !visible.length&&h('p',{className:'data-browser-directory-empty'},search?'无匹配项':label.startsWith('Views')?'暂无视图':label.startsWith('Models')?'暂无模型':'暂无数据'));
        }))),
      h('button',{className:'data-browser-directory-toggle',onClick:onToggle,'aria-label':collapsed?'展开数据目录':'收起数据目录','aria-expanded':!collapsed,title:collapsed?'展开数据目录':'收起数据目录'},h(Icon,{name:collapsed?'expand':'collapse',size:15})));
  };
}
