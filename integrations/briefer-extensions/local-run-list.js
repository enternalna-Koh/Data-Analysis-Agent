import {open, readdir} from 'node:fs/promises'
import {join} from 'node:path'

/** Inspect only a top-level string; nested source text cannot masquerade as scope. */
export function topLevelString(text, key) {
  let depth=0
  const endString=start=>{for(let i=start+1;i<text.length;i++){if(text[i]==='\\')i++;else if(text[i]==='"')return i;}return -1}
  for(let i=0;i<text.length;i++) {
    if(text[i]==='"') {
      const end=endString(i);if(end<0)return undefined
      if(depth===1&&JSON.parse(text.slice(i,end+1))===key) {
        let next=end+1;while(/\s/.test(text[next]??'')&&next<text.length)next++
        if(text[next]===':') {
          next++;while(/\s/.test(text[next]??'')&&next<text.length)next++
          if(text[next]!=='"')return undefined
          const valueEnd=endString(next);if(valueEnd<0)return undefined
          return JSON.parse(text.slice(next,valueEnd+1))
        }
      }
      i=end
    } else if(text[i]==='{'||text[i]==='[')depth++
    else if(text[i]==='}'||text[i]===']')depth--
  }
}

async function documentScope(path) {
  let file
  try {
    file=await open(path,'r');const buffer=Buffer.alloc(65536)
    const {bytesRead}=await file.read(buffer,0,buffer.length,0)
    try {return topLevelString(buffer.toString('utf8',0,bytesRead),'documentId')}
    catch(error){if(error instanceof SyntaxError)return undefined;throw error}
  } catch(error) {
    if(error.code==='ENOENT')return undefined
    throw error
  } finally {await file?.close()}
}

/** Retain only small summaries and parse at most one full result file at a time. */
export async function listRunSummaries({directory, documentId, readRun, summarize, limit=20}) {
  const names=await readdir(directory).catch(error=>{if(error.code==='ENOENT')return [];throw error})
  const result=[]
  for(const name of names.filter(n=>/^[a-f0-9-]{36}\.json$/.test(n))) {
    if(documentId) {
      const scope=await documentScope(join(directory,name))
      if(scope!==undefined&&scope!==documentId)continue
    }
    const run=await readRun(name.slice(0,-5))
    if(!run||documentId&&run.documentId!==documentId)continue
    result.push(summarize(run))
    result.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))
    if(result.length>limit)result.length=limit
  }
  return result
}
