import {readFile,writeFile,mkdir,cp,chmod,access} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const root=resolve(import.meta.dirname,'../..'),runtime=join(root,'.runtime/cloud');
const source=join(runtime,'briefer');
await mkdir(runtime,{recursive:true,mode:0o700});
const exists=p=>access(p).then(()=>true,()=>false);
const readEnv=text=>Object.fromEntries(text.split(/\r?\n/).filter(x=>x&&!x.startsWith('#')).map(x=>[x.slice(0,x.indexOf('=')),x.slice(x.indexOf('=')+1)]));
const writeEnv=(p,obj)=>writeFile(p,Object.entries(obj).map(([k,v])=>`${k}=${v}`).join('\n')+'\n',{mode:0o600});
if(process.argv.includes('--prepare')) {
  const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:source,encoding:'utf8'}).trim();
  if(commit!=='2ee5e84b2b40a065cbe37f780e27c228dcbf9174')throw Error('Unexpected Briefer baseline');
  // Overrides are a reviewed source snapshot; no runtime data or credentials.
  if(!await exists(join(runtime,'overrides-installed'))) {
    await cp(join(root,'deploy/codespaces/briefer-overrides'),source,{recursive:true});
    await writeFile(join(runtime,'overrides-installed'),'1\n');
  }
  const profile=join(root,'dsh-web/profiles/web');
  if(!await exists(join(profile,'cordis.patch.yml')))await cp(join(root,'deploy/codespaces/cordis.patch.yml'),join(profile,'cordis.patch.yml'));
  if(!await exists(join(profile,'cordis.yml')))await writeFile(join(profile,'cordis.yml'),'[]\n');
  const kernel=join(runtime,'kernel-build');
  await mkdir(kernel,{recursive:true});
  await cp(join(root,'deploy/codespaces/Jupyter.Dockerfile'),join(kernel,'Dockerfile'));
  await cp(join(root,'deploy/codespaces/kernel-requirements.txt'),join(kernel,'requirements.txt'));
  await cp(join(root,'deploy/codespaces/quant_market.py'),join(kernel,'quant_market.py'));
  await cp(join(source,'apps/api/jupyter_briefer_extension'),join(kernel,'extension'),{recursive:true});
  const kernels=join(runtime,'volumes/kernels');await mkdir(kernels,{recursive:true});
  if (process.platform === 'linux') {
    if (process.getuid() === 0) execFileSync('chown', ['1000:1000', kernels]);
    else execFileSync('sudo', ['chown', '1000:1000', kernels]);
  }
  console.log('Fresh profile and pinned Briefer source prepared.');
} else {
  const briefer=join(root,'.runtime/briefer');
  const env=readEnv(await readFile(join(briefer,'runtime.env'),'utf8'));
  Object.assign(env,{POSTGRES_HOSTNAME:'127.0.0.1',POSTGRES_PORT:'55432',
    POSTGRES_PRISMA_URL:`postgresql://briefer:${env.POSTGRES_PASSWORD}@127.0.0.1:55432/briefer?schema=public`,
    JUPYTER_HOST:'127.0.0.1',BRIEFER_INTEGRATION_DIR:join(runtime,'runs'),DATA_PLATFORM_API_URL:'http://127.0.0.1:8096'});
  await writeEnv(join(briefer,'runtime.env'),env);
  await writeEnv(join(briefer,'jupyter.env'),{JUPYTER_TOKEN:env.JUPYTER_TOKEN,DATA_PLATFORM_API_URL:'http://host.docker.internal:8096'});
  const dbPath=join(runtime,'data-db.env');
  if(!await exists(dbPath))await writeEnv(dbPath,{POSTGRES_PASSWORD:randomBytes(32).toString('hex')});
  const db=readEnv(await readFile(dbPath,'utf8'));
  await writeFile(join(runtime,'app.json'),JSON.stringify({DATA_DATABASE_URL:`postgresql://dsh_data:${db.POSTGRES_PASSWORD}@127.0.0.1:55433/chinook`,DATA_PLATFORM_HOST:'0.0.0.0',DATA_PLATFORM_PORT:'8096',DATA_PLATFORM_API_URL:'http://127.0.0.1:8096',DATA_CONNECTOR_HOST:'127.0.0.1',DATA_CONNECTOR_PORT:'8097'},null,2),{mode:0o600});
  for(const name of ['runtime.env','jupyter.env','postgres.env','config.json'])await chmod(join(briefer,name),0o600);
  console.log('Cloud service configuration generated; secrets stay in ignored runtime files.');
}
