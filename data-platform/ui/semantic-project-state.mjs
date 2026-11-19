/** Directory state shared by publication, project cards and the model detail view. */
export const emptySemanticView=Object.freeze({search:'',sort:'asc',filter:'all'});

export function semanticDirectory(catalog,projectId,view=emptySemanticView,favorites=[]){
  const search=(view.search??'').trim().toLocaleLowerCase();
  const match=value=>`${value.name} ${value.description??''} ${value.sourceLabel??''}`.toLocaleLowerCase().includes(search);
  const compare=(a,b)=>((view.sort==='desc'?-1:1)*a.name.localeCompare(b.name,'zh-CN',{numeric:true}))||a.id.localeCompare(b.id);
  const models=(catalog.models??[]).filter(model=>model.semanticProjectId===projectId);
  return {
    models,
    shown:models.filter(match).filter(model=>view.filter!=='favorites'||favorites.includes(model.id)).sort(compare),
    projects:(catalog.semanticProjects??[]).filter(match).sort(compare),
  };
}

export function mergePublishedModel(catalog,saved){
  const prior=(catalog.models??[]).find(model=>model.id===saved.id);
  const model=prior?.version>saved.version?prior:saved;
  const models=[...(catalog.models??[]).filter(item=>item.id!==model.id),model];
  return {...catalog,models,semanticProjects:(catalog.semanticProjects??[]).map(project=>project.id===model.semanticProjectId?{...project,modelCount:models.filter(item=>item.semanticProjectId===project.id).length}:project)};
}

export function currentCatalogModel(catalog,selected){
  if(selected?.kind!=='model')return selected;
  const latest=catalog.models?.find(model=>model.id===selected.id);
  return latest&&latest.version>=selected.version?latest:selected;
}

export function semanticProjectStatus(project,modelCount=project.modelCount??0){
  if(!project.source||project.sourceStatus==='unbound')return {state:'unbound',label:'待绑定'};
  if(project.sourceStatus==='unavailable')return {state:'unavailable',label:'来源不可用'};
  return {state:modelCount?'published':'draft',label:modelCount?'已发布':'草稿'};
}
