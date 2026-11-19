import pg from 'pg';

export const demoSchema = `
CREATE TABLE IF NOT EXISTS public.recent_changes (
 event_id text PRIMARY KEY, wiki text NOT NULL, title text NOT NULL, event_type text NOT NULL,
 event_time timestamptz NOT NULL, bot boolean NOT NULL, namespace integer,
 old_length bigint, new_length bigint, ingested_at timestamptz NOT NULL DEFAULT now(), batch_id bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS recent_changes_time ON public.recent_changes(event_time DESC);
CREATE TABLE IF NOT EXISTS public.ingest_state (
 id integer PRIMARY KEY CHECK(id=1), cursor text NOT NULL DEFAULT '', batch_id bigint NOT NULL DEFAULT 0,
 last_event_at timestamptz, last_ingested_at timestamptz, inserted_total bigint NOT NULL DEFAULT 0
);
INSERT INTO public.ingest_state(id) VALUES(1) ON CONFLICT DO NOTHING;
`;

export class PostgresEventSink {
  constructor(config) {
    this.pool=new pg.Pool({...config,max:2,connectionTimeoutMillis:10000,idleTimeoutMillis:10000,
      statement_timeout:15000,application_name:'DSH_REALTIME_INGEST'});
    this.pool.on('error',()=>{});
  }
  async acquire() {
    this.lease=await this.pool.connect();
    const locked=(await this.lease.query("SELECT pg_try_advisory_lock(72749103) AS locked")).rows[0].locked;
    if(!locked) {this.lease.release();this.lease=null;throw new Error('COLLECTOR_BUSY');}
  }
  async state() {return (await this.pool.query('SELECT * FROM public.ingest_state WHERE id=1')).rows[0];}
  async commit(events,cursor) {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      const state=(await client.query('SELECT * FROM public.ingest_state WHERE id=1 FOR UPDATE')).rows[0];
      const batch=BigInt(state.batch_id)+1n;
      const unique=[...new Map(events.map(event=>[event.event_id,event])).values()];
      const inserted=await client.query(`INSERT INTO public.recent_changes
        (event_id,wiki,title,event_type,event_time,bot,namespace,old_length,new_length,batch_id)
        SELECT event_id,wiki,title,event_type,event_time,bot,namespace,old_length,new_length,$2
        FROM jsonb_to_recordset($1::jsonb) AS e(event_id text,wiki text,title text,event_type text,event_time timestamptz,bot boolean,namespace integer,old_length bigint,new_length bigint)
        ON CONFLICT(event_id) DO NOTHING RETURNING event_time`,[JSON.stringify(unique),String(batch)]);
      const latest=inserted.rows.reduce((max,row)=>!max||row.event_time>max?row.event_time:max,null);
      // Cursor and rows commit together. Reconnects may replay; unique IDs deduplicate.
      const result=(await client.query(`UPDATE public.ingest_state SET cursor=$1,batch_id=$2,
        last_event_at=greatest(last_event_at,$3),last_ingested_at=CASE WHEN $4>0 THEN now() ELSE last_ingested_at END,
        inserted_total=inserted_total+$4 WHERE id=1 RETURNING *`,[cursor,String(batch),latest,inserted.rowCount])).rows[0];
      // This table is a bounded demo, never a company's historical source of truth.
      if(batch%12n===0n)await client.query(`DELETE FROM public.recent_changes WHERE ingested_at < now()-INTERVAL '7 days'
        OR event_id IN (SELECT event_id FROM public.recent_changes ORDER BY ingested_at DESC,event_id OFFSET 100000)`);
      await client.query('COMMIT');return result;
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  }
  async close(){if(this.lease){await this.lease.query('SELECT pg_advisory_unlock(72749103)').catch(()=>{});this.lease.release();this.lease=null;}await this.pool.end();}
}
