import { createHash, randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../service/columns.mjs';
import { requireWorkspace } from '../contracts/index.mjs';
import { checkModel, validateModel } from './definition.mjs';
import {validateDocumentation} from './documentation.mjs';
import {SemanticProjects,defaultProjectId} from './projects.mjs';
import {readModelSource,queryModelSource} from './source-query.mjs';

/** Versioned single-dataset business definitions. SQL and storage stay behind this boundary. */
export class ModelRepository {
  constructor(data,{connections}={}) { this.data = data; this.pool = data.pool; this.projects=new SemanticProjects(this.pool,{data,connections}); }
  async migrate() {
    await this.pool.query(`
      create table if not exists catalog.models (
        id text primary key, workspace_id text not null, current_version int not null,
        created_at timestamptz not null default now()
      );
      create table if not exists catalog.model_versions (
        model_id text not null references catalog.models(id), version int not null, definition jsonb not null,
        created_at timestamptz not null default now(), primary key(model_id, version)
      );
      create table if not exists catalog.model_operations (
        workspace_id text not null, operation_id text not null, request_hash text not null,
        model_id text not null, version int not null, primary key(workspace_id, operation_id)
      );`);
    await this.projects.migrate();
  }
  async list(workspaceId) {
    requireWorkspace(workspaceId);
    const {rows} = await this.pool.query(`select m.id, m.semantic_project_id as "semanticProjectId", m.workspace_id as "workspaceId", m.current_version as version,
      v.definition, v.created_at as "updatedAt" from catalog.models m join catalog.model_versions v
      on v.model_id=m.id and v.version=m.current_version where m.workspace_id=$1 order by v.definition->>'name', m.id`, [workspaceId]);
    return rows.map(({definition,...row}) => ({...row,...definition,kind:'model'}));
  }
  async get(workspaceId, id, version) {
    requireWorkspace(workspaceId);
    checkModel(typeof id === 'string' && /^mdl_[a-f0-9]{32}$/.test(id), '无效的模型 ID');
    checkModel(version === undefined || Number.isInteger(version) && version > 0, '无效的模型版本');
    const {rows} = await this.pool.query(`select m.id, m.semantic_project_id as "semanticProjectId", m.workspace_id as "workspaceId", v.version, v.definition,
      v.created_at as "updatedAt" from catalog.models m join catalog.model_versions v on v.model_id=m.id
      where m.workspace_id=$1 and m.id=$2 and v.version=coalesce($3,m.current_version)`, [workspaceId,id,version ?? null]);
    checkModel(rows.length, '模型或指定版本不存在', 'MODEL_NOT_FOUND', 404);
    const {definition,...row} = rows[0]; return {...row,...definition,kind:'model'};
  }
  async save(input,{legacyDocumentation=false}={}) {
    checkModel(input && typeof input === 'object', '需要模型定义');
    if(!legacyDocumentation)validateDocumentation(input);
    const {schema}=await readModelSource(this.data,input);
    const existing=input.id?await this.get(input.workspaceId,input.id):null;
    const semanticProjectId=input.semanticProjectId??existing?.semanticProjectId??await this.projects.ensureDefault(input.workspaceId);
    await this.projects.assertDataset(input.workspaceId,semanticProjectId,input.datasetId,input.datasetVersion);
    const columns=input.sourceSql===undefined?schema.columns:(await queryModelSource(this.data,{...input,limit:1})).columns;
    const definition = validateModel(input, {...schema,columns});
    checkModel(!existing||existing.semanticProjectId===semanticProjectId,'模型不能通过保存移动到其他语义项目');
    checkModel(typeof input.operationId === 'string' && input.operationId.length > 0 && input.operationId.length <= 160, '需要本次保存的 operationId');
    checkModel(!input.id || Number.isInteger(input.expectedVersion) && input.expectedVersion > 0, '更新模型需要 expectedVersion');
    const request={id:input.id??null,expectedVersion:input.expectedVersion??null,definition};
    const hash = createHash('sha256').update(JSON.stringify({...request,semanticProjectId})).digest('hex');
    // Older saves predate semantic projects; their models migrate into the default project.
    const legacyHash=semanticProjectId===defaultProjectId(input.workspaceId)?createHash('sha256').update(JSON.stringify(request)).digest('hex'):null;
    const client = await this.pool.connect();
    let id, version;
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [`model:${input.workspaceId}:${input.operationId}`]);
      const prior = (await client.query('select * from catalog.model_operations where workspace_id=$1 and operation_id=$2', [input.workspaceId,input.operationId])).rows[0];
      if (prior) {
        checkModel(prior.request_hash === hash || prior.request_hash === legacyHash, '同一操作 ID 已用于不同内容', 'OPERATION_CONFLICT', 409);
        id = prior.model_id; version = prior.version;
      } else {
        id = input.id || `mdl_${randomUUID().replaceAll('-','')}`;
        if (input.id) {
          const current = (await client.query('select current_version from catalog.models where workspace_id=$1 and id=$2 for update', [input.workspaceId,id])).rows[0];
          checkModel(current, '模型不存在', 'MODEL_NOT_FOUND', 404);
          checkModel(current.current_version === input.expectedVersion, '模型已更新，请重新打开后编辑', 'MODEL_VERSION_CONFLICT', 409);
          version = current.current_version + 1;
          await client.query('update catalog.models set current_version=$2 where id=$1', [id,version]);
        } else {
          version = 1;
          await client.query('insert into catalog.models(id,workspace_id,current_version,semantic_project_id) values($1,$2,1,$3)', [id,input.workspaceId,semanticProjectId]);
        }
        await client.query('insert into catalog.model_versions(model_id,version,definition) values($1,$2,$3)', [id,version,JSON.stringify(definition)]);
        await client.query('insert into catalog.model_operations(workspace_id,operation_id,request_hash,model_id,version) values($1,$2,$3,$4,$5)', [input.workspaceId,input.operationId,hash,id,version]);
      }
      await client.query('commit');
    } catch (e) { await client.query('rollback'); throw e; } finally { client.release(); }
    return this.get(input.workspaceId,id,version);
  }
  async query({workspaceId,modelId,version,limit=100,offset=0}) {
    const model = await this.get(workspaceId,modelId,version);
    return this.queryDefinition({...model,limit,offset});
  }
  /** Execute a definition without creating a model/version or materializing data. */
  async queryDraft(input){
    await this.projects.assertDataset(input.workspaceId,input.semanticProjectId,input.datasetId,input.datasetVersion);
    return this.queryDefinition(input,true);
  }
  async queryDefinition(model,includeSql=false) {
    const {limit=100,offset=0}=model;
    checkModel(Number.isInteger(limit) && limit >= 1 && limit <= 1000 && Number.isInteger(offset) && offset >= 0, '分页大小须为 1–1000，偏移须为非负整数');
    const {schema:base,sql:sourceSql}=await readModelSource(this.data,model);
    const schema=model.sourceSql===undefined?base:{...base,columns:(await queryModelSource(this.data,{...model,limit:1})).columns};
    validateModel(model,schema);
    const fields = new Map(schema.columns.map(c => [c.name,c]));
    const physical = name => q(name);
    const dimensions = model.dimensions.map(physical);
    const expressions = [...dimensions, ...model.measures.map(m => m.aggregate === 'count' ? 'count(*)' : `${m.aggregate}(${physical(m.field)})`)];
    const columns = [...model.dimensions.map(name => ({name,type:fields.get(name).type,...(Object.hasOwn(model.dimensionDescriptions??{},name)?{description:model.dimensionDescriptions[name]}:{})})),...model.measures.map(m => ({name:m.name,type:'number',...(m.description===undefined?{}:{description:m.description}),...(m.unit===undefined?{}:{unit:m.unit})}))];
    const group = dimensions.length ? ` group by ${dimensions.join(',')}` : '';
    const sql = `select ${expressions.map((expr,i)=>`${expr} as ${q(`v${i}`)}`).join(',')} from (${sourceSql}) as source${group}`;
    const order = dimensions.length ? ` order by ${dimensions.map((_,i)=>`${q(`v${i}`)} asc nulls last`).join(',')}` : '';
    const client=await this.pool.connect();let count,result;
    try{
      await client.query('begin read only');await client.query("set local statement_timeout='5000ms'");await client.query('set local search_path=pg_catalog');
      count=await client.query(`select count(*) as total from (${sql}) grouped`);
      result=await client.query(`${sql}${order} limit $1 offset $2`, [limit,offset]);await client.query('commit');
    }catch(e){await client.query('rollback');throw e;}finally{client.release();}
    const rowCount = Number(count.rows[0].total);
    return {modelId:model.id,version:model.version,datasetId:model.datasetId,datasetVersion:model.datasetVersion,
      ...(includeSql?{sql:`${sql}${order}`,executedAt:new Date().toISOString()}:{}),
      columns, rows:result.rows.map(row=>Object.fromEntries(columns.map((c,i)=>[c.name,row[`v${i}`]===null?null:c.type==='number'?Number(row[`v${i}`]):row[`v${i}`]]))),
      rowCount,limit,offset,hasMore:offset+result.rows.length<rowCount};
  }
  async source(input){if(input.semanticProjectId)await this.projects.assertDataset(input.workspaceId,input.semanticProjectId,input.datasetId,input.datasetVersion);return queryModelSource(this.data,input);}
  async preview({workspaceId,modelId,version,limit=100,offset=0}){
    const model=await this.get(workspaceId,modelId,version),page=await this.source({...model,limit,offset});
    return {...page,columns:page.columns.filter(c=>model.dimensions.includes(c.name))};
  }
  async materialize({workspaceId,modelId,version}) {
    const model = await this.get(workspaceId,modelId,version);
    const rows=[]; let page;
    do {
      page = await this.query({workspaceId,modelId,version:model.version,offset:rows.length,limit:1000});
      checkModel(page.rowCount <= 100000, '模型结果超过 100000 行，请减少维度后重试', 'MODEL_RESULT_TOO_LARGE', 413);
      rows.push(...page.rows);
    } while (page.hasMore);
    checkModel(rows.length>0, '模型没有结果，暂不能交给分析工具', 'EMPTY_MODEL_RESULT');
    const value=await this.data.ingestDataset({workspaceId,name:`${model.name} · v${model.version}`,rows,columns:page.columns,
      operationId:`model-result:${workspaceId}:${modelId}:${model.version}`,
      source:{kind:'model-result',modelId,modelVersion:model.version,datasetId:model.datasetId,datasetVersion:model.datasetVersion,definition:{dimensions:model.dimensions,measures:model.measures}}});
    const dataset = await this.data.schema(value.datasetId,value.datasetVersion);
    return {...dataset,currentVersion:dataset.version};
  }
}
