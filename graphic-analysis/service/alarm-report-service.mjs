import {Worker} from 'node:worker_threads';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {AnalysisError,check} from '../../analysis-contracts/index.mjs';
import {validateAlarmReport} from '../../analysis-contracts/alarm-reports.mjs';
import {FILE_LIMITS} from '../../analysis-contracts/files.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const projectPattern=/^[a-zA-Z0-9_-]{1,100}$/;
const reportPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class AlarmReportService {
  constructor({shared,directory=resolve('.runtime/alarm-reports'),timeoutMs=25000,maxConcurrent=2,authorize}={}) {
    check(shared?.readFile,'REPORT_NOT_CONFIGURED','报警报表需要项目文件服务',{},503);
    this.shared=shared;this.directory=resolve(directory);this.timeoutMs=timeoutMs;this.maxConcurrent=maxConcurrent;this.authorize=authorize;this.active=new Set();this.workers=new Set();this.disposed=false;
  }
  async project(projectId) {
    check(typeof projectId==='string'&&projectPattern.test(projectId),'PROJECT_SCOPE','无效的项目范围',{},403);
    await this.authorize?.(projectId);
    return join(this.directory,projectId);
  }
  async call(method,args,{signal}={}) {
    check(method==='report.generate','UNKNOWN_METHOD','未知报表方法');
    check(args&&typeof args==='object'&&!Array.isArray(args),'INVALID_REPORT','报表参数必须为对象');
    const {projectId,...options}=args;validateAlarmReport(options);
    const parent=await this.project(projectId);
    check(!this.disposed,'REPORT_UNAVAILABLE','报表服务已停止',{},503);
    signal?.throwIfAborted();
    check(this.active.size<this.maxConcurrent,'REPORT_BUSY','正在生成其他报表，请稍后重试',{},409);
    const job=randomUUID();this.active.add(job);
    try {
      const original=await this.shared.readFile(projectId,options.fileId),file=original.file;
      check(file&&(!file.workspaceId||file.workspaceId===projectId)&&(!file.id||file.id===options.fileId)&&(!file.fileId||file.fileId===options.fileId),'PROJECT_SCOPE','源文件不属于当前项目',{},403);
      const bytes=Buffer.from(original.bytes??[]),filename=String(file.filename??file.name??'');
      check(/\.(xlsx|xls)$/i.test(filename)&&filename.length<=255,'INVALID_REPORT_FILE','请选择真正的 Excel 报警原始文件');
      check(bytes.length>0&&bytes.length<=FILE_LIMITS.bytes,'FILE_TOO_LARGE','源文件不能为空或超过 12 MB');
      const sha256=hash(bytes);
      check(typeof file.sha256==='string'&&file.sha256.toLowerCase()===sha256,'PROJECT_FILE_CHANGED','源文件校验不一致，未生成报表',{},409);
      check(file.sizeBytes===undefined||Number(file.sizeBytes)===bytes.length,'PROJECT_FILE_CHANGED','源文件大小不一致，未生成报表',{},409);
      const source={fileId:options.fileId,filename,sha256,version:file.version??1};
      const generated=await this.run({bytes,args:options,source},signal);
      const reportId=job,createdAt=new Date().toISOString(),files={};
      for(const kind of ['summary','details']) {
        const data=Buffer.from(generated[kind]);
        check(data.length>0&&data.length<=32*1024*1024,'REPORT_LIMIT','生成文件超过大小限制');
        files[kind]={filename:`${options.date}_${options.shift}_${kind==='summary'?'报警汇总':'报警明细'}.xlsx`,byteLength:data.length,sha256:hash(data)};
      }
      const metadata={reportId,projectId,createdAt,date:options.date,shift:options.shift,filters:options.filters??{},...generated.metadata,files};
      await mkdir(parent,{recursive:true});
      const temporary=join(parent,`.pending-${reportId}`),destination=join(parent,reportId);
      await mkdir(temporary);
      try {
        await writeFile(join(temporary,'summary.xlsx'),Buffer.from(generated.summary),{flag:'wx'});
        await writeFile(join(temporary,'details.xlsx'),Buffer.from(generated.details),{flag:'wx'});
        await writeFile(join(temporary,'report.json'),JSON.stringify(metadata),{flag:'wx'});
        signal?.throwIfAborted();
        await rename(temporary,destination);
      } catch(error) {
        // This exact generated staging directory is the only recursive cleanup target.
        if(dirname(resolve(temporary))===parent&&temporary.endsWith(`.pending-${reportId}`))await rm(temporary,{recursive:true,force:true});
        throw error;
      }
      return metadata;
    } finally {this.active.delete(job);}
  }
  run(payload,signal) {
    signal?.throwIfAborted();
    return new Promise((resolveResult,reject)=>{
      const worker=new Worker(new URL('../file-adapter/alarm-report-worker.mjs',import.meta.url),{workerData:payload,resourceLimits:{maxOldGenerationSizeMb:512},execArgv:[]});
      this.workers.add(worker);let done=false;
      const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);this.workers.delete(worker);void worker.terminate();error?reject(error):resolveResult(value);};
      const abort=()=>finish(signal.reason??new AnalysisError('CANCELLED','报表生成已取消'));
      const timer=setTimeout(()=>finish(new AnalysisError('REPORT_TIMEOUT','报表生成超时，请缩小数据范围')),this.timeoutMs);
      worker.once('message',message=>message.ok?finish(null,message.value):finish(new AnalysisError(message.error.code,message.error.message,message.error.details)));
      worker.once('error',error=>finish(new AnalysisError('REPORT_GENERATION_FAILED',`报表生成失败：${error.message}`)));
      worker.once('exit',()=>{if(!done)finish(new AnalysisError('REPORT_GENERATION_FAILED','报表处理线程提前结束'));});
      signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    });
  }
  async metadata(projectId,reportId) {
    const parent=await this.project(projectId);
    check(typeof reportId==='string'&&reportPattern.test(reportId),'REPORT_NOT_FOUND','报表不存在',{},404);
    let value;
    try {value=JSON.parse(await readFile(join(parent,reportId,'report.json'),'utf8'));}
    catch(error){if(error.code==='ENOENT')throw new AnalysisError('REPORT_NOT_FOUND','当前项目没有此报表',{},404);throw new AnalysisError('REPORT_STORAGE_ERROR','无法读取报表记录',{},500);}
    check(value.projectId===projectId&&value.reportId===reportId,'PROJECT_SCOPE','报表不属于当前项目',{},403);
    return value;
  }
  async list(projectId) {
    const parent=await this.project(projectId);
    let entries;try {entries=await readdir(parent,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return [];throw error;}
    const reports=[];
    for(const entry of entries)if(entry.isDirectory()&&reportPattern.test(entry.name))reports.push(await this.metadata(projectId,entry.name));
    return reports.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  async get(projectId,reportId,kind) {
    check(['summary','details'].includes(kind),'REPORT_NOT_FOUND','报表类型不存在',{},404);
    const report=await this.metadata(projectId,reportId),file=report.files?.[kind];
    const bytes=await readFile(join(this.directory,projectId,reportId,`${kind}.xlsx`));
    check(file&&bytes.length===file.byteLength&&hash(bytes)===file.sha256,'REPORT_FILE_CHANGED','报表文件校验失败',{},409);
    return {filename:file.filename,mimeType,bytes,byteLength:bytes.length,sha256:file.sha256};
  }
  dispose(){this.disposed=true;for(const worker of this.workers)void worker.terminate();this.workers.clear();}
}
