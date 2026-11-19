import {resolve} from 'node:path';
import {check} from '../contracts/index.mjs';

export function createNotebookSessionResolver({sessions,sessionController}){
  return async(project,id,signal)=>{
    const seen=new Set();
    while(id&&!seen.has(id)){
      seen.add(id);
      // DSH's cold inspection returns `meta`; an attached Session has `header`.
      const header=sessions.get(id)?.header??(await sessionController.inspect(id,signal))?.meta;
      check(header?.id===id&&typeof header.cwd==='string'&&resolve(header.cwd).toLowerCase()===resolve(project.workspace).toLowerCase(),'SESSION_PROJECT_MISMATCH','此会话不属于当前项目',{},409);
      if(header.origin!=='subagent'||!header.parentSession)return id;
      id=header.parentSession;
    }
    throw new Error('无法解析会话归属');
  };
}
