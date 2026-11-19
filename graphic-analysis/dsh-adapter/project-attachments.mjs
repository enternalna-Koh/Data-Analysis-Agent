import { extname } from 'node:path';

/** Archive accepted chat attachments through the project file API, never a host mount. */
export function createProjectAttachments({ resolver, project, files }) {
  const completed = new Map();
  const pending = new Map();
  const supported = name => ['.xlsx','.xls','.csv','.json'].includes(extname(name).toLowerCase());
  async function sync(session, { signal } = {}) {
    if (!session?.header) return [];
    const exec = { agent:{session}, signal };
    const context = await project(session.header.cwd);
    const refs = await resolver.list(exec);
    let existing;
    const results = [];
    for (const ref of refs) {
      if (!supported(ref.filename)) continue;
      const key = `${context.id}:${ref.attachmentId}:${ref.filename}`;
      if (!completed.has(key)) {
        existing ??= await files.list(context.id,{signal});
        const prior = existing.find(file=>(file.name??file.filename)===ref.filename && file.sha256===ref.attachmentId.replace(/^sha256:/,'') && Number(file.sizeBytes)===ref.bytesCount && file.status==='ready');
        if (prior) {
          completed.set(key,{fileId:prior.id??prior.fileId,filename:ref.filename,attachmentId:ref.attachmentId,sha256:prior.sha256,sizeBytes:Number(prior.sizeBytes),persistent:true});
          results.push(completed.get(key)); continue;
        }
        if (!pending.has(key)) {
          const task = (async()=>{
            const attachment = await resolver.resolve({path:ref.path??ref.filename},exec);
            const uploaded = await files.uploadProject(context.id,attachment.filename,attachment.bytes,undefined,{signal});
            const value = {...uploaded,attachmentId:ref.attachmentId,persistent:true};
            completed.set(key,value);
            return value;
          })().finally(()=>pending.delete(key));
          pending.set(key,task);
        }
        await pending.get(key);
      }
      results.push(completed.get(key));
    }
    return results;
  }
  return { sync, resolve:(input,exec)=>resolver.resolve(input,exec) };
}
