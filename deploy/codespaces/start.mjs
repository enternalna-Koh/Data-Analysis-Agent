import {readFile,writeFile} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
const root=resolve(import.meta.dirname,'../..'),runtime=join(root,'.runtime/cloud');
const app=JSON.parse(await readFile(join(runtime,'app.json'),'utf8'));
const briefer=Object.fromEntries((await readFile(join(root,'.runtime/briefer/runtime.env'),'utf8')).trim().split(/\r?\n/).map(x=>[x.slice(0,x.indexOf('=')),x.slice(x.indexOf('=')+1)]));
const children=[];let stopping=false;
function stop(code=0){if(stopping)return;stopping=true;for(const c of children)c.kill('SIGTERM');setTimeout(()=>process.exit(code),2000);}
process.on('SIGTERM',()=>stop());process.on('SIGINT',()=>stop());
function launch(name,command,args,cwd,env){
  const log=createWriteStream(join(runtime,`${name}.log`),{flags:'a',mode:0o600});
  const child=spawn(command,args,{cwd,env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  child.stdout.pipe(log);child.stderr.pipe(log);children.push(child);
  child.on('error',e=>{console.error(`${name} failed: ${e.message}`);stop(1)});
  child.on('exit',code=>{if(!stopping){console.error(`${name} exited (${code}); inspect .runtime/cloud/${name}.log`);stop(1)}});
}
async function ready(url,test){for(let n=0;n<90;n++){const ok=await fetch(url,{signal:AbortSignal.timeout(2000)}).then(test,()=>false);if(ok)return;await new Promise(r=>setTimeout(r,1000));}throw Error(`Service did not become ready: ${url}`);}
try{
  launch('briefer',process.execPath,['--max-old-space-size=1536','dist/src/index.js'],join(runtime,'briefer/apps/api'),{...briefer,NODE_ENV:'production',PORT:'8094'});
  launch('connector',join(root,'data-platform/connector-python/.venv/bin/python'),['run.py'],join(root,'data-platform/connector-python'),app);
  launch('data',process.execPath,['data-platform/service/server.mjs'],root,app);
  await ready('http://127.0.0.1:8094/readyz',r=>r.ok);
  await ready('http://127.0.0.1:8096/health',r=>r.ok);
  await ready('http://127.0.0.1:8097/health',r=>r.ok);
  const args=['dsh-web/profiles/web/node_modules/@deepseek-ai/dsh/lib/bin.js','--profile','web','--host','127.0.0.1','--port','3081','--no-open'];
  if(process.env.CODESPACE_NAME){const domain=process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN||'app.github.dev';args.push('--trusted-host',`${process.env.CODESPACE_NAME}-3081.${domain}`);}
  launch('dsh',process.execPath,args,root,{...app,DSH_HOME:join(root,'dsh-web')});
  await ready('http://127.0.0.1:3081/',r=>r.ok||r.status===401);
  await writeFile(join(runtime,'ready.json'),JSON.stringify({ready:true,startedAt:new Date().toISOString()}));
  console.log('DSH Notebook services ready. Port 3081 must remain private.');
}catch(e){console.error(e.message);stop(1)}
