import {check} from '../contracts/index.mjs';

const MAX_CONNECTIONS=20,MAX_RECORDS=6000,MAX_FIELDS=40,MAX_BYTES=32000;
const short=(value,limit=400)=>typeof value==='string'?value.slice(0,limit):'';
const available=value=>value?.aiExcluded!==true&&value?.aiEnabled!==false;
const text=value=>String(value??'').normalize('NFKC').replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase();
// A small, explainable vocabulary, not embeddings or a claim of semantic certainty.
const vocabulary=[
  ['sales',['销售','营收','收入','账单','发票','sales','sale','revenue','order','orders','invoice','invoices']],
  ['amount',['金额','总额','销售额','费用','amount','total','price','subtotal','cost','totalprice','unitprice','extendedprice']],
  ['customer',['客户','顾客','customer','customers','client','clients','buyer','customerid']],
  ['geography',['地域','地区','国家','区域','地理','country','countries','region','regions','nation','nations','geography','billingcountry','shippingcountry']],
  ['time',['月份','月度','每月','上月','上个月','时间','日期','年度','date','month','monthly','year','time','timestamp','orderdate','invoicedate','shipdate']],
  ['product',['产品','商品','品类','product','products','category','categories','item','items']],
  ['quantity',['数量','销量','quantity','units','count']],
  ['employee',['员工','雇员','employee','employees','staff']],
  ['genre',['音乐类型','音乐流派','曲风','genre','genres']],
];
const stop=new Set(['find','show','compare','comparison','data','dataset','table','tables','source','sources','by','for','the','of','and','in','a','an','from','with','to','can','me','about','database','postgres','postgresql','sql','sqlite','mysql']);
const chineseStop=new Set(['帮忙','帮我','寻找','找到','支持','查看','观察','统计','分析','查询','比较','对比','相关','按照','哪些','什么','数据','数据库','数据表','数据源','来源','表格','字段','所在','需要','进行','可以','能够','看看','请问','显示','这个','那个','一些','所有','还有','以及','结果','如何']);
const chineseWords=new Intl.Segmenter('zh',{granularity:'word'});
const contains=(haystack,needle)=>/[\p{Script=Han}]/u.test(needle)?haystack.includes(needle):haystack.split(/[^\p{L}\p{N}]+/u).includes(needle);
export function discoveryTerms(query){
  const normalized=text(query),terms=[],known=new Set();
  for(const [key,aliases] of vocabulary)if(aliases.some(alias=>contains(normalized,alias))){terms.push({key,aliases,queryTerms:aliases.filter(alias=>contains(normalized,alias))});for(const alias of aliases)known.add(alias);}
  for(const token of normalized.split(/[^\p{L}\p{N}]+/u))if(token.length>=2&&!stop.has(token)&&!known.has(token)&&!/[\p{Script=Han}]/u.test(token))terms.push({key:token,aliases:[token],queryTerms:[token]});
  // Retain unknown business words even beside known aliases. Mark alias spans
  // first so Segmenter cannot count part of 销售额/上个月 as a second requirement.
  const covered=new Uint8Array(normalized.length);
  for(const alias of known)if(/[\p{Script=Han}]/u.test(alias))for(let i=normalized.indexOf(alias);i!==-1;i=normalized.indexOf(alias,i+alias.length))covered.fill(1,i,i+alias.length);
  const literalKeys=new Set();
  // Explicitly separated words preserve the user's complete literal (for
  // example 机器人), even when the dictionary segmenter splits it into pieces.
  for(const match of normalized.matchAll(/[\p{L}\p{N}]+/gu)){
    const segment=match[0],index=match.index;
    if(segment.length<2||!/^\p{Script=Han}+$/u.test(segment)||chineseStop.has(segment)||covered.slice(index,index+segment.length).some(Boolean))continue;
    if(!literalKeys.has(segment)){literalKeys.add(segment);terms.push({key:segment,aliases:[segment],queryTerms:[segment],literal:true});}
    covered.fill(1,index,index+segment.length);
  }
  for(const {segment,index,isWordLike} of chineseWords.segment(normalized)){
    if(!isWordLike||segment.length<2||!/[\p{Script=Han}]/u.test(segment)||chineseStop.has(segment)||literalKeys.has(segment))continue;
    if(covered.slice(index,index+segment.length).every(Boolean))continue;
    literalKeys.add(segment);terms.push({key:segment,aliases:[segment],queryTerms:[segment],literal:true});
  }
  return terms.slice(0,30);
}
const exactName=value=>{check(typeof value==='string'&&value.length>0&&value.length<=512,'INVALID_CATALOG_METADATA','目录名称格式无效');return value;};
// A catalog relation is not a validated query. PostgreSQL connects to one
// database and accepts schema.table; Snowflake uses database.schema.table.
// Quote each whole identifier so dots, spaces and quotes never become syntax.
function sqlRelation(record){
  if(record.kind!=='table')return undefined;
  const {database,schema,table}=record.reference;
  const parts=record.provider==='postgresql'?[schema,table]:record.provider==='snowflake'?[database,schema,table]:null;
  if(!parts||parts.some(part=>typeof part!=='string'||!part.length||part.includes('\0')))return undefined;
  return parts.map(part=>`"${part.replaceAll('"','""')}"`).join('.');
}
const timestamp=value=>typeof value==='string'&&value.length<=64?value:null;
const fieldsOf=columns=>(Array.isArray(columns)?columns:[]).filter(c=>c&&available(c)).map(c=>({name:exactName(typeof c==='string'?c:c.name??c.key),type:short(c.type??c.sourceType??'unknown',80),description:short(c.description??c.comment,240)}));
function rank(candidate,terms,connectionContext,preferDatabase=false){
  const fields=candidate.fields;
  const searchable=[{on:'name',value:candidate.name,weight:6},{on:'description',value:candidate.description,weight:4},...fields.map(f=>({on:`field:${f.name}`,value:f.name,weight:3})),...fields.filter(f=>f.logicalName).map(f=>({on:`field-label:${f.name}`,value:f.logicalName,weight:3})),...fields.filter(f=>f.description).map(f=>({on:`field-description:${f.name}`,value:f.description,weight:2}))];
  const matchedOn=[];
  for(const term of terms){
    let best=null;
    for(const entry of searchable){const matched=term.aliases.find(alias=>contains(text(entry.value),alias));if(matched&&(!best||entry.weight>best.weight))best={term:term.key,queryTerms:term.queryTerms,alias:matched,on:entry.on,weight:entry.weight};}
    if(best)matchedOn.push(best);
  }
  if(!matchedOn.length)return null;
  // Time/location alone cannot identify sales/other business subjects. Return
  // those partial candidates for clarification, never silently choose them.
  const subjects=terms.filter(t=>t.literal||['sales','customer','product','employee'].includes(t.key));
  const subjectMatched=!subjects.length||subjects.every(t=>matchedOn.some(m=>m.term===t.key));
  const contextMatch=candidate.kind==='notebook_output'||connectionContext.has(candidate.reference.connectionId);
  const score=matchedOn.reduce((sum,m)=>sum+m.weight,0)+(contextMatch?0.5:0)+(preferDatabase&&candidate.kind==='table'?1:0);
  const matchedFields=new Set(matchedOn.map(m=>m.on.replace(/^field(?:-description|-label)?:/,'')));
  const orderedFields=[...fields.filter(f=>matchedFields.has(f.name)),...fields.filter(f=>!matchedFields.has(f.name))];
  return {...candidate,fields:orderedFields.slice(0,MAX_FIELDS),fieldCount:fields.length,fieldsTruncated:fields.length>MAX_FIELDS,score,matchedOn:matchedOn.map(({weight,...m})=>m),contextMatch,subjectMatched,matchedConceptCount:matchedOn.length};
}
function pickContext(service,args){
  if(args.documentId)return {documentId:args.documentId,reason:'explicit_document'};
  const ids=[...new Set(service.publicViews(args.projectId).filter(view=>view.online&&view.documentId).map(view=>view.documentId))];
  return ids.length===1?{documentId:ids[0],reason:'unique_online_notebook'}:{documentId:null,reason:ids.length?'multiple_online_notebooks':'no_online_notebook'};
}
export async function discoverData(service,args,options={}){
  check(typeof args.query==='string'&&args.query.trim().length>0&&args.query.length<=500,'INVALID_QUERY','业务描述须为 1–500 个字符');
  const limit=args.limit??8;check(Number.isInteger(limit)&&limit>=1&&limit<=20,'INVALID_LIMIT','候选数量须为 1–20');
  const terms=discoveryTerms(args.query),errors=[],missingCatalogs=[],records=[],context=pickContext(service,args),contextConnections=new Set(),excludedDatasetFields=new Map();
  const preferDatabase=!!args.connectionId||/数据库|数据表|\b(?:sql|postgres(?:ql)?|mysql|sqlite|database)\b/i.test(args.query);
  let truncated=false;
  const deadline=Date.now()+(options.discoveryDeadlineMs??20000);
  const metadata=async action=>{
    const remaining=deadline-Date.now();check(remaining>0,'CATALOG_TIMEOUT','目录读取已超时',{},504);
    let timer;
    try{return await Promise.race([Promise.resolve().then(action),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error('目录读取已超时'),{code:'CATALOG_TIMEOUT'})),Math.min(remaining,options.discoveryCallTimeoutMs??4000));})]);}
    finally{clearTimeout(timer);}
  };
  const error=(scope,cause,reference={})=>errors.push({scope,...reference,code:/^[A-Z][A-Z0-9_]{0,79}$/.test(cause?.code??'')?cause.code:'CATALOG_UNAVAILABLE',message:'无法读取此范围的目录或上下文；未查询业务数据。'});
  const add=record=>{
    for(const value of Object.values(record.reference)){
      check(value===null||value===undefined||typeof value==='string'||typeof value==='number'&&Number.isFinite(value),'INVALID_CATALOG_METADATA','目录引用格式无效');
      if(typeof value==='string')exactName(value);
    }
    record.catalogCapturedAt=timestamp(record.catalogCapturedAt);
    const relation=sqlRelation(record);if(relation)record.sqlRelation=relation;
    if(records.length<MAX_RECORDS)records.push(record);else truncated=true;
  };
  let connections=[];
  try{connections=await metadata(()=>service.connectionCatalog(args.projectId));}catch(cause){error('connections',cause);}
  connections=connections.filter(({workspaceId,connection})=>{
    if(![args.projectId,'default'].includes(workspaceId)||connection.workspaceId&&connection.workspaceId!==workspaceId){error('connection_scope',{code:'PROJECT_SCOPE'});return false;}
    return available(connection);
  });
  if(args.connectionId)check(connections.some(c=>c.connection.id===args.connectionId),'CONNECTION_NOT_FOUND','当前项目无权访问此数据连接',{},403);
  const selected=args.connectionId?connections.filter(c=>c.connection.id===args.connectionId):connections;
  if(selected.length>MAX_CONNECTIONS)truncated=true;

  if(context.documentId){
    // Read validates document ownership at the native adapter; never inspect an
    // arbitrary project's Notebook to improve relevance.
    const document=await metadata(()=>service.adapter.call('read',{projectId:args.projectId,documentId:context.documentId},options));
    context.title=short(document.title,160);context.revision=document.revision;
    for(const block of document.blocks??[]){const connection=connections.find(c=>block.dataSourceId===`platform:${c.workspaceId}:${c.connection.id}`);if(connection)contextConnections.add(connection.connection.id);}
    if(!args.connectionId)try{
      const catalog=await metadata(()=>service.adapter.call('outputs.list',{projectId:args.projectId,documentId:context.documentId},options));
      // Do not promote every historical snapshot into competing candidates.
      const byProducer=new Map(),blockIds=new Set((document.blocks??[]).map(block=>block.id));
      for(const output of catalog.outputs??[])if(available(output)&&blockIds.has(output.producerBlockId)){
        const key=`${output.producerBlockId}:${output.name}`,previous=byProducer.get(key);
        if(!previous||String(output.executedAt??'')>String(previous.executedAt??''))byProducer.set(key,output);
      }
      for(const output of byProducer.values()){
        add({kind:'notebook_output',name:short(output.name,160),description:'当前 Notebook 的固定输出；是否可复用须核对 freshness。',reference:{documentId:context.documentId,producerBlockId:output.producerBlockId,outputId:output.outputId,outputName:output.name},fields:fieldsOf(output.columns),catalogCapturedAt:output.executedAt??null,freshness:{stale:typeof output.stale==='boolean'?output.stale:null,ownership:output.outputOwnershipHint??'unverified',completeness:output.completeness??'unknown',truncated:output.truncated===true,verified:output.stale===false&&output.completeness==='complete'&&output.truncated!==true&&['explicit-python','sql-result'].includes(output.outputOwnershipHint)}});
      }
    }catch(cause){error('notebook_outputs',cause,{documentId:context.documentId});}
  }

  for(const {workspaceId,connection} of selected.slice(0,MAX_CONNECTIONS)){
    const reference={workspaceId,connectionId:connection.id};
    if(!service.shared?.getConnectionSchema){missingCatalogs.push({...reference,reason:'schema_reader_unavailable'});continue;}
    try{
      add({kind:'connection',name:short(connection.name,160),description:short(connection.description),reference,provider:short(connection.provider,40),fields:[],catalogCapturedAt:connection.lastRefreshAt??null});
      const catalog=await metadata(()=>service.shared.getConnectionSchema(workspaceId,connection.id));
      check(!catalog.connectionId||catalog.connectionId===connection.id,'PROJECT_SCOPE','目录连接不匹配',{},403);
      const liveRegistered=connection.id==='builtin-postgres'&&catalog.catalogMode==='registered-datasets'&&typeof catalog.observedAt==='string'&&Number.isFinite(Date.parse(catalog.observedAt));
      const capturedAt=catalog.refreshedAt??(liveRegistered?catalog.observedAt:null);
      if((!catalog.refreshedAt&&!liveRegistered)||!catalog.schemas?.length)missingCatalogs.push({...reference,reason:'not_refreshed',catalogCapturedAt:capturedAt});
      const builtinTables=[];
      for(const schema of catalog.schemas??[]){
        if(!available(schema))continue;
        for(const table of schema.tables??[]){
          if(!available(table))continue;
          if(table.workspaceId&&![args.projectId,'default'].includes(table.workspaceId)){error('table_scope',{code:'PROJECT_SCOPE'},reference);continue;}
          // Built-in connections authorize registered business datasets only.
          // Resolve their physical SQL identifiers instead of suggesting logical
          // labels (e.g. InvoiceId) as actual storage columns (e.g. c1).
          if(connection.builtin){if(table.datasetId)builtinTables.push({schema,table});continue;}
          add({kind:'table',name:short(table.name,160),description:short(table.description??table.comment),reference:{...reference,database:catalog.database??null,schema:schema.name,table:table.name},connectionName:short(connection.name,160),connectionDescription:short(connection.description),provider:short(connection.provider,40),fields:fieldsOf(table.columns),catalogCapturedAt:catalog.refreshedAt??null});
        }
      }
      const remaining=Math.max(0,MAX_RECORDS-records.length);
      if(builtinTables.length>remaining)truncated=true;
      // Independent metadata reads have a small bound and share the discovery
      // deadline. One stale or inaccessible dataset must not hide healthy ones.
      for(let i=0;i<Math.min(builtinTables.length,remaining);i+=8){
        const batch=builtinTables.slice(i,Math.min(i+8,remaining));
        const resolved=await Promise.all(batch.map(async({schema,table})=>{
          try{
            check(service.shared.getSchema,'SCHEMA_READER_UNAVAILABLE','数据集字段目录不可用。');
            const dataset=await metadata(()=>service.shared.getSchema(table.datasetId,table.version??table.datasetVersion??table.currentVersion));
            check(dataset.id===table.datasetId&&[args.projectId,'default'].includes(dataset.workspaceId)&&(!table.workspaceId||dataset.workspaceId===table.workspaceId),'PROJECT_SCOPE','数据表不属于授权目录。',{},403);
            if(!available(dataset)||dataset.source?.kind==='model-result'||dataset.source?.documentId)return null;
            check(Number.isInteger(dataset.version)&&dataset.version>0,'INVALID_CATALOG_METADATA','数据表缺少固定版本。');
            check(dataset.physicalSchema===schema.name&&(!table.physicalName||dataset.physicalTable===table.physicalName),'CATALOG_STALE','数据表物理版本变化，请刷新连接目录。',{},409);
            const excluded=new Set((table.columns??[]).filter(column=>!available(column)).flatMap(column=>[column.name,column.physicalName].filter(Boolean)));
            for(const name of excludedDatasetFields.get(dataset.id)??[])excluded.add(name);
            excludedDatasetFields.set(dataset.id,excluded);
            const columns=(dataset.columns??[]).filter(column=>available(column)&&!excluded.has(column.name)&&!excluded.has(column.physicalName)).map(column=>({name:exactName(column.physicalName??column.name),logicalName:exactName(column.name),type:short(column.sourceType??column.type??'unknown',80),description:short(column.description??column.comment,240)}));
            return {kind:'table',name:short(table.name??dataset.name,160),description:short(table.description??table.comment??dataset.description),reference:{...reference,database:catalog.database??null,schema:exactName(dataset.physicalSchema),table:exactName(dataset.physicalTable)},datasetRef:{workspaceId:dataset.workspaceId,datasetId:dataset.id,datasetVersion:dataset.version},connectionName:short(connection.name,160),connectionDescription:short(connection.description),provider:short(connection.provider,40),fields:columns,catalogCapturedAt:capturedAt};
          }catch(cause){error('builtin_table_schema',cause,{...reference,datasetId:table.datasetId});return null;}
        }));
        for(const table of resolved)if(table)add(table);
      }
    }catch(cause){error('connection_schema',cause,reference);}
  }

  if(!args.connectionId){
    for(const workspaceId of [...new Set([args.projectId,'default'])]){
      if(!service.shared?.listDatasets)continue;
      try{for(const dataset of await metadata(()=>service.shared.listDatasets(workspaceId))){
        if(dataset.workspaceId!==workspaceId){error('dataset_scope',{code:'PROJECT_SCOPE'});continue;}
        if(!available(dataset))continue;
        const excluded=excludedDatasetFields.get(dataset.id);
        add({kind:'dataset',name:short(dataset.name,160),description:short(dataset.description),reference:{workspaceId,datasetId:dataset.id,datasetVersion:dataset.version??dataset.currentVersion},fields:fieldsOf((dataset.columns??[]).filter(column=>!excluded?.has(column.name)&&!excluded?.has(column.physicalName))),catalogCapturedAt:dataset.updatedAt??dataset.createdAt??null});
      }}catch(cause){error('datasets',cause,{workspaceId});}
    }
    if(service.shared?.listModels)try{for(const model of await metadata(()=>service.shared.listModels(args.projectId))){
      if(model.workspaceId!==args.projectId){error('model_scope',{code:'PROJECT_SCOPE'});continue;}
      if(!available(model))continue;
      add({kind:'model',name:short(model.name,160),description:short(model.description),reference:{workspaceId:args.projectId,modelId:model.id,modelVersion:model.version},fields:[...fieldsOf(model.dimensions),...fieldsOf((model.measures??[]).map(m=>({...m,type:'number'})))],catalogCapturedAt:model.updatedAt??null});
    }}catch(cause){error('models',cause,{workspaceId:args.projectId});}
  }

  const ranked=records.map(candidate=>rank(candidate,terms,contextConnections,preferDatabase)).filter(Boolean).sort((a,b)=>b.score-a.score||a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name));
  const top=ranked[0],near=top?ranked.filter(c=>c.score>=top.score*0.82&&(!top.subjectMatched||c.subjectMatched)):[];
  // A file dataset and its registered SQL table are two access forms of one
  // source, not two competing business meanings that require a user decision.
  const sourceKey=c=>{const d=c.kind==='dataset'?c.reference:c.datasetRef;return d?JSON.stringify([d.workspaceId,d.datasetId,d.datasetVersion]):JSON.stringify([c.kind,c.reference]);};
  const insufficient=top&&(!top.subjectMatched||top.matchedConceptCount<Math.ceil(terms.length*0.6)||top.kind==='connection');
  const status=!top?'no_match':new Set(near.map(sourceKey)).size>1||insufficient?'ambiguous':'matches';
  const candidates=ranked.slice(0,limit).map(({subjectMatched,...candidate})=>candidate);
  const value={query:args.query,status,candidates,totalMatches:ranked.length,context,missingCatalogs:missingCatalogs.slice(0,30),errors:errors.slice(0,30),truncated:truncated||ranked.length>limit||missingCatalogs.length>30||errors.length>30,matching:'explainable_keywords',readOnly:true,evidenceLimits:['metadata_only_no_rows','sqlRelation_is_a_catalog_relation_name_not_a_validated_full_query','primary_foreign_keys_and_join_cardinality_not_verified','metric_definition_and_currency_not_verified']};
  if(status!=='matches')value.clarification=status==='no_match'?'未找到有依据的数据来源。请提供业务名称、数据源或相关字段；也请核对缺失的目录。':'存在多个近似来源或业务字段证据不足。请确认候选来源、指标口径和时间/地域字段，再编写 SQL。';
  while(Buffer.byteLength(JSON.stringify(value))>MAX_BYTES){
    const candidate=value.candidates.find(c=>c.fields.length>4);
    if(candidate){candidate.fields=candidate.fields.slice(0,Math.max(4,Math.floor(candidate.fields.length/2)));candidate.fieldsTruncated=true;}
    else if(value.candidates.length>1)value.candidates.pop();else break;
    value.truncated=true;
  }
  return value;
}
