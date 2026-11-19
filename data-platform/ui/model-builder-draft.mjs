import {lineDiff} from './model-review.mjs';
import {modelYaml} from '../models/yaml.mjs';

/** Explicit import into an isolated editor entry; never overwrite a user's changed draft. */
export function importBuilderDraft(entries,draft,semanticProjectId){
  if(draft.semanticProjectId!==semanticProjectId)throw new Error('草稿不属于当前项目。');
  const key=draft.id,prior=entries[key];
  if(prior&&prior.text!==prior.builderYaml)throw new Error('此构建草稿有本地修改，已保留；请先复制或处理修改再载入。');
  return {...entries,[key]:{key,model:draft.model??null,text:draft.yaml,clean:draft.model?modelYaml(draft.model):'',
    name:draft.name,semanticProjectId,origin:draft.origin,sourceKind:draft.sourceKind,
    builderYaml:draft.yaml,builderTargetDraftId:draft.targetDraftId,builderRevision:draft.revision,
    builderValidationPassed:draft.validation?.passed===true,builderValidatedAt:draft.savedAt}};
}

export function createBuilderDraftReview(React){
  const {createElement:h,useState}=React;
  return function BuilderDraftReview({draft,onClose,onLoad}){
    const [tab,setTab]=useState('yaml');
    const diff=lineDiff(draft.baseYaml,draft.yaml);
    return h('dialog',{className:'model-publication-dialog model-builder-review','aria-label':'构建草稿',ref:node=>{if(node&&!node.open)node.showModal();},onCancel:e=>{e.preventDefault();onClose();}},
      h('h2',null,`${draft.name} · 构建草稿 r${draft.revision}`),h('p',null,draft.summary),
      h('p',null,`已保存草稿 · ${draft.validation?.passed?'程序检查通过':'未通过校验'} · 尚未发布`),
      h('nav',{'aria-label':'草稿详情'},...['yaml','diff','evidence'].map(id=>h('button',{key:id,className:'data-browser-button','aria-pressed':tab===id,onClick:()=>setTab(id)},({yaml:'YAML',diff:'变更 Diff',evidence:'SQL 与验证证据'})[id]))),
      tab==='yaml'?h('pre',null,draft.yaml):tab==='diff'?h('pre',null,...diff.map((line,i)=>h('span',{key:i,style:{display:'block',color:line.kind==='add'?'#167344':line.kind==='remove'?'#ad3434':undefined}},`${line.kind==='add'?'+':line.kind==='remove'?'-':' '} ${line.text}`))):
        h('section',null,...(draft.validation?.warnings??[]).map((w,i)=>h('p',{key:i},w)),...(draft.validation?.evidence??[]).map((e,i)=>h('details',{key:i,open:true},h('summary',null,`${e.check} · ${e.executedAt??''}`),h('pre',null,e.sql),h('pre',null,JSON.stringify({rows:e.rows,rowCount:e.rowCount,hasMore:e.hasMore,truncated:e.truncated,queryId:e.queryId},null,2))))),
      h('footer',null,h('button',{className:'data-browser-button',onClick:onClose},'关闭'),h('button',{className:'data-browser-button primary',onClick:()=>onLoad(draft)},'载入编辑器')));
  };
}
