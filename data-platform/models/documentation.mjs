// Editorial checks apply at write boundaries only. Reading or validating an
// older model must not rewrite its documentation or invalidate evidence hashes.
export const documentationLimits=Object.freeze({model:200,field:120,businessDefinitions:2000});
const fail=message=>{throw Object.assign(new Error(message),{code:'SEMANTIC_DOCUMENTATION_INVALID',status:400});};
export function validateDocumentation(input){
  if(!input||typeof input!=='object'||Array.isArray(input))fail('需要模型定义。');
  const descriptions=[['description',input.description??'',documentationLimits.model],
    ...(Array.isArray(input.dimensions)?input.dimensions:[]).filter(d=>d&&typeof d==='object').map((d,i)=>[`dimensions[${i}].description`,d.description??'',documentationLimits.field]),
    ...Object.entries(input.dimensionDescriptions??{}).map(([name,text])=>[`dimensionDescriptions[${JSON.stringify(name)}]`,text,documentationLimits.field]),
    ...(Array.isArray(input.measures)?input.measures:[]).map((m,i)=>[`measures[${i}].description`,m?.description??'',documentationLimits.field])];
  for(const [field,text,max] of descriptions){
    if(typeof text!=='string'||text.includes('\0'))fail(`${field} 须为业务描述文本。`);
    if(text.length>max)fail(`${field} 最多 ${max} 字符，只写简短业务含义；计算口径移至 businessDefinitions，数据量、对账数值和校验经过保留在 analysisReport/validation/evidence。未保存或截断原文。`);
  }
  const business=input.businessDefinitions??'';
  if(typeof business!=='string'||business.length>documentationLimits.businessDefinitions||business.includes('\0'))fail('businessDefinitions 最多 2000 字符，只保留必要业务口径；验证明细保留在 analysisReport/validation/evidence。未保存或截断原文。');
  // Detect only identical paragraphs. Do not infer equivalence, remove sentences,
  // or silently discard business constraints under a generic deduplication rule.
  const paragraph=text=>text.trim().replace(/\s+/g,' ');
  const described=new Set(descriptions.flatMap(([,text])=>text.split(/\r?\n+/).map(paragraph)).filter(text=>text.length>=20));
  const seen=new Set();
  for(const text of business.split(/\r?\n+/).map(paragraph).filter(text=>text.length>=20)){
    if(described.has(text)||seen.has(text))fail('businessDefinitions 包含与 description 或自身完全重复的整段；请将业务含义保留在 description，业务口径只写一次。未自动删改原文。');
    seen.add(text);
  }
}
