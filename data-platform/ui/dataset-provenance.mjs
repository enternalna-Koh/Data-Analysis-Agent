/** Render only recorded provenance fields; local storage is never an origin database. */
export function connectionSnapshotProvenance(source,connections=[]){
  if(!['connection-import','semantic-snapshot'].includes(source?.kind))return null;
  const semantic=source.kind==='semantic-snapshot';
  const connection=connections.find(item=>item.id===source.connectionId);
  const recorded=value=>value===undefined||value===null||value===''?'未记录':value;
  const timestamp=value=>{if(!value)return '未记录';const date=new Date(value);return Number.isNaN(date.getTime())?`${value}（时间格式未识别）`:date.toLocaleString('zh-CN');};
  const partial=source.partial===true||source.truncated===true||Number(source.offset)>0;
  const complete=source.partial===false&&source.truncated===false&&!partial;
  const completeness=partial?`查询的部分结果${Number(source.offset)>0?`（起始偏移 ${source.offset}）`:''}`:complete?'本次查询的完整结果（不代表源表明细全集）':'完整性未记录，不能确定是否完整';
  const rows=[
    ['来源连接',recorded(source.connectionName??connection?.name)],
    ['连接 ID',recorded(source.connectionId)],
    ...(source.database?[['来源数据库',source.database]]:[]),
    ...(connection?.provider?[['数据库类型',connection.provider]]:[]),
    ...(semantic?[['语义任务 ID',recorded(source.semanticRunId)],['语义项目 ID',recorded(source.semanticProjectId)]]:[]),
    ['查询任务 ID',recorded(source.queryJobId)],
    ['取数时间',timestamp(source.executedAt)],
    ...(semantic?[['快照采集时间',timestamp(source.capturedAt)]]:[]),
    ['保存范围',completeness],
    ...(source.table?[['来源数据表',[source.table.database,source.table.schema,source.table.name].filter(Boolean).join('.')]]:[]),
    ...(semantic?[['快照分组粒度',Array.isArray(source.grain)?source.grain.join(' / ')||'整体汇总':'未记录']]:[]),
    ...(source.sql?[['来源 SQL',source.sql]]:[]),
  ];
  if(semantic){
    const validation=source.validation;
    rows.push(['采集时验证',validation?`${validation.passed===true?'通过':validation.passed===false?'未通过':'状态未记录'} · ${recorded(validation.checksPassed)}/${recorded(validation.checksTotal)} 项`:'未记录'],
      ['验证范围',recorded(validation?.scope)],['验证时间',timestamp(validation?.validatedAt)],
      ['源事实记录数',recorded(validation?.sourceRowCount)],['验证快照行数',recorded(validation?.snapshotRowCount)]);
  }
  return {semantic,rows,description:semantic?'由语义建模任务验证后保存的固定聚合快照，不是实时查询。来源数据库后续变化不会修改此版本；以下验证结论仅对应采集时的数据。':'由数据库连接查询后保存的固定快照；源数据库后续变化不会修改此版本。'};
}
