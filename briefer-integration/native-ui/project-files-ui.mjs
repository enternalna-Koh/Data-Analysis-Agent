export function isWorkbook(file){return /\.(xlsx|xls)$/i.test(file.name)||['application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes(file.mimeType);}

// Insert only a sheet preview for Excel: choosing a worksheet is an analysis
// decision, and the original upstream read_xlsx/read_xls functions do not exist.
export function pythonFileSource(file,outputName='project_file_preview'){
  const path=JSON.stringify(file.relCwdPath);
  if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(outputName))throw new Error('Invalid project file output name');
  if(isWorkbook(file))return `import pandas as pd\nwith pd.ExcelFile(${path}) as project_workbook:\n    ${outputName} = pd.DataFrame({"sheet_name": project_workbook.sheet_names})\ndisplay(${outputName})\n# 核对工作表后再读取：${outputName} = pd.read_excel(${path}, sheet_name="实际工作表名")`;
  if(file.mimeType==='text/csv'||/\.csv$/i.test(file.name))return `import pandas as pd\n${outputName} = pd.read_csv(${path})\ndisplay(${outputName})`;
  if(file.mimeType==='application/json'||/\.json$/i.test(file.name))return `import pandas as pd\n${outputName} = pd.read_json(${path})\ndisplay(${outputName})`;
  return `with open(${path}, "rb") as project_file:\n    preview = project_file.read(4096)\ndisplay(preview)`;
}

export function preparePythonFileBlock(block,file){
  const id=block.getAttribute('id');
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))throw new Error('Invalid project file block ID');
  const outputName=`project_file_${id.replaceAll('-','').toLowerCase()}`;
  const source=block.getAttribute('source');
  const tabular=isWorkbook(file)||['text/csv','application/json'].includes(file.mimeType)||/\.(csv|json)$/i.test(file.name);
  const apply=()=>{
    source.delete(0,source.length);source.insert(0,pythonFileSource(file,outputName));
    if(tabular)block.setAttribute('notebookOutputName',outputName);
  };
  // Source and the existing application-owned XML attribute must be saved in
  // the same transaction before the native queue takes its execution snapshot.
  if(block.doc)block.doc.transact(apply);else apply();
  return tabular?outputName:null;
}

export function adaptProjectFiles(source,modulePath){
  source=source.replaceAll('\r\n','\n');
  const python=/      const fileExtension =[\s\S]*?(?=      const layout = getLayout\(props.yDoc\))/;
  const deletion='disabled={props.isDeleting}\n            >';
  const sql='onClick={onUseInSQL}\n            disabled={props.isDeleting || !props.canUse}';
  const help='Click "add" or drop files into this tab to upload them.';
  const enqueue='      props.executionQueue.enqueueBlock(\n        pythonBlock,';
  if(!python.test(source)||!source.includes(deletion)||!source.includes(sql)||!source.includes(help)||!source.includes(enqueue))throw new Error('Project Files boundary no longer matches the pinned Briefer source');
  return `import {preparePythonFileBlock,isWorkbook} from '${modulePath}';\n`+source
    .replace(python,"      const source = ''\n\n")
    .replace(enqueue,`      preparePythonFileBlock(pythonBlock,file)\n\n${enqueue}`)
    .replace(deletion,'disabled={props.isDeleting || !!(props.file as any).projectFileId}\n              title={(props.file as any).projectFileId ? "项目原件暂不支持删除" : "删除文件"}\n              aria-label={(props.file as any).projectFileId ? "项目原件暂不支持删除" : "删除文件"}\n            >')
    .replace(sql,'onClick={onUseInSQL}\n            title={isWorkbook(props.file) ? "请先用 Python 查看并选择 Excel 工作表" : "查询文件"}\n            disabled={props.isDeleting || !props.canUse || isWorkbook(props.file)}')
    .replace(help,'当前项目的持久原件。聊天附件发送后显示于此，也可点击 add 上传。支持 CSV、Excel、JSON；同名新内容保留为独立原件。')
    .replace('<span className="font-mono">/home/jupyteruser</span>','<span>项目文件 · 内核可读取</span>')
    .replace('Files will be uploaded to this location. You can read them from disk.','原件按项目持久保存，刷新后保留；使用 Python 按固定路径读取。项目原件暂不支持删除。')
    .replace('{props.file.name}\n          </div>','{props.file.name}\n            {(props.file as any).projectFileId && <div className="text-xs text-gray-400 mt-1">项目原件 · 暂不支持删除</div>}\n          </div>');
}

export function adaptProjectFileUpload(source){
  const header="'X-File-Name': uploadState.current.file.name,";
  const duplicate='(f) => f.name === uploadState.current.file.name';
  if(!source.includes(header)||!source.includes(duplicate)||!source.includes('if (errorStatus === 409) {'))throw new Error('Project file upload boundary no longer matches the pinned Briefer source');
  return source.replace(header,"'X-File-Name': encodeURIComponent(uploadState.current.file.name),\n        'X-File-Name-Encoding': 'uri',")
    .replace(duplicate,"(f) => !(f as any).projectFileId && f.name === uploadState.current.file.name")
    .replace('if (errorStatus === 409) {','if (errorStatus === 409 && !err.response?.data?.error?.code) {');
}
