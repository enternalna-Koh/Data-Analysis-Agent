// An ingestion adapter, not a SQL database driver. Endpoint is deliberately fixed.
export const WIKIMEDIA_URL = 'https://stream.wikimedia.org/v2/stream/recentchange';
export const WIKIMEDIA_SQL = `SELECT date_trunc('minute', ingested_at) AS minute,
  count(*) AS events, count(DISTINCT wiki) AS wikis
FROM public.recent_changes
WHERE ingested_at >= (SELECT max(ingested_at) FROM public.recent_changes) - INTERVAL '30 minutes'
GROUP BY 1 ORDER BY 1`;
export const WIKIMEDIA_DETAIL_SQL = `SELECT ingested_at AS "入库时间", event_time AS "事件发生时间",
  wiki AS "站点", title AS "页面标题", event_type AS "事件类型", bot AS "机器人"
FROM public.recent_changes ORDER BY ingested_at DESC, event_id DESC LIMIT 100`;

export class SSEDecoder {
  constructor() { this.pending=''; this.data=[]; this.id=''; this.type='message'; this.bytes=0; this.decoder=new TextDecoder(); }
  push(chunk) {
    this.pending += this.decoder.decode(chunk,{stream:true});
    if(this.pending.length>262144)throw new Error('SSE_FRAME_TOO_LARGE');
    const output=[];
    let end;
    while((end=this.pending.indexOf('\n'))>=0) {
      const line=this.pending.slice(0,end).replace(/\r$/,'');this.pending=this.pending.slice(end+1);
      this.bytes+=line.length;
      if(this.bytes>262144)throw new Error('SSE_FRAME_TOO_LARGE');
      if(!line) {
        if(this.data.length)output.push({id:this.id,type:this.type,data:this.data.join('\n')});
        this.data=[];this.type='message';this.bytes=0;continue;
      }
      if(line.startsWith(':'))continue;
      const colon=line.indexOf(':');const key=colon<0?line:line.slice(0,colon), value=colon<0?'':line.slice(colon+1).replace(/^ /,'');
      if(key==='data')this.data.push(value);
      if(key==='event')this.type=value;
      if(key==='id'&&!value.includes('\0')&&value.length<16000)this.id=value;
    }
    return output;
  }
}

export function normalizeChange(frame) {
  if(frame.type!=='message')return null;
  let event;try{event=JSON.parse(frame.data);}catch{return null;}
  if(!event || event.meta?.domain==='canary')return null;
  const id=event.meta?.id;
  const time=Number(event.timestamp);
  if(typeof id!=='string'||id.length>128||typeof event.wiki!=='string'||event.wiki.length>100||!Number.isFinite(time)||time<=0||time>8640000000000)return null;
  const field=(value,max)=>typeof value==='string'?value.slice(0,max):'';
  return {event_id:id,wiki:event.wiki,title:field(event.title,2048),event_type:field(event.type,32),
    event_time:new Date(time*1000).toISOString(),bot:event.bot===true,
    namespace:Number.isSafeInteger(event.namespace)?event.namespace:null,
    old_length:Number.isSafeInteger(event.length?.old)?event.length.old:null,
    new_length:Number.isSafeInteger(event.length?.new)?event.length.new:null};
}

export async function* wikimediaEvents({cursor='',signal,fetcher=fetch}={}) {
  const response=await fetcher(WIKIMEDIA_URL,{signal,redirect:'error',headers:{accept:'text/event-stream',
    'user-agent':'DSH-Realtime-Test/1.0 (local analytics testing)',...(cursor?{'last-event-id':cursor}:{})}});
  if(!response.ok||!response.headers.get('content-type')?.includes('text/event-stream'))throw new Error('STREAM_UNAVAILABLE');
  const parser=new SSEDecoder(),reader=response.body.getReader();
  try {while(true){const {value,done}=await reader.read();if(done)break;for(const frame of parser.push(value))yield frame;}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export const realtimeAdapters = Object.freeze({wikimedia:{events:wikimediaEvents,normalize:normalizeChange,endpoint:WIKIMEDIA_URL}});
