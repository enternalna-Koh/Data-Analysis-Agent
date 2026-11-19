export const databaseCreationOperationId=(connection,databaseName)=>`db:${connection.id}:${connection.revision}:${databaseName}`;

export function createDatabaseDialog(React, Dialog) {
  const {createElement:h,useState,useRef}=React;
  return function CreateDatabaseDialog({api,connection,onClose,onCreated}) {
    const [name,setName]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[uncertain,setUncertain]=useState(false);
    const requests=useRef(new Map());
    async function create(event) {
      event.preventDefault();if(busy)return;
      const databaseName=name.trim();
      if(!/^[a-z][a-z0-9_]{0,62}$/.test(databaseName)||['postgres','template0','template1'].includes(databaseName)||databaseName.startsWith('pg_')) {
        setError('请用小写字母开头的数据库名，可包含数字和下划线，最多 63 个字符。');return;
      }
      // Keep the same operation across dialog close/reopen and page reload.
      if(!requests.current.has(databaseName)) requests.current.set(databaseName,databaseCreationOperationId(connection,databaseName));
      setBusy(true);setError('');
      try {
        const result=await api.createImportDatabase({connectionId:connection.id,expectedConnectionRevision:connection.revision,databaseName,operationId:requests.current.get(databaseName)});
        if(result.status!=='succeeded') {
          setUncertain(true);setError(result.error?.message??'创建结果尚未确认。请点击重试核实同一次请求，再继续导入。');return;
        }
        onCreated(result);
      } catch(err) {
        // A transport failure does not prove that CREATE DATABASE rolled back.
        setUncertain(!err.code||['CONNECTION_TIMEOUT','CONNECTOR_UNAVAILABLE','DATABASE_CREATE_UNKNOWN','FILE_IMPORT_FAILED'].includes(err.code));
        setError(err.message??'暂未收到创建结果，请重试核实同一次请求。');
      } finally {setBusy(false);}
    }
    return h(Dialog,{title:'新建数据库',subtitle:`使用“${connection.name}”连接所在的 PostgreSQL 服务器。`,onClose,busy},
      h('form',{onSubmit:create},h('div',{className:'ds-form-scroll'},
        h('p',{className:'ds-field-help'},'创建一个空的独立数据库，并添加到当前工作区。之后可在对话中上传表格，指定这个数据库导入。'),
        h('label',{className:'ds-field'},h('span',null,'新数据库名称'),h('input',{value:name,onChange:event=>{setName(event.target.value);setError('');},disabled:busy||uncertain,autoFocus:true,autoComplete:'off',spellCheck:false,maxLength:63,placeholder:'例如：eds_analysis'})),
        h('p',{className:'ds-field-help'},'新库使用 public Schema，允许文件导入新表。服务器账号须具备建库权限；同名数据库已存在时不会覆盖。'),
        error&&h('p',{className:'ds-error',role:'alert'},error)),
        h('footer',{className:'ds-dialog-footer'},h('span',{className:'ds-footer-spacer'}),h('button',{type:'button',className:'ds-button',disabled:busy,onClick:onClose},'关闭'),h('button',{type:'submit',className:'ds-button primary',disabled:busy},busy?'正在创建…':uncertain?'核实并重试':'创建数据库'))));
  };
}
