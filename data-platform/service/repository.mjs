import pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { storageColumns, storageType, quoteIdentifier } from './columns.mjs';

const { Pool } = pg;
// Shared snapshots live in public. Internal catalog tables must never become a
// dataset source through result registration or an older persisted mapping.
const requireBusinessTable = ({physicalSchema,physicalTable}) => {
  if (physicalSchema !== 'public' || typeof physicalTable !== 'string' || !physicalTable || physicalTable.includes('\0')) {
    throw Object.assign(new Error('仅可读取公共数据区中的业务数据表'), {code:'DATA_SOURCE_NOT_ALLOWED',status:403});
  }
};
const canonicalType = type => {
  const value = String(type ?? '').toLowerCase();
  if (['number', 'boolean', 'date', 'text'].includes(value)) return value;
  if (/bool/.test(value)) return 'boolean';
  if (/date|time|timestamp/.test(value)) return 'date';
  if (/int|numeric|decimal|real|double|float|money/.test(value)) return 'number';
  return 'text';
};
const canonicalColumns = columns => (columns ?? []).map(column => ({ ...column, sourceType: column.sourceType ?? column.type, type: canonicalType(column.type) }));
const catalogEntry = row => ({ ...row, ...(row.rowCount !== undefined ? {rowCount:Number(row.rowCount)} : {}), columns:canonicalColumns(row.columns) });
const normalizeValue = (value, type) => {
  if (value === null || value === undefined) return value;
  if (type === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return value;
};

export class DataRepository {
  constructor({ connectionString = process.env.DATA_DATABASE_URL, pool } = {}) {
    if (!pool && !connectionString) throw new Error('DATA_DATABASE_URL is required');
    this.pool = pool ?? new Pool({ connectionString, max: 8, idleTimeoutMillis: 30000 });
  }

  async close() { await this.pool.end(); }

  async migrate() {
    await this.pool.query(`
      alter table catalog.file_versions add column if not exists storage_key text;
      alter table catalog.processing_runs add column if not exists result_dataset_id text;
      alter table catalog.dataset_versions add column if not exists source jsonb;
      create table if not exists catalog.dataset_file_sources (
        dataset_id text not null references catalog.datasets(id), version int not null,
        file_id text not null references catalog.files(id), file_version int not null default 1,
        primary key(dataset_id, version, file_id, file_version)
      );
    `);
  }

  async registerFile({ workspaceId, filename, mimeType, sizeBytes, sha256, storageKey }) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([workspaceId, filename, sha256])]);
      const prior = await client.query(`select f.id as "fileId", f.workspace_id as "workspaceId", f.name as filename,
        fv.version, fv.sha256, f.size_bytes as "sizeBytes" from catalog.files f
        join catalog.file_versions fv on fv.file_id=f.id and fv.version=f.current_version
        where f.workspace_id=$1 and f.name=$2 and fv.sha256=$3 and fv.status='ready' and fv.storage_key is not null
        order by f.created_at limit 1`, [workspaceId,filename,sha256]);
      if (prior.rows[0]) { await client.query('commit'); return { ...prior.rows[0], sizeBytes:Number(prior.rows[0].sizeBytes), idempotent:true }; }
      const id = `file_${randomUUID().replaceAll('-', '')}`;
      await client.query(`insert into catalog.files(id,workspace_id,name,mime_type,size_bytes,current_version) values($1,$2,$3,$4,$5,1)`, [id,workspaceId,filename,mimeType ?? null,sizeBytes]);
      await client.query(`insert into catalog.file_versions(file_id,version,sha256,status,storage_key) values($1,1,$2,'ready',$3)`, [id,sha256,storageKey]);
      await client.query('commit');
      return { fileId:id, workspaceId, filename, version:1, sha256, sizeBytes };
    } catch (error) { await client.query('rollback'); throw error; } finally { client.release(); }
  }

  async file(workspaceId, fileId) {
    const { rows } = await this.pool.query(`select f.id, f.workspace_id as "workspaceId", f.name as filename,
      f.mime_type as "mimeType", f.size_bytes as "sizeBytes", fv.version, fv.sha256, fv.storage_key as "storageKey"
      from catalog.files f join catalog.file_versions fv on fv.file_id=f.id and fv.version=f.current_version
      where f.workspace_id=$1 and f.id=$2 and fv.status='ready'`, [workspaceId,fileId]);
    if (!rows[0]?.storageKey) throw Object.assign(new Error('文件不存在或不属于当前项目'), { code:'FILE_NOT_FOUND', status:404 });
    return { ...rows[0], sizeBytes:Number(rows[0].sizeBytes) };
  }

  async ingestDataset({ workspaceId, name, rows = [], columns = [], operationId, fileId, fileVersion = 1, source }) {
    if (!workspaceId || !name || !Array.isArray(rows) || !Array.isArray(columns) || !operationId) throw Object.assign(new Error('workspaceId, name, rows, columns and operationId are required'), { code:'INVALID_INGEST', status:400 });
    if (source?.kind === 'analysis-snapshot' && source.contentSha256 !== createHash('sha256').update(JSON.stringify({columns,rows})).digest('hex')) throw Object.assign(new Error('数据内容与来源校验值不一致，未写入共享目录'), {code:'CONTENT_HASH_MISMATCH',status:400});
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      // Serialize retries before checking the operation record, including concurrent callers.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [operationId]);
      const prior = await client.query(`select result_dataset_id from catalog.processing_runs where id=$1 and workspace_id=$2 for update`, [operationId,workspaceId]);
      if (prior.rows[0]?.result_dataset_id) { await client.query('commit'); const meta = await this.schema(prior.rows[0].result_dataset_id); return { datasetId:meta.id, datasetVersion:meta.version, rowCount:meta.rowCount, status:'ready', idempotent:true }; }
      const normalized = storageColumns(columns.length ? columns : Object.keys(rows[0] ?? {}).map(name => ({name,type:'text'})));
      const datasetId = `ds_${randomUUID().replaceAll('-', '')}`;
      const physicalTable = `dataset_${datasetId}`;
      const quote = quoteIdentifier;
      await client.query(`create table ${quote('public')}.${quote(physicalTable)} ("_row_index" bigint generated always as identity, ${normalized.map(c => `${quote(c.physicalName)} ${storageType(c)}`).join(',')})`);
      for (const row of rows) {
        const vals = normalized.map(c => row[c.name] ?? null);
        await client.query(`insert into ${quote('public')}.${quote(physicalTable)} (${normalized.map(c=>quote(c.physicalName)).join(',')}) values (${vals.map((_,i)=>`$${i+1}`).join(',')})`, vals);
      }
      await client.query(`insert into catalog.processing_runs(id,workspace_id,kind,status,result_dataset_id) values($1,$2,'ingest','succeeded',$3)`, [operationId,workspaceId,datasetId]);
      await client.query(`insert into catalog.datasets(id,workspace_id,name,description,current_version) values($1,$2,$3,$4,1)`, [datasetId,workspaceId,name,source?.filename ? `Imported from ${source.filename}` : 'Imported dataset']);
      await client.query(`insert into catalog.dataset_versions(dataset_id,version,row_count,columns,physical_schema,physical_table,status,source) values($1,1,$2,$3,'public',$4,'ready',$5)`, [datasetId,rows.length,JSON.stringify(normalized),physicalTable,source ? JSON.stringify(source) : null]);
      if (fileId) await client.query(`insert into catalog.dataset_file_sources(dataset_id,version,file_id,file_version) values($1,1,$2,$3)`, [datasetId,fileId,fileVersion]);
      await client.query('commit'); return { datasetId, datasetVersion:1, rowCount:rows.length, status:'ready' };
    } catch (error) { await client.query('rollback'); throw error; } finally { client.release(); }
  }

  async health() {
    const { rows } = await this.pool.query('select current_database() as database, now() as now');
    return { database: rows[0].database, now: rows[0].now };
  }

  async workspaces() {
    const { rows } = await this.pool.query(`
      select distinct d.workspace_id as "workspaceId" from catalog.datasets d
      join catalog.dataset_versions dv on dv.dataset_id=d.id and dv.version=d.current_version
      where dv.source->>'kind' is distinct from 'notebook-result' order by d.workspace_id
    `);
    return rows.map(row => ({ ...row, columns: canonicalColumns(row.columns) }));
  }

  async files(workspaceId) {
    const { rows } = await this.pool.query(`
      select f.id, f.workspace_id as "workspaceId", f.name, f.mime_type as "mimeType",
             f.size_bytes as "sizeBytes", f.source_url as "sourceUrl", f.created_at as "createdAt",
             fv.version, fv.sha256, fv.status
      from catalog.files f
      join catalog.file_versions fv on fv.file_id = f.id and fv.version = f.current_version
      where f.workspace_id = $1 order by f.created_at, f.id
    `, [workspaceId]);
    return rows;
  }

  async datasets(workspaceId) {
    const { rows } = await this.pool.query(`
      select d.id, d.workspace_id as "workspaceId", d.name, d.description,
             d.current_version as "currentVersion", dv.row_count as "rowCount",
             dv.columns, dv.status, dv.source, dv.created_at as "versionCreatedAt",
             (select file_id from catalog.dataset_file_sources fs where fs.dataset_id=d.id and fs.version=d.current_version limit 1) as "fileId",
             current_database() as "databaseName", dv.physical_schema as "physicalSchema", dv.physical_table as "physicalTable"
      from catalog.datasets d
      join catalog.dataset_versions dv on dv.dataset_id = d.id and dv.version = d.current_version
      where d.workspace_id = $1 and dv.source->>'kind' is distinct from 'notebook-result' order by d.name, d.id
    `, [workspaceId]);
    return rows.map(catalogEntry);
  }

  async schema(datasetId, version) {
    if (version !== undefined && version !== null && (!Number.isInteger(version) || version < 1)) {
      throw Object.assign(new Error('invalid dataset version'), { code:'INVALID_VERSION', status:400 });
    }
    const { rows } = await this.pool.query(`
      select d.id, d.name, d.workspace_id as "workspaceId", dv.version,
             dv.row_count as "rowCount", dv.columns, dv.physical_schema as "physicalSchema",
             dv.physical_table as "physicalTable", dv.status, dv.source,
             (select file_id from catalog.dataset_file_sources fs where fs.dataset_id=d.id and fs.version=dv.version limit 1) as "fileId"
      from catalog.datasets d join catalog.dataset_versions dv on dv.dataset_id=d.id
      where d.id=$1 and ($2::int is null or dv.version=$2)
      order by dv.version desc limit 1
    `, [datasetId, version ?? null]);
    if (!rows[0]) throw Object.assign(new Error('Dataset version does not exist'), { code:'DATASET_NOT_FOUND', status:404 });
    requireBusinessTable(rows[0]);
    return catalogEntry(rows[0]);
  }

  async query({ datasetId, version, columns, limit = 100, offset = 0, orderBy }) {
    if (version !== undefined && version !== null && (!Number.isInteger(version) || version < 1)) {
      throw Object.assign(new Error('invalid dataset version'), { code:'INVALID_VERSION', status:400 });
    }
    if (columns !== undefined && !Array.isArray(columns)) {
      throw Object.assign(new Error('columns must be an array'), { code:'INVALID_QUERY', status:400 });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw Object.assign(new Error('limit must be an integer from 1 to 1000'), { code:'INVALID_QUERY', status:400 });
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw Object.assign(new Error('offset must be a non-negative integer'), { code:'INVALID_QUERY', status:400 });
    }
    if (orderBy !== undefined && (!orderBy || typeof orderBy !== 'object' || typeof orderBy.column !== 'string')) {
      throw Object.assign(new Error('orderBy.column must be a string'), { code:'INVALID_QUERY', status:400 });
    }
    if (orderBy?.direction !== undefined && !['asc', 'desc'].includes(orderBy.direction)) {
      throw Object.assign(new Error('orderBy.direction must be asc or desc'), { code:'INVALID_QUERY', status:400 });
    }
    const meta = await this.schema(datasetId, version);
    const allowed = new Map((meta.columns ?? []).map(column => [column.name, column]));
    const selected = (columns?.length ? columns : [...allowed.keys()]).map(name => {
      if (!allowed.has(name)) throw Object.assign(new Error(`Column does not exist: ${name}`), { code:'INVALID_COLUMN', status:400 });
      return quoteIdentifier(allowed.get(name).physicalName ?? name);
    });
    const safeLimit = limit;
    const safeOffset = offset;
    const mapped = meta.columns.every(column => column.physicalName);
    let order = mapped ? ' order by "_row_index"' : '';
    if (orderBy) {
      if (!allowed.has(orderBy.column)) throw Object.assign(new Error(`Order column does not exist: ${orderBy.column}`), { code:'INVALID_COLUMN', status:400 });
      order = ` order by ${quoteIdentifier(allowed.get(orderBy.column).physicalName ?? orderBy.column)} ${orderBy.direction === 'desc' ? 'desc' : 'asc'}${mapped ? ', "_row_index"' : ''}`;
    }
    const table = `"${meta.physicalSchema.replaceAll('"','""')}"."${meta.physicalTable.replaceAll('"','""')}"`;
    const { rows } = await this.pool.query(
      `select ${selected.join(', ')} from ${table}${order} limit $1 offset $2`,
      [safeLimit, safeOffset],
    );
    const columnsMeta = canonicalColumns(meta.columns);
    const types = new Map(columnsMeta.map(column => [column.name, column.type]));
    const publicNames = new Map(meta.columns.map(column => [column.physicalName ?? column.name, column.name]));
    const normalizedRows = rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
      const name = publicNames.get(key) ?? key;
      return [name, normalizeValue(value, types.get(name))];
    })));
    return { datasetId: meta.id, datasetVersion: meta.version, columns: columnsMeta, rows:normalizedRows, limit:safeLimit, offset:safeOffset, hasMore: rows.length === safeLimit };
  }

  async registerResult({ workspaceId, datasetId, sourceDatasetIds = [], processingRunId, rowCount = 0, columns = [], physicalSchema, physicalTable }) {
    if (!physicalSchema || !physicalTable) throw Object.assign(new Error('physical schema and table are required'), { code:'INVALID_RESULT', status:400 });
    requireBusinessTable({physicalSchema,physicalTable});
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(`insert into catalog.processing_runs(id, workspace_id, kind, status) values($1,$2,'result','succeeded') on conflict(id) do nothing`, [processingRunId, workspaceId]);
      await client.query(`insert into catalog.datasets(id, workspace_id, name, description, current_version) values($1,$2,$1,'Briefer/GW shared result',1) on conflict(id) do nothing`, [datasetId, workspaceId]);
      await client.query(`insert into catalog.dataset_versions(dataset_id,version,row_count,columns,physical_schema,physical_table,status) values($1,1,$2,$3,$4,$5,'ready') on conflict(dataset_id,version) do update set row_count=excluded.row_count, columns=excluded.columns, status='ready'`, [datasetId,rowCount,JSON.stringify(columns),physicalSchema,physicalTable]);
      for (const sourceDatasetId of sourceDatasetIds) await client.query(`insert into catalog.dataset_lineage(result_dataset_id,result_version,source_dataset_id,source_version,processing_run_id) values($1,1,$2,1,$3)`, [datasetId,sourceDatasetId,processingRunId]);
      await client.query('commit');
      return { datasetId, datasetVersion:1, rowCount, status:'ready' };
    } catch (error) { await client.query('rollback'); throw error; } finally { client.release(); }
  }
}


