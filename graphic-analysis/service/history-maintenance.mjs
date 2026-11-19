import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { check } from '../../analysis-contracts/index.mjs';

/** Run with the owning server stopped. Back up exact bytes before an atomic repair. */
export async function repairProjectHistories(repository, engine, projectId, {apply=false}={}) {
  return repository.transaction(projectId, async state => {
    check(state,'PROJECT_NOT_FOUND','项目不存在');
    const repairs=[];
    for (const dataset of Object.values(state.datasets)) {
      const before=dataset.revision;
      for (const entry of dataset.charts) {
        const result=engine.repairLegacySortHistory(entry.history);
        if (!result.changes.length) continue;
        repairs.push({datasetId:dataset.id,chartId:entry.chart.visId,changes:result.changes});
        entry.history=result.history;entry.chart={...entry.chart,...result.chart};
      }
      if (repairs.some(r=>r.datasetId===dataset.id)) dataset.revision=before+1;
    }
    if(!repairs.length || !apply) return {value:{projectId,applied:false,repairs}};
    const original=await readFile(repository.file(projectId));
    const backupDir=join(repository.directory,'backups');await mkdir(backupDir,{recursive:true});
    const operationId=`repair-sort-${randomUUID()}`;
    const backup=join(backupDir,`${projectId}.${operationId}.json`);
    await writeFile(backup,original,{flag:'wx',mode:0o600});
    const sha256=createHash('sha256').update(original).digest('hex');
    const manifest={projectId,operationId,backup,sha256,repairs,at:new Date().toISOString()};
    await writeFile(`${backup}.manifest.json`,JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600});
    for(const datasetId of new Set(repairs.map(r=>r.datasetId))) state.commits.push({method:'repair-history-sort',operationId,at:manifest.at,datasetId,revision:state.datasets[datasetId].revision});
    state.commits=state.commits.slice(-100);
    return {document:state,value:{...manifest,applied:true}};
  });
}
