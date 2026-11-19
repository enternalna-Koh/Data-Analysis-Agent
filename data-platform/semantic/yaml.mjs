import {parseDocument,stringify,LineCounter} from 'yaml';
import {modelYaml} from '../models/yaml.mjs';

export function workflowYaml(run){
  if(!run.candidate)return '';
  return run.kind==='remote'?stringify({type:'semantic_candidate',...run.candidate},{lineWidth:100}):modelYaml({...run.candidate,...(run.publishTarget?.modelId?{id:run.publishTarget.modelId}:{})});
}
export function readCandidateYaml(text){
  if(typeof text!=='string'||text.length>100000)throw new Error('候选 YAML 最多 100000 字符。');
  const doc=parseDocument(text,{uniqueKeys:true,lineCounter:new LineCounter()});
  if(doc.errors.length)throw new Error(doc.errors[0].message);
  const value=doc.toJS({maxAliasCount:0});
  if(!value||value.type!=='semantic_candidate')throw new Error('远端候选 YAML 必须包含 type: semantic_candidate。');
  const {type,...candidate}=value;return candidate;
}
