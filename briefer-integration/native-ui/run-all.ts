import {useCallback,useEffect,useMemo,useState} from 'react'
import type * as Y from 'yjs'
import {ExecutionQueue,getBlocks,getLayout} from '@briefer/editor'
import {runtime} from './runtime'
import {useRuntime} from './host'

// Same Briefer queue and progress evidence, with the host's save barrier at the
// user action boundary. No execution is inferred from a locally queued batch.
export default function useRunAll(yDoc:Y.Doc,executionQueue:ExecutionQueue,userId:string){
  useRuntime()
  const document=Array.from(runtime.docs.values()).find(value=>value.yDoc===yDoc)
  const [state,setState]=useState<any>({status:'idle',total:0,remaining:0,failedBlockId:null})
  useEffect(()=>{
    const observe=()=>{
      const batch=executionQueue.getRunAllBatches()[0]
      setState((previous:any)=>batch?{...previous,status:batch.status,total:batch.length,remaining:batch.remaining}:{...previous,status:'idle',total:0,remaining:0})
    }
    const cleanup=executionQueue.observe(observe);observe();return cleanup
  },[executionQueue])
  const run=useCallback(()=>{
    if(!document){runtime.fail(new Error('笔记本尚未准备就绪，请稍后再运行。'));return}
    void document.submitExecution(()=>executionQueue.enqueueRunAll(getLayout(yDoc),getBlocks(yDoc),{_tag:'user',userId}))
      .then(batch=>batch.waitForCompletion().then((failedBlockId:string|null)=>setState({status:batch.status,total:batch.length,remaining:batch.remaining,failedBlockId})))
      .catch(runtime.fail)
  },[document,yDoc,executionQueue,userId])
  const abort=useCallback(()=>{
    executionQueue.getRunAllBatches().forEach(batch=>batch.abort())
    void document?.flush().catch(runtime.fail)
  },[document,executionQueue])
  return useMemo(()=>[{...state,preparing:!!document?.submitting},{run,abort}],[state,document?.submitting,run,abort])
}
