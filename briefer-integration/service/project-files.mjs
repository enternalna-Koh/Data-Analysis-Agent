import {createHash} from 'node:crypto';
import {check} from '../contracts/index.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const maximum=20*1024*1024;
const fileName=file=>String(file.name??file.filename??'');

// The upstream Jupyter manager shares one cwd across workspaces. Namespace
// mirrors here, and expose only this project's catalog through the Files UI.
// This is file routing isolation, not a sandbox for arbitrary Python code.
export function notebookFileName(projectId,file){
  check(/^p_[a-f0-9]{24}$/.test(projectId),'PROJECT_SCOPE','无效的项目文件范围',{},403);
  check(typeof file.id==='string'&&file.id.length>0&&/^[a-f0-9]{64}$/i.test(file.sha256),'INVALID_PROJECT_FILE','项目文件缺少固定版本或校验信息');
  const extension=fileName(file).match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase()??'bin';
  return `dsh_project_${projectId.slice(2)}_${sha256(`${file.id}:${file.version??1}`).slice(0,16)}_${file.sha256.toLowerCase()}.${extension}`;
}

export class ProjectFiles {
  constructor({adapter,shared}){this.adapter=adapter;this.shared=shared;this.pending=new Map();}
  get enabled(){return !!(this.shared?.listFiles&&this.shared?.readFile&&this.adapter?.resource);}
  async context(projectId,workspaceId){
    const context=await this.adapter.call('native.context',{projectId});
    check(typeof context.workspaceId==='string','NATIVE_WORKSPACE_UNAVAILABLE','Notebook 工作区尚未准备就绪',{},503);
    if(workspaceId!==undefined)check(context.workspaceId===workspaceId,'PROJECT_SCOPE','文件不属于当前 Notebook 工作区',{},403);
    return context;
  }
  async listNative(projectId,workspaceId){
    const response=await this.adapter.resource(projectId,`/v1/workspaces/${workspaceId}/files`,{method:'GET'});
    check(response.ok,'PROJECT_FILES_UNAVAILABLE','无法读取 Notebook 文件列表',{},502);
    const files=await response.json();check(Array.isArray(files),'PROJECT_FILES_UNAVAILABLE','Notebook 文件列表格式无效',{},502);return files;
  }
  async verify(projectId,workspaceId,name,file){
    const response=await this.adapter.resource(projectId,`/v1/workspaces/${workspaceId}/files/file?path=${encodeURIComponent(name)}`,{method:'GET'});
    check(response.ok,'PROJECT_FILE_UNAVAILABLE','无法读取 Notebook 项目文件',{},502);
    const bytes=Buffer.from(await response.arrayBuffer());
    check(bytes.length<=maximum&&bytes.length===Number(file.sizeBytes)&&sha256(bytes)===file.sha256.toLowerCase(),'PROJECT_FILE_CHANGED','Notebook 文件与项目原件不同；为保护现有文件，未自动覆盖。',{},409);
    return bytes;
  }
  synchronize(projectId,options={}){
    if(!this.enabled)return Promise.resolve([]);
    const previous=this.pending.get(projectId)??Promise.resolve();
    const current=previous.catch(()=>{}).then(()=>this.sync(projectId,options));this.pending.set(projectId,current);
    return current.finally(()=>{if(this.pending.get(projectId)===current)this.pending.delete(projectId);});
  }
  async sync(projectId,{workspaceId}={}){
    const files=await this.shared.listFiles(projectId);
    check(Array.isArray(files),'PROJECT_FILES_UNAVAILABLE','项目文件目录格式无效',{},502);
    for(const file of files)check(file.workspaceId===projectId,'PROJECT_SCOPE','项目文件目录包含其他工作区文件',{},403);
    if(!files.length){if(workspaceId!==undefined)await this.context(projectId,workspaceId);return [];}
    const context=await this.context(projectId,workspaceId),native=await this.listNative(projectId,context.workspaceId),result=[];
    const nativeProject=this.adapter.projectId?.(projectId)??projectId;
    for(const file of files){
      check(file.status==='ready'&&Number.isInteger(Number(file.sizeBytes))&&Number(file.sizeBytes)>0&&Number(file.sizeBytes)<=maximum,'INVALID_PROJECT_FILE','项目文件尚不可用或超过大小限制');
      const name=notebookFileName(nativeProject,file),existing=native.find(value=>value.name===name);
      if(!existing){
        const original=await this.shared.readFile(projectId,file.id);
        check(original.file?.workspaceId===projectId&&(original.file.id??original.file.fileId)===file.id,'PROJECT_SCOPE','文件原件不属于当前项目',{},403);
        const bytes=Buffer.from(original.bytes);
        check(bytes.length===Number(file.sizeBytes)&&sha256(bytes)===file.sha256.toLowerCase(),'PROJECT_FILE_CHANGED','文件原件校验失败，未同步到 Notebook',{},409);
        const response=await this.adapter.resource(projectId,`/v1/workspaces/${context.workspaceId}/files?replace=false`,{method:'POST',headers:{'content-type':'application/octet-stream','x-file-name':name},body:bytes});
        check(response.status===204||response.status===409,'PROJECT_FILE_UPLOAD_FAILED','项目原件尚未同步到 Notebook，请重试',{},502);
        // Includes races with another host. A 409 is only idempotent after the
        // exact existing bytes match; it is never authorization to replace.
        await this.verify(projectId,context.workspaceId,name,file);
      }else{
        // Native metadata has second-resolution timestamps. Recheck bytes,
        // including same-length edits, before claiming a project mirror ready.
        await this.verify(projectId,context.workspaceId,name,file);
      }
      result.push({fileId:file.id,version:file.version??1,name:fileName(file),sha256:file.sha256.toLowerCase(),sizeBytes:Number(file.sizeBytes),mimeType:file.mimeType??null,notebookPath:name,ready:true,source:'project-file',createdAt:file.createdAt??null});
    }
    return result;
  }
  async nativeResource(projectId,path,{method='GET',headers={},body}={}){
    const url=new URL(path,'http://notebook.local'),match=url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/files(\/file)?\/?$/);
    if(!match)return null;
    check(this.enabled,'PROJECT_FILES_UNAVAILABLE','项目文件服务尚未配置',{},503);
    const workspaceId=decodeURIComponent(match[1]);
    await this.context(projectId,workspaceId);
    if(method==='POST'&&!match[2]){
      check(this.shared.uploadFile,'PROJECT_FILES_UNAVAILABLE','项目文件上传尚未配置',{},503);
      check(typeof headers['x-file-name']==='string','INVALID_FILE','需要文件名');
      let filename=headers['x-file-name'];
      if(headers['x-file-name-encoding']==='uri'){
        try{filename=decodeURIComponent(filename);}catch{check(false,'INVALID_FILE','文件名编码无效');}
      }
      await this.shared.uploadFile(projectId,filename,Buffer.from(body??[]),headers['content-type']);
      await this.synchronize(projectId,{workspaceId});return new Response(null,{status:204});
    }
    const files=await this.synchronize(projectId,{workspaceId});
    if(method==='GET'&&!match[2])return Response.json(files.map(file=>({name:file.name,path:file.notebookPath,relCwdPath:file.notebookPath,size:file.sizeBytes,mimeType:file.mimeType,createdAt:Math.max(0,Date.parse(file.createdAt??'')||0)/1000,isDirectory:false,projectFileId:file.fileId})),{headers:{'cache-control':'no-store'}});
    const selected=files.find(file=>file.notebookPath===url.searchParams.get('path'));
    check(selected,'PROJECT_FILE_NOT_FOUND','当前项目没有此文件',{},404);
    check(method==='GET'&&match[2],'PROJECT_FILE_READ_ONLY','项目附件原件不可在 Notebook 中删除或覆盖',{},409);
    const bytes=await this.verify(projectId,workspaceId,selected.notebookPath,{sha256:selected.sha256,sizeBytes:selected.sizeBytes});
    return new Response(bytes,{headers:{'content-type':selected.mimeType??'application/octet-stream','content-disposition':`attachment; filename="project-file"; filename*=UTF-8''${encodeURIComponent(selected.name)}`,'cache-control':'no-store'}});
  }
}
