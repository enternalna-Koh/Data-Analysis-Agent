import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const hash = value => createHash('sha256').update(value.replace(/\r\n/g,'\n')).digest('hex');
export async function syncComponentBoundaries(root, { dshHome, dshVersion } = {}) {
  const manifest=JSON.parse(await readFile(resolve(root,'integrations/components.json'),'utf8'));
  const statePath=resolve(root,dshHome ? `${dshHome}/component-install-state.json` : '.runtime/component-install-state.json');
  const previous=JSON.parse(await readFile(statePath,'utf8').catch(()=>'{}'));
  const next={}, writes=[];
  const safePath = p => { const full=resolve(root,p), rel=relative(root,full); if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Component path must remain inside project'); return full; };
  const targetPath = p => safePath(dshHome && p.startsWith('dsh-web/') ? `${dshHome}/${p.slice(8)}` : p);
  for (const component of manifest.components) {
    const found=JSON.parse(await readFile(targetPath(component.path),'utf8'));
    const expected=component.name==='DSH' && dshVersion ? dshVersion : component.version;
    if (found.version!==expected) throw new Error(`${component.name} version changed (${found.version}); review adapters and saved-data compatibility before updating integrations/components.json`);
  }
  for (const entry of manifest.entries) {
    const source=await readFile(safePath(entry.source),'utf8');
    const target=await readFile(targetPath(entry.target),'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if (entry.mode==='verify') {
      if(target===null || hash(target)!==hash(source)) throw new Error(`Required GW extension changed or missing: ${entry.target}. Review against ${entry.source}; build stopped without overwriting upstream files.`);
    } else {
      if(target!==null && hash(target)!==hash(source) && hash(target)!==(previous[entry.target]??entry.installedHash)) throw new Error(`Installed plugin was edited: ${entry.target}. Reconcile changes into ${entry.source} first.`);
      next[entry.target]=hash(source);
      if(target===null || hash(target)!==hash(source)) writes.push([targetPath(entry.target),source]);
    }
  }
  for (const [path,content] of writes) { await mkdir(dirname(path),{recursive:true}); await writeFile(path,content); }
  await mkdir(dirname(statePath),{recursive:true});await writeFile(statePath,JSON.stringify(next,null,2));
  return {verified:manifest.components.length,installed:writes.length};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) console.log(await syncComponentBoundaries(resolve(import.meta.dirname,'..')));
