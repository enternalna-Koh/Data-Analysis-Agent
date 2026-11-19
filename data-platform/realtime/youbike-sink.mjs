import { PostgresEventSink, demoSchema } from './postgres-sink.mjs';

export const youbikeSchema=demoSchema+`
CREATE TABLE IF NOT EXISTS public."站点资料" (
 "站点编号" text PRIMARY KEY,"站点名称" text NOT NULL,"行政区" text NOT NULL,"地址" text NOT NULL,
 "纬度" double precision NOT NULL,"经度" double precision NOT NULL,"资料更新时间" timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS public."采集批次" (
 "批次编号" bigint PRIMARY KEY,"内容摘要" text UNIQUE NOT NULL,"采集时间" timestamptz NOT NULL,
 "源更新时间" timestamptz NOT NULL,"站点数" integer NOT NULL,"可借车辆总数" bigint NOT NULL,
 "可还车位总数" bigint NOT NULL,"缺车站点数" integer NOT NULL,"满位站点数" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS public."站点状态历史" (
 "批次编号" bigint REFERENCES public."采集批次"("批次编号") ON DELETE CASCADE,
 "站点编号" text REFERENCES public."站点资料"("站点编号"),"总车位" integer NOT NULL,
 "可借车辆" integer NOT NULL,"可还车位" integer NOT NULL,"运营状态" text NOT NULL,
 "缺车站点" integer NOT NULL,"满位站点" integer NOT NULL,
 "站点更新时间" timestamptz NOT NULL,"源更新时间" timestamptz NOT NULL,"入库时间" timestamptz NOT NULL,
 PRIMARY KEY("批次编号","站点编号")
);
CREATE TABLE IF NOT EXISTS public."站点状态" (LIKE public."站点状态历史" INCLUDING ALL);
COMMENT ON TABLE public."站点资料" IS 'YouBike 官方站点目录。站点编号唯一；名称、行政区和地址保留官方中文。';
COMMENT ON TABLE public."站点状态" IS '最近一次完整官方快照，每站一行。容量和库存是时点值，不能跨批次求和解释为骑行量。';
COMMENT ON TABLE public."站点状态历史" IS '每个采集批次、每个站点一行；通过批次编号与站点编号组成唯一粒度。仅保留最近100个批次。';
COMMENT ON TABLE public."采集批次" IS '相同内容不重复落库。时间采用带时区时间戳；官方原始时间为UTC+8。';
COMMENT ON COLUMN public."站点状态"."缺车站点" IS '运营中且可借车辆为0，标记1；其他情况为0。';
COMMENT ON COLUMN public."站点状态"."满位站点" IS '运营中且可还车位为0，标记1；其他情况为0。';
COMMENT ON COLUMN public."站点状态"."总车位" IS '官方Quantity；可借车辆加可还车位不一定等于总车位，可能存在维护车位。';
`;

export class YouBikeSink extends PostgresEventSink {
  async commit(events,cursor){
    const snapshot=events.at(-1);
    if(!snapshot)return this.state();
    const client=await this.pool.connect();
    try{
      await client.query('BEGIN');
      const state=(await client.query('SELECT * FROM public.ingest_state WHERE id=1 FOR UPDATE')).rows[0];
      if(state.cursor===cursor || (state.last_event_at && new Date(snapshot.sourceTime)<state.last_event_at)){
        await client.query('COMMIT');return state;
      }
      const batch=String(BigInt(state.batch_id)+1n),rows=snapshot.rows;
      const prior=await client.query('SELECT 1 FROM public."采集批次" WHERE "内容摘要"=$1',[cursor]);
      if(prior.rowCount){await client.query('COMMIT');return state;}
      await client.query(`INSERT INTO public."站点资料"
        SELECT id,name,district,address,latitude,longitude,now() FROM jsonb_to_recordset($1::jsonb)
        AS r(id text,name text,district text,address text,latitude float8,longitude float8)
        ON CONFLICT("站点编号") DO UPDATE SET "站点名称"=EXCLUDED."站点名称","行政区"=EXCLUDED."行政区",
        "地址"=EXCLUDED."地址","纬度"=EXCLUDED."纬度","经度"=EXCLUDED."经度","资料更新时间"=EXCLUDED."资料更新时间"`,[JSON.stringify(rows)]);
      const sum=key=>rows.reduce((n,r)=>n+r[key],0);
      await client.query('INSERT INTO public."采集批次" VALUES($1,$2,now(),$3,$4,$5,$6,$7,$8)',[batch,cursor,snapshot.sourceTime,rows.length,sum('bikes'),sum('docks'),sum('empty'),sum('full')]);
      await client.query(`INSERT INTO public."站点状态历史"
        SELECT $2,id,capacity,bikes,docks,CASE WHEN active THEN '运营中' ELSE '暂停运营' END,empty,full_count,"eventTime","sourceTime",now()
        FROM jsonb_to_recordset($1::jsonb) AS r(id text,capacity int,bikes int,docks int,active boolean,empty int,full_count int,"eventTime" timestamptz,"sourceTime" timestamptz)`,[JSON.stringify(rows.map(({full,...r})=>({...r,full_count:full}))),batch]);
      await client.query('DELETE FROM public."站点状态"');
      await client.query('INSERT INTO public."站点状态" SELECT * FROM public."站点状态历史" WHERE "批次编号"=$1',[batch]);
      // Bound whole snapshots so every retained batch stays complete for modeling.
      await client.query('DELETE FROM public."采集批次" WHERE "批次编号" IN (SELECT "批次编号" FROM public."采集批次" ORDER BY "批次编号" DESC OFFSET 100)');
      const result=(await client.query(`UPDATE public.ingest_state SET cursor=$1,batch_id=$2,last_event_at=$3,
        last_ingested_at=now(),inserted_total=inserted_total+$4 WHERE id=1 RETURNING *`,[cursor,batch,snapshot.sourceTime,rows.length])).rows[0];
      await client.query('COMMIT');return result;
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }
}
