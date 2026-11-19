import {modelYaml} from '../models/yaml.mjs';

export const isModelDraft=entry=>!!entry&&(!entry.model||!!entry.form||entry.text!==entry.clean);

/** Reconcile external/agent writes without rebasing or replacing an unsaved editor. */
export function reconcileModelEntries(entries,models,semanticProjectId) {
  let next=entries;
  const put=(key,value)=>{if(next===entries)next={...entries};next[key]=value;};
  for(const model of models??[]) {
    if(model.semanticProjectId!==semanticProjectId)continue;
    const current=entries[model.id];
    if(current?.model?.version>=model.version)continue;
    if(current&&isModelDraft(current)) {
      if(current.remoteVersion!==model.version)put(model.id,{...current,remoteVersion:model.version});
      continue;
    }
    const text=modelYaml(model);
    put(model.id,{key:model.id,model,text,clean:text,semanticProjectId});
  }
  return next;
}

export function modelEditorContext({projectId,semanticProject,entry}) {
  return {
    projectId,workspaceId:projectId,semanticProjectId:semanticProject.id,semanticProjectName:semanticProject.name,
    modelId:entry?.model?.id??null,version:entry?.model?.version??null,expectedVersion:entry?.model?.version??null,
    draftId:entry?.builderTargetDraftId??entry?.key??null,dirty:isModelDraft(entry),text:entry?.text??'',
    editorMode:entry?.form?'create':entry?'yaml':'empty',
    name:entry?.name??entry?.model?.name??(entry?.form?(entry.form.name||'新建模型草稿'):semanticProject.name),
    ...(entry?.remoteVersion?{remoteVersion:entry.remoteVersion}:{}),
    ...(entry?.form||entry?.origin?{creationDraft:entry.form??entry.origin}:{}),
  };
}
