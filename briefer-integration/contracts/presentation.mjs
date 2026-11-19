// App-owned presentation intent, independent of the editor and execution engine.
export const presentationSchema = {
  type:'object',additionalProperties:false,required:['role','purpose'],
  properties:{
    role:{type:'string',enum:['preparation','verification','result','caveat']},
    purpose:{type:'string',minLength:1,maxLength:300,description:'此块为何需要存在；正式结果说明它为用户提供的价值。'},
    question:{type:'string',minLength:1,maxLength:500,description:'正式结果必须明确回答的用户问题。'},
    evidenceOutputIds:{type:'array',maxItems:12,items:{type:'string',minLength:36,maxLength:36},description:'当前同一 Notebook 中已验证、完整且未过期的固定输出 UUID；Markdown 正式结论必须提供。'},
  },
  description:'可选的块展示约定。preparation/verification 收起准备过程；result 展示答案；caveat 展示影响判断的限制。元数据不证明结论逻辑正确。',
};
export function validatePresentation(value,{language}={}) {
  const fail=(message,code='INVALID_PRESENTATION')=>{throw Object.assign(new Error(message),{code,status:400,details:{}})};
  if(!value||typeof value!=='object'||Array.isArray(value))fail('presentation 必须为对象。');
  if(Object.keys(value).some(key=>!Object.hasOwn(presentationSchema.properties,key)))fail('presentation 包含未支持的字段。');
  if(!presentationSchema.properties.role.enum.includes(value.role))fail('展示用途须为 preparation、verification、result 或 caveat。');
  for(const [key,max] of [['purpose',300],['question',500]])if(key==='purpose'||value[key]!==undefined){
    if(typeof value[key]!=='string'||!value[key].trim()||value[key].length>max)fail(`${key} 须为 1–${max} 字符且不能为空白。`);
  }
  if(value.role==='result'&&!value.question?.trim())fail('正式结果必须填写它回答的 question。');
  if(value.evidenceOutputIds!==undefined){
    const ids=value.evidenceOutputIds;
    if(!Array.isArray(ids)||ids.length>12||ids.some(id=>typeof id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))||new Set(ids).size!==ids.length)fail('evidenceOutputIds 须为最多 12 个不重复的真实固定输出 UUID。');
  }
  if(language==='markdown'&&value.role==='result'&&!value.evidenceOutputIds?.length)fail('Markdown 正式结论必须引用已验证的固定输出 evidenceOutputIds。','PRESENTATION_EVIDENCE_REQUIRED');
  return value;
}
export const presentationVisibilitySchema={type:'object',additionalProperties:false,properties:{codeHidden:{type:'boolean',description:'仅 SQL/Python：隐藏代码。'},resultHidden:{type:'boolean',description:'仅 SQL/Python：隐藏结果。'},collapsed:{type:'boolean',description:'仅 Markdown：收起 preparation/verification 说明；正式结论和 caveat 不能收起。'}},description:'仅显式请求时修改展示开关；省略保留用户选择。正式结果表可设 codeHidden=true、resultHidden=false。GW 使用其 display.collapsed。'};
export function validatePresentationVisibility(value,{language,role}={}){
  if(value===undefined)return;
  const invalid=message=>{throw Object.assign(new Error(message),{code:'INVALID_PRESENTATION_VISIBILITY',status:400,details:{}})};
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.entries(value).some(([key,value])=>!Object.hasOwn(presentationVisibilitySchema.properties,key)||typeof value!=='boolean'))invalid('visibility 只接受 codeHidden、resultHidden、collapsed 布尔值。');
  if(language&&!['python','sql'].includes(language)&&(value.codeHidden!==undefined||value.resultHidden!==undefined))invalid('codeHidden 和 resultHidden 只用于 SQL/Python 单元格。');
  if(language&&language!=='markdown'&&value.collapsed!==undefined)invalid('collapsed 只用于 Markdown；SQL/Python 使用 codeHidden/resultHidden，GW 使用 display.collapsed。');
  if(['caveat','result'].includes(role)&&value.collapsed===true)invalid('正式结论和影响判断的 caveat 提示不能收起。');
}
