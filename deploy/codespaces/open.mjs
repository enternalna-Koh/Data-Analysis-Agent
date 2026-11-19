import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const log=await readFile(resolve(import.meta.dirname,'../../.runtime/cloud/dsh.log'),'utf8');
const match=[...log.matchAll(/dsh web: (http:\/\/127\.0\.0\.1:3081\/[^\s]*)/g)].at(-1);
if(!match)throw Error('Website has not produced its authenticated launch URL yet. Run the status command.');
const url=new URL(match[1]);
if(process.env.CODESPACE_NAME){url.protocol='https:';url.host=`${process.env.CODESPACE_NAME}-3081.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN||'app.github.dev'}`;url.port='';}
console.log('Private login link; do not commit or share its token:');console.log(url.href);
