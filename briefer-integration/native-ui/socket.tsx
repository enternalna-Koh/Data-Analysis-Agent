import React from 'react'
import {runtime} from './runtime'
class Socket {
  listeners=new Map<string,Set<Function>>()
  on(name:string,fn:Function){if(!this.listeners.has(name))this.listeners.set(name,new Set());this.listeners.get(name)!.add(fn);return this}
  off(name:string,fn:Function){this.listeners.get(name)?.delete(fn);return this}
  receive(name:string,value:any){this.listeners.get(name)?.forEach(fn=>fn(value))}
  emit(name:string,_args:any,ack?:Function){
    if(name==='get-environment-status')queueMicrotask(()=>this.receive('environment-status-update',runtime.context.environment))
    else if(name==='restart-environment')void runtime.rpc('native.restart').then(()=>runtime.refresh()).catch(runtime.fail)
    else if(name==='complete-python')ack?.({status:'error',reason:'Completion is not connected'})
    else if(name==='fetch-document-comments')this.receive('document-comments',{documentId:runtime.activeId,comments:[]})
  }
}
export const WebsocketProvider=({children}:any)=><>{children}</>
export default function useWebsocket(){runtime.socket??=new Socket();return runtime.socket}
