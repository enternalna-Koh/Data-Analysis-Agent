import { createHash } from 'node:crypto';
import { compareText, normalizeText } from './normalizer.mjs';

const b2b = new Set('wholesale wholesaler wholesalers supplier suppliers manufacturer manufacturers factory factories oem odm bulk distributor distributors exporter exporters custom moq china private_label'.split(' '));
const purchase = new Set('buy price cost cheap best top review reviews online for_sale near_me'.split(' '));
const stop = new Set(['a','an','the','of','for','from','with','in','and','to','by','s']);
const materials = new Set(['glass','plastic','silicone','aluminum','bamboo','cotton','stainless_steel']);
const scenes = new Set(['outdoor','indoor','camping','kitchen','commercial','industrial']);
const tokens = text => normalizeText(text).match(/[\p{L}\p{N}]+/gu)??[];
const phrase = value => ` ${tokens(value).join(' ')} `;
const matches = (text,condition) => condition!=='  '&&text.includes(condition);
const terms = values => (values??[]).map(phrase);

function entityFor(keyword) {
  const combined = tokens(keyword).join(' ').replace(/\b(private label|for sale|near me|stainless steel)\b/g,value=>value.replace(' ','_'));
  const entity = [], modifiers = new Set(); let b2b_flag = false;
  for (const token of combined.split(' ').filter(Boolean)) {
    if (b2b.has(token)||purchase.has(token)) {
      b2b_flag ||= b2b.has(token); modifiers.add(token.replaceAll('_',' '));continue;
    }
    if (materials.has(token)||scenes.has(token)||/^\d+(?:oz|ml|l|mm|cm|in|kg|w|v|pcs)$/.test(token)) modifiers.add(token.replaceAll('_',' '));
    if (!stop.has(token)) entity.push(token.replaceAll('_',' '));
  }
  return {entity_text:entity.join(' '),modifier_tags:[...modifiers].sort(compareText),b2b_flag};
}
function features(entity) {
  const words = [...new Set(entity.split(' '))];
  const result = new Map();
  for (const word of words) {
    result.set(`w:${word}`,1);
    const chars = [...`^${word}$`];
    for (let i=0;i+2<chars.length;i++) result.set(`g:${chars.slice(i,i+3).join('')}`,0.35);
  }
  return result;
}
function similarity(a,b) {
  if (a.vector.size>b.vector.size) [a,b]=[b,a];
  let dot=0;
  for (const [key,value] of a.vector) dot+=value*(b.vector.get(key)??0);
  return dot/(a.norm*b.norm);
}

export function clusterKeywords(rows,filters={}, {similarityThreshold=0.38,minClusterSize=2,maxClusters=200}={}) {
  const branded=terms(filters.brandTerms), excluded=terms(filters.excludeTerms), included=terms(filters.includeTerms);
  const groups = new Map(), exact = new Map(), exceptions = [];
  const seeds = (filters.productSeedGroups??[]).map(({name,patterns})=>({label:name.trim(),patterns:terms(patterns)}));
  const add = (map,key,label,row) => {
    if (!map.has(key)) map.set(key,{label,rows:[]});
    map.get(key).rows.push(row);
  };
  for (const original of rows) {
    const row = {...original,...entityFor(original.keyword_norm)};
    const query = phrase(row.keyword_norm);
    const reason = branded.some(term=>matches(query,term))?'BRAND_TERM'
      : excluded.some(term=>matches(query,term))?'EXCLUDED_TERM'
      : included.length&&!included.some(term=>matches(query,term))?'NOT_INCLUDED'
      : filters.minVolume!==undefined&&(row.volume===null||row.volume<filters.minVolume)?'MIN_VOLUME'
      : filters.maxKd!==undefined&&(row.kd===null||row.kd>filters.maxKd)?'MAX_KD'
      : filters.intents?.length&&!row.intent.some(tag=>filters.intents.includes(tag))?'INTENT_FILTER'
      : row.opportunity_score===null?'NO_SCORABLE_FACTOR':null;
    if (reason) {exceptions.push({row:row.source_row,keyword:row.keyword_raw,reason});continue;}
    const seed = seeds.find(({patterns})=>patterns.some(term=>matches(query,term)));
    if (seed) add(groups,`seed:${seed.label}`,seed.label,row);
    else if (row.entity_text) add(exact,row.entity_text,row.entity_text,row);
    else exceptions.push({row:row.source_row,keyword:row.keyword_raw,reason:'NO_PRODUCT_ENTITY'});
  }

  const df = new Map();
  const documents = [...exact.values()].sort((a,b)=>compareText(a.label,b.label));
  for (const group of documents) {
    group.vector = features(group.label);
    for (const key of group.vector.keys()) df.set(key,(df.get(key)??0)+1);
  }
  const leaders = new Map();
  for (const group of documents) {
    let length2 = 0;
    for (const [key,factor] of group.vector) {
      const value = factor*(1+Math.log((1+documents.length)/(1+df.get(key))));
      group.vector.set(key,value); length2+=value*value;
    }
    group.norm=Math.sqrt(length2);
    // shortcut: skip crowded token postings (exact matches already grouped); use an indexed neighbour search if measured recall needs it.
    const keys = [...group.vector.keys()].filter(key=>key.startsWith('w:')&&df.get(key)<=128);
    const candidates = new Set(keys.flatMap(key=>leaders.get(key)??[]));
    let best = null,bestScore=similarityThreshold;
    for (const candidate of candidates) {
      const score = similarity(group,candidate);
      if (score>=bestScore&&(score>bestScore||!best||compareText(candidate.label,best.label)<0)) {best=candidate;bestScore=score;}
    }
    if (best) for (const row of group.rows) best.rows.push(row);
    else {
      for (const key of keys) {if (!leaders.has(key)) leaders.set(key,[]);leaders.get(key).push(group);}
      groups.set(`entity:${group.label}`,group);
    }
  }
  const ranked = [...groups].map(([key,group])=>({key,label:group.label,rows:group.rows,
    source:key.startsWith('seed:')?'seed_rule':group.rows.length>=minClusterSize?'tfidf_cluster':'longtail'}))
    .sort((a,b)=>Number(b.source==='seed_rule')-Number(a.source==='seed_rule')||b.rows.length-a.rows.length||compareText(a.key,b.key));
  if (ranked.length>maxClusters) {
    const rest = ranked.splice(maxClusters-1);
    ranked.push({key:'overflow',label:'未归类长尾（汇总）',rows:rest.flatMap(group=>group.rows),source:'longtail'});
  }
  return {exceptions,groups:ranked.map(({key,label,rows,source})=>{
    const id = `cluster_${createHash('sha256').update(key).digest('hex').slice(0,24)}`;
    return {id,label,source,bucket:key==='overflow',rows:rows.map(row=>({...row,cluster_id:id,cluster_label:label,cluster_source:source}))};
  })};
}

export const b2bFor = keyword => entityFor(keyword).b2b_flag;
