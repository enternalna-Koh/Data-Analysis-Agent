// DOM boundary for upstream web modules only. The browser document is untouched.
// Shadow DOM retargets events at document level; listen inside the owned root so
// native click-outside menus, selection, chart export and shortcuts keep working.
import {runtime} from './runtime'
const actual=globalThis.document
const records=new Map<any,Map<string,{root:any,inside:any,outside:any,options:any}>>()
export const nativeDocument=new Proxy(actual,{
  get(target,key){
    const root=runtime?.host?.shadowRoot
    if(key==='body')return runtime?.portal??target.body
    if(key==='activeElement')return root?.activeElement??target.activeElement
    if(['querySelector','querySelectorAll','getElementById'].includes(String(key)))return (...args:any[])=>root?(root as any)[key](...args):(target as any)[key](...args)
    if(key==='addEventListener')return(type:string,listener:any,options:any)=>{
      if(!root){target.addEventListener(type,listener,options);return}
      const invoke=(event:any)=>{if(type.startsWith('key')&&event.composedPath().some((node:any)=>node instanceof HTMLElement&&node.hasAttribute('data-gw-notebook')))return;return typeof listener==='function'?listener(event):listener.handleEvent(event)}
      const outside=(event:any)=>{if(!event.composedPath().includes(runtime.host)&&!type.startsWith('key'))invoke(event)}
      let entries=records.get(listener);if(!entries){entries=new Map();records.set(listener,entries)}
      const id=type+':'+!!(typeof options==='boolean'?options:options?.capture);if(entries.has(id))return
      entries.set(id,{root,inside:invoke,outside,options});root.addEventListener(type,invoke,options);target.addEventListener(type,outside,options)
    }
    if(key==='removeEventListener')return(type:string,listener:any,options:any)=>{
      const id=type+':'+!!(typeof options==='boolean'?options:options?.capture),entries=records.get(listener),record=entries?.get(id)
      if(record){record.root.removeEventListener(type,record.inside,record.options);target.removeEventListener(type,record.outside,record.options);entries!.delete(id);if(!entries!.size)records.delete(listener)}else target.removeEventListener(type,listener,options)
    }
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value
  }
})
