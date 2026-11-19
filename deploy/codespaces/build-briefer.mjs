import {readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {execFileSync} from 'node:child_process';
const root=resolve(import.meta.dirname,'../..'),source=join(root,'.runtime/cloud/briefer');
const vars=Object.fromEntries((await readFile(join(root,'.runtime/briefer/runtime.env'),'utf8')).trim().split(/\r?\n/).map(x=>[x.slice(0,x.indexOf('=')),x.slice(x.indexOf('=')+1)]));
const run=args=>execFileSync(join(root,'.runtime/cloud/tools/node_modules/.bin/yarn'),args,{cwd:source,env:{...process.env,...vars,NODE_OPTIONS:'--max-old-space-size=3072'},stdio:'inherit'});
for(const name of ['types','database','editor','api'])run(['workspace',`@briefer/${name}`,'build']);
run(['workspace','@briefer/database','prisma','migrate','deploy']);
