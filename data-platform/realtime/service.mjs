import { setTimeout as pause } from 'node:timers/promises';
import { requireWorkspace } from '../contracts/index.mjs';
import { check } from '../connections/errors.mjs';
import { realtimeProviders } from './providers.mjs';

export class RealtimeService {
  constructor({pool,secrets,adapters=realtimeProviders,sinkFactory}) {
    this.pool=pool;this.secrets=secrets;this.adapters=adapters;this.sinkFactory=sinkFactory;this.running=new Map();
  }
  async migrate() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS catalog.realtime_sources (
      id text PRIMARY KEY,workspace_id text NOT NULL,connection_id text NOT NULL,provider text NOT NULL,
      name text NOT NULL,sink_credentials jsonb NOT NULL,status text NOT NULL DEFAULT 'stopped',
      stats jsonb NOT NULL DEFAULT '{}',last_error text,started_at timestamptz,stops_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(workspace_id,provider)
    )`);
  }
  async recover() {
    await this.pool.query("UPDATE catalog.realtime_sources SET status='interrupted',last_error='服务重启，采集已停止；已入库数据保留。重新开始默认接收当前数据，Wikimedia 可勾选断点补采。',updated_at=now() WHERE status IN ('running','connecting','retrying','stopping')");
  }
  scope(row){return JSON.stringify(['realtime',row.workspace_id,row.id]);}
  public(row) {
    const adapter=this.adapters[row.provider]??{};
    const observed=row.stats?.lastBatchEventAt??row.stats?.lastEventAt;
    const lagSeconds=observed?Math.max(0,Math.round((Date.now()-new Date(observed).getTime())/1000)):null;
    const active=['connecting','running','retrying'].includes(row.status);
    return {id:row.id,name:row.name,provider:row.provider,connectionId:row.connection_id,status:row.status,
      stats:row.stats,lastError:row.last_error,startedAt:row.started_at,stopsAt:row.stops_at,updatedAt:row.updated_at,
      query:adapter.query,trendQuery:adapter.trendQuery,table:adapter.table,retention:adapter.retention,endpoint:adapter.endpoint,
      description:adapter.description,sourceUrl:adapter.sourceUrl,supportsReplay:!!adapter.supportsReplay,
      lagSeconds,freshness:!active?'stopped':lagSeconds===null?'waiting':lagSeconds>(adapter.freshnessSeconds??300)?'delayed':'fresh'};
  }
  async list(workspaceId) {
    requireWorkspace(workspaceId);
    return (await this.pool.query('SELECT * FROM catalog.realtime_sources WHERE workspace_id=$1 ORDER BY id',[workspaceId])).rows.map(row=>this.public(row));
  }
  async get(workspaceId,id) {
    requireWorkspace(workspaceId);
    check(typeof id==='string'&&/^rt_[a-f0-9]{32}$/.test(id),'实时数据源 ID 无效。');
    const row=(await this.pool.query('SELECT * FROM catalog.realtime_sources WHERE workspace_id=$1 AND id=$2',[workspaceId,id])).rows[0];
    check(row,'实时数据源不存在或不属于当前工作区。','NOT_FOUND',404);return row;
  }
  async update(id,patch) {
    await this.pool.query(`UPDATE catalog.realtime_sources SET status=coalesce($2,status),stats=coalesce($3,stats),
      last_error=$4,updated_at=now() WHERE id=$1`,[id,patch.status??null,patch.stats?JSON.stringify(patch.stats):null,patch.error??null]);
  }
  async start(workspaceId,id,input={}) {
    const row=await this.get(workspaceId,id),minutes=input.minutes??60;
    check(Number.isInteger(minutes)&&minutes>=1&&minutes<=120,'每次采集时长须为 1–120 分钟。');
    const mode=input.mode??'live';
    check(['live','resume'].includes(mode),'采集模式须为 live 或 resume。');
    if(this.running.has(id))return this.public(row);
    check(this.adapters[row.provider],'此实时数据源适配器尚未接入。','PROVIDER_NOT_IMPLEMENTED');
    const controller=new AbortController(),entry={controller,promise:null};this.running.set(id,entry);
    try {
      await this.pool.query("UPDATE catalog.realtime_sources SET status='connecting',last_error=null,started_at=now(),stops_at=now()+($2 * INTERVAL '1 minute'),updated_at=now() WHERE id=$1",[id,minutes]);
      entry.promise=this.collect(row,entry,minutes,mode).catch(async()=>{await this.update(id,{status:'failed',error:'采集器运行失败，请检查服务后重试。'}).catch(()=>{});}).finally(()=>this.running.delete(id));
      return this.public(await this.get(workspaceId,id));
    }catch(error){this.running.delete(id);throw error;}
  }
  async stop(workspaceId,id) {
    await this.get(workspaceId,id);
    const entry=this.running.get(id);
    if(entry){await this.update(id,{status:'stopping'});entry.controller.abort();await entry.promise;}
    else await this.update(id,{status:'stopped'});
    return this.public(await this.get(workspaceId,id));
  }
  async collect(row,entry,minutes,mode='live') {
    const {signal}=entry.controller,adapter=this.adapters[row.provider];let sink,timer,failed=false;
    try {
      const config=await this.secrets.decrypt(row.sink_credentials,this.scope(row));
      sink=this.sinkFactory?this.sinkFactory(config,row.provider):adapter.createSink(config);await sink.acquire();
      timer=setTimeout(()=>entry.controller.abort(),minutes*60000);
      let state=await sink.state(),attempt=0;
      let nextCursor=adapter.supportsReplay&&mode==='live'?'':state.cursor;
      let stats={...row.stats,mode,retryCount:0};
      while(!signal.aborted) {
        let events=[],cursor=nextCursor,lastFlush=Date.now();
        const flush=async()=>{
          if(!events.length && cursor===state.cursor)return;
          const observed=events.map(e=>e.sourceTime??e.event_time).filter(Boolean).sort().at(-1);
          state=await sink.commit(events,cursor);nextCursor=state.cursor;events=[];lastFlush=Date.now();
          stats={...stats,batchId:String(state.batch_id),insertedTotal:Number(state.inserted_total),lastEventAt:state.last_event_at,lastIngestedAt:state.last_ingested_at,
            ...(observed?{lastBatchEventAt:observed}:{}),retryCount:0};
          await this.update(row.id,{status:signal.aborted?'stopping':'running',stats});
        };
        try {
          await this.update(row.id,{status:'connecting',stats});
          // Periodically reconnect even if the upstream stalls without closing.
          const streamSignal=adapter.streamTimeoutMs?AbortSignal.any([signal,AbortSignal.timeout(adapter.streamTimeoutMs)]):signal;
          for await(const frame of adapter.events({cursor:nextCursor,signal:streamSignal})) {
            if(signal.aborted)break;
            if(frame.type==='error')throw new Error('STREAM_ERROR');
            if(frame.id)cursor=frame.id;
            stats={...stats,lastCheckedAt:new Date().toISOString()};
            const change=adapter.normalize(frame);if(change)events.push(change);
            if(adapter.flushEachFrame||events.length>=200||Date.now()-lastFlush>=2000){await flush();attempt=0;}
          }
          await flush();
          if(!signal.aborted)throw new Error('STREAM_ENDED');
        }catch(error){
          // On stream failure, flush only complete received frames. A failed DB
          // commit never advances the durable cursor; replay is deduplicated.
          await flush();
          if(signal.aborted)break;
          attempt++;
          stats={...stats,retryCount:attempt};
          const reason=/^SOURCE_(HTTP_\d{3}|INVALID_[A-Z_]+|TOO_LARGE)$/.test(error.message)?error.message:'网络中断或读取超时';
          await this.update(row.id,{status:'retrying',stats,error:`${reason}；自动重试中，保留最后成功数据。`});
          await pause(Math.min(30000,1000*2**Math.min(attempt,5)),undefined,{signal}).catch(()=>{});
        }
      }
    }catch(error){failed=true;await this.update(row.id,{status:'failed',error:error.message==='COLLECTOR_BUSY'?'已有采集器占用此测试库。':'采集或入库失败；已提交数据保留，请检查数据库权限和网络。'});}
    finally {clearTimeout(timer);if(sink)await sink.close().catch(()=>{});if(!failed)await this.update(row.id,{status:'stopped'});}
  }
  async close(){await Promise.allSettled([...this.running.values()].map(entry=>{entry.controller.abort();return entry.promise;}));}
}
