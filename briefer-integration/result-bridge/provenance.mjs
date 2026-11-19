import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

/** Publication metadata only. Briefer owns runs; analysis owns imported datasets. */
export class PublicationStore {
  constructor(directory){this.directory=directory;}
  async record(value){
    const key=createHash('sha256').update(`${value.projectId}:${value.datasetId}`).digest('hex');
    await mkdir(this.directory,{recursive:true});
    const target=join(this.directory,`${key}.json`),temp=`${target}.${randomUUID()}.tmp`;
    await writeFile(temp,JSON.stringify(value,null,2));await rename(temp,target);
  }
  async read(projectId,datasetId){
    const key=createHash('sha256').update(`${projectId}:${datasetId}`).digest('hex');
    return JSON.parse(await readFile(join(this.directory,`${key}.json`),'utf8').catch(e=>{if(e.code==='ENOENT')return 'null';throw e;}));
  }
}
