const services=[['Website','http://127.0.0.1:3081/'],['Notebook','http://127.0.0.1:8094/readyz'],['Data','http://127.0.0.1:8096/health'],['SQL connector','http://127.0.0.1:8097/health']];
let good=true;
for(const [name,url]of services){const ok=await fetch(url,{signal:AbortSignal.timeout(3000)}).then(r=>r.ok||(name==='Website'&&r.status===401),()=>false);console.log(`${name}: ${ok?'ready':'not ready'}`);good&&=ok;}
if(!good)process.exitCode=1;
