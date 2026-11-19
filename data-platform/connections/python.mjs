import { randomUUID } from 'node:crypto';
import { connectionSecrets } from './secrets.mjs';
import { ConnectionError } from './errors.mjs';

const messages = {
  UNAUTHORIZED:['连接服务认证失败。',503], CONNECTION_TIMEOUT:['数据库操作超时，请缩小查询范围后重试。',504],
  OPERATION_CANCELLED:['数据库操作已取消。',409], QUERY_CANCELLED:['数据库操作已取消。',409],
  CONNECTION_CANCELLED:['数据库操作已取消。',409], CANCEL_UNCONFIRMED:['数据库取消尚未确认，请检查运行状态后重试。',503],
  CONNECTOR_BUSY:['连接服务繁忙，请稍后重试。',429], OPERATION_EXISTS:['查询操作已存在，请查看原任务。',409],
  INVALID_PRIVATE_KEY:['私钥格式无效，请检查私钥和密码。',400], DUPLICATE_COLUMNS:['查询字段名称重复，请使用不同的列别名。',400],
  INVALID_QUERY:['SQL 无法解析或查询参数无效，请检查语法及行数限制。',400], QUERY_NOT_ALLOWED:['查询超出当前只读 SQL 支持范围，请检查数据来源、函数和语法。',400],
  SQL_FUNCTION_NOT_SUPPORTED:['当前连接未开放此函数或参数形式；请改用支持的函数，或查询后用 Python 处理。',400],
  SQL_SYNTAX_NOT_SUPPORTED:['当前连接未开放此 SQL 语法，请改写该表达式。',400],
  SQL_EXECUTION_NOT_SUPPORTED:['数据库不支持该 SQL 表达式组合，请改写查询；不要重连或原样重试。',400],
  SQL_EXECUTION_SYNTAX_ERROR:['数据库拒绝了 SQL 语法，请依据当前数据库语法改写查询。',400],
  SQL_COLUMN_NOT_FOUND:['查询字段不存在，请核对真实字段名。',400],
  SQL_TYPE_NOT_SUPPORTED:['当前连接未开放此转换类型，请使用支持的基础类型。',400],
  SQL_TYPE_PARAMETER_NOT_SUPPORTED:['类型长度或精度超出当前上限。',400],
  SQL_SOURCE_NOT_ALLOWED:['当前连接不支持此数据源表达式或表函数。',400],
  SQL_READ_ONLY_REQUIRED:['仅允许只读查询，不能执行写入或管理语句。',400],
  SQL_RECURSION_NOT_SUPPORTED:['当前不支持递归 CTE，请改用非递归查询或 Python。',400],
  SQL_LIMIT_NOT_SUPPORTED:['LIMIT 和 OFFSET 必须使用非负整数。',400],
  MULTIPLE_STATEMENTS:['检测到多条 SQL，请在此单元格中只保留一条 SELECT 查询。',400],
  TABLE_NOT_ALLOWED:['查询包含不属于当前工作区的表。',403], RESULT_TOO_LARGE:['查询结果超过 8 MB，请减少行数或字段后重试。',413],
  METADATA_LIMIT_EXCEEDED:['结构目录超过扫描上限，请指定更小的 Schema。',413],
  INVALID_CONNECTION:['连接配置无效，请检查必填项。',400], CONNECTION_FAILED:['数据库连接或操作失败，请检查配置、权限和 SQL。',502],
  QUERY_FAILED:['数据库查询失败，请检查 SQL、字段和权限。',502], SERVICE_BUSY:['连接服务繁忙，请稍后重试。',429],
};
export class PythonConnector {
  constructor({baseUrl=process.env.DATA_CONNECTOR_URL??'http://127.0.0.1:8097',fetcher=fetch,secrets=connectionSecrets,timeoutMs=180000}={}) {
    this.baseUrl=baseUrl;this.fetcher=fetcher;this.secrets=secrets;this.timeoutMs=timeoutMs;
  }
  async cancel(operationId) {
    try {
      const response=await this.fetcher(`${this.baseUrl}/v1/operations/${encodeURIComponent(operationId)}/cancel`,{
        method:'POST',headers:{'x-dsh-connection-service':await this.secrets.internalToken()},signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw new Error();return {cancelRequested:true};
    } catch {throw new ConnectionError('CANCEL_UNCONFIRMED','取消请求暂未确认，正在等待数据库操作结束。',503);}
  }
  async run(config,credentials,operation,{provider='snowflake',operationId=randomUUID(),payload={},signal}={}) {
    const controller=new AbortController();let timedOut=false;
    const abort=()=>{controller.abort();void this.cancel(operationId).catch(()=>{});};
    if(signal?.aborted)throw new ConnectionError('OPERATION_CANCELLED','数据库操作已取消。',409);
    signal?.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(()=>{timedOut=true;abort();},this.timeoutMs);
    try {
      const response=await this.fetcher(`${this.baseUrl}/v1/execute`,{method:'POST',
        headers:{'content-type':'application/json','x-dsh-connection-service':await this.secrets.internalToken()},
        body:JSON.stringify({operationId,provider,config,credentials,operation,payload}),signal:controller.signal});
      // The connector bounds result JSON to 8 MiB; retain a second boundary at the gateway.
      const reader=response.body?.getReader();let bytes=0;const chunks=[];
      if(!reader)throw new Error();
      while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>9*1024*1024){await reader.cancel();throw new ConnectionError('RESULT_TOO_LARGE',messages.RESULT_TOO_LARGE[0],413);}chunks.push(value);}
      const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!response.ok||!value.ok){
        const code=Object.hasOwn(messages,value.error?.code)?value.error.code:'CONNECTION_FAILED';
        const [message,status]=messages[code];
        const feature=value.error?.details?.feature;
        // Never forward arbitrary backend error text, SQL or credentials.
        const suffix=['SQL_FUNCTION_NOT_SUPPORTED','SQL_SYNTAX_NOT_SUPPORTED','SQL_TYPE_NOT_SUPPORTED'].includes(code)&&value.error?.details?.stage==='sql_validation'&&typeof feature==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(feature)?`（${feature}）`:'';
        throw new ConnectionError(code,message+suffix,status);
      }
      return value.value;
    } catch(error) {
      if(error instanceof ConnectionError)throw error;
      if(timedOut)throw new ConnectionError('CONNECTION_TIMEOUT',...messages.CONNECTION_TIMEOUT);
      if(signal?.aborted)throw new ConnectionError('OPERATION_CANCELLED',...messages.OPERATION_CANCELLED);
      throw new ConnectionError('CONNECTOR_UNAVAILABLE','Python 数据库连接服务不可用，请检查服务状态。',503);
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);}
  }
}
