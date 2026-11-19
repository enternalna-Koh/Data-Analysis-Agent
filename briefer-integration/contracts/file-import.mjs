import {validate} from '../../analysis-contracts/schema.mjs';
import {columnTypesSchema} from '../../analysis-contracts/files.mjs';

const text=(description,maxLength=160)=>({type:'string',minLength:1,maxLength,description});
const operationId={...text('本次请求唯一 ID：字母或数字开头，仅字母、数字、下划线、点、冒号、连字符，最多 128 字符；超时或结果未知时仅用相同 ID 和完整相同参数恢复，不换表名重试。',128),pattern:'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'};
const connection={
  connectionId:text('list_file_import_targets 返回且用户明确指定的业务连接 ID，不猜第一个连接或内置数据库。'),
  expectedConnectionRevision:{type:'integer',minimum:1,description:'同一目标记录的真实 revision；变化时停止，重新核对目标。'},
};
export const fileImportOptionsSchema={type:'object',additionalProperties:false,properties:{
  sheet:text('Excel 的确切工作表名称；多表先预览并明确选择。',255),
  headerRow:{type:'integer',minimum:1,maximum:100001,description:'表头行，从 1 开始。'},
  columnTypes:columnTypesSchema,
}};
export const fileImportSchemas=Object.freeze({
  'file.import_targets':{type:'object',additionalProperties:false,properties:{}},
  'file.import_database':{type:'object',additionalProperties:false,required:['fileId','fileVersion','sha256','connectionId','expectedConnectionRevision','schema','tableName','operationId'],properties:{
    fileId:text('本次附件在当前项目目录中的真实 fileId。'),
    fileVersion:{type:'integer',minimum:1,description:'同一文件记录的固定 version。'},
    sha256:text('同一文件记录的完整 SHA-256。',64),...connection,
    schema:text('目标允许导入的真实 schema；用户未指定时仅使用该目标返回且获准的 defaultSchema。',63),
    tableName:text('用户要求的新表名；只新建，已存在则拒绝，不覆盖或追加。',63),
    options:fileImportOptionsSchema,operationId,
  }},
  'file.create_database':{type:'object',additionalProperties:false,required:['connectionId','expectedConnectionRevision','databaseName','operationId'],properties:{
    ...connection,databaseName:text('用户明确要求创建并选定的新独立数据库名；小写字母开头，只含小写字母、数字、下划线，最多 63 字符。普通入库请求不授权建库。',63),operationId,
  }},
});
export const fileImportMethods=new Set(Object.keys(fileImportSchemas));

export function validateFileImport(method,args,check,{allowScope=true}={}){
  const schema=fileImportSchemas[method];
  if(!schema)return;
  const allowed=allowScope?{...schema,properties:{...schema.properties,projectId:text('宿主注入的工作区。'),sessionId:text('宿主注入的主会话。',200)}}:schema;
  validate(allowed,args,'args','INVALID_FILE_IMPORT');
  if(method==='file.import_targets')return;
  check(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(args.operationId),'INVALID_FILE_IMPORT','operationId 须为字母或数字开头的完整稳定 ID，最多 128 字符，仅允许字母、数字、下划线、点、冒号、连字符。');
  check(/^con_[a-f0-9]{32}$/.test(args.connectionId),'INVALID_FILE_IMPORT','请选择目标目录中的已登记业务连接。');
  if(method==='file.import_database'){
    check(/^file_[a-f0-9]{32}$/.test(args.fileId)&&/^[a-f0-9]{64}$/i.test(args.sha256),'INVALID_FILE_IMPORT','需要真实项目 fileId 和完整 SHA-256。');
    const positions=(args.options?.columnTypes??[]).map(column=>column.column);
    check(new Set(positions).size===positions.length,'INVALID_FILE_IMPORT','同一列不能重复指定类型。');
    if(args.options?.sheet!==undefined)check(!args.options.sheet.includes('\0'),'INVALID_FILE_IMPORT','工作表名称不能含 NUL。');
  }
  for(const key of ['schema','tableName','databaseName'])if(args[key]!==undefined){
    const value=args[key];
    check(value===value.trim()&&!/[\x00-\x1f\x7f]/.test(value)&&new TextEncoder().encode(value).length<=63,'INVALID_FILE_IMPORT',`${key} 须为无控制字符、不超过 63 UTF-8 字节的完整名称，不能包含首尾空格。`);
  }
  if(args.databaseName!==undefined)check(/^[a-z][a-z0-9_]{0,62}$/.test(args.databaseName)&&!/^(?:postgres|template0|template1)$/.test(args.databaseName)&&!/^pg_/.test(args.databaseName),'INVALID_FILE_IMPORT','数据库名须为小写字母开头的字母、数字、下划线名称，不能使用系统保留名称。');
  if(args.tableName!==undefined)check(!/^pg_/i.test(args.tableName),'INVALID_FILE_IMPORT','不能使用保留的系统表名前缀。');
}
