import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

// Public transport snapshot feed. This adapter never accepts a caller-supplied URL.
export const YOUBIKE_URL='https://tcgbusfs.blob.core.windows.net/dotapp/youbike/v2/youbike_immediate.json';
export const YOUBIKE_SOURCE='https://data.gov.taipei/dataset/detail?id=c6bc8aed-557d-41d5-bfb1-8da24f78f2fb';
export const YOUBIKE_SQL=`SELECT s."站点编号", d."站点名称", d."行政区", d."地址",
  s."总车位", s."可借车辆", s."可还车位", s."运营状态", s."缺车站点", s."满位站点",
  s."源更新时间", s."入库时间"
FROM public."站点状态" s
JOIN public."站点资料" d ON s."站点编号"=d."站点编号"
ORDER BY s."缺车站点" DESC, d."行政区", s."站点编号"`;
export const YOUBIKE_TREND_SQL=`SELECT "采集时间", "站点数", "可借车辆总数", "可还车位总数", "缺车站点数", "满位站点数", "源更新时间"
FROM public."采集批次" ORDER BY "批次编号" DESC LIMIT 60`;

function timestamp(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value))throw new Error('SOURCE_INVALID_TIMESTAMP');
  const time=new Date(value.replace(' ','T')+'+08:00');
  if(!Number.isFinite(time.getTime()))throw new Error('SOURCE_INVALID_TIMESTAMP');
  return time.toISOString();
}
export function normalizeStations(payload){
  if(!Array.isArray(payload)||!payload.length||payload.length>10000)throw new Error('SOURCE_INVALID_PAYLOAD');
  const ids=new Set();
  const rows=payload.map(r=>{
    if(typeof r.sno!=='string'||!/^\d{1,30}$/.test(r.sno)||ids.has(r.sno))throw new Error('SOURCE_INVALID_STATION');
    ids.add(r.sno);
    const text=(v,max)=>{if(typeof v!=='string'||!v||v.length>max)throw new Error('SOURCE_INVALID_FIELD');return v;};
    const number=(v,min,max)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max)throw new Error('SOURCE_INVALID_NUMBER');return v;};
    const integer=v=>{number(v,0,10000);if(!Number.isInteger(v))throw new Error('SOURCE_INVALID_NUMBER');return v;};
    if(!['0','1'].includes(r.act))throw new Error('SOURCE_INVALID_STATUS');
    const capacity=integer(r.Quantity??r.quantity??r.total??r.tot),bikes=integer(r.available_rent_bikes),docks=integer(r.available_return_bikes);
    // Do not infer trips from inventory changes: rebalancing and maintenance also change counts.
    return {id:r.sno,name:text(r.sna,300),district:text(r.sarea,100),address:text(r.ar,1000),
      latitude:number(r.latitude,-90,90),longitude:number(r.longitude,-180,180),capacity,bikes,docks,
      active:r.act==='1',empty:r.act==='1'&&bikes===0?1:0,full:r.act==='1'&&docks===0?1:0,
      eventTime:timestamp(r.infoTime??r.mday),sourceTime:timestamp(r.srcUpdateTime??r.updateTime)};
  }).sort((a,b)=>a.id.localeCompare(b.id));
  const cursor=createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  return {rows,cursor,sourceTime:rows.reduce((m,r)=>r.sourceTime>m?r.sourceTime:m,'')};
}
export async function* youbikeEvents({signal,fetcher=fetch,intervalMs=60000}={}){
  while(!signal?.aborted){
    const response=await fetcher(YOUBIKE_URL,{signal:AbortSignal.any([signal??new AbortController().signal,AbortSignal.timeout(20000)]),redirect:'error',headers:{accept:'application/json','user-agent':'DSH-Realtime-Test/1.0'}});
    if(!response.ok)throw new Error('SOURCE_HTTP_'+response.status);
    const reader=response.body.getReader();let bytes=0;const chunks=[];
    try{while(true){const {value,done}=await reader.read();if(done)break;bytes+=value.length;if(bytes>8*1024*1024)throw new Error('SOURCE_TOO_LARGE');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    const snapshot=normalizeStations(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    yield {type:'snapshot',id:snapshot.cursor,snapshot};
    await pause(intervalMs,undefined,{signal});
  }
}
