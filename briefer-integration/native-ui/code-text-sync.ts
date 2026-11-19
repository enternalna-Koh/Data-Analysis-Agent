import type * as Y from 'yjs'
import {Annotation} from '@codemirror/state'
import {ViewPlugin, type EditorView, type ViewUpdate} from '@codemirror/view'

// Shared with the native merge editor: model-to-editor changes must never be
// applied to Y.Text again. Only ignore this view's own writes; undo and other
// editors also produce local Yjs transactions and must update the view.
export const IsLocalAnnotation=Annotation.define<boolean>()
export function createTextSync(source:Y.Text){
  return ViewPlugin.fromClass(class {
    writing=false
    disposed=false
    constructor(private view:EditorView){source.observe(this.onEvent)}
    update(update:ViewUpdate){
      if(!update.docChanged)return
      const operation=()=>{
        for(const transaction of update.transactions){
          if(transaction.annotation(IsLocalAnnotation))continue
          let offset=0
          transaction.changes.iterChanges((from,to,_from,_to,insert)=>{
            const text=insert.toString()
            if(to!==from)source.delete(from+offset,to-from)
            if(text)source.insert(from+offset,text)
            offset+=text.length-(to-from)
          })
        }
      }
      this.writing=true
      try{if(source.doc)source.doc.transact(operation);else operation()}
      finally{this.writing=false}
    }
    onEvent=(event:Y.YTextEvent)=>{
      if(this.writing||this.disposed)return
      // ChangeSpec positions refer to the PREVIOUS CodeMirror document.
      // Insertions do not consume characters in that document.
      let position=0
      const changes:{from:number;to:number;insert:string}[]=[]
      for(const delta of event.delta){
        if(delta.insert!==undefined){
          const text=typeof delta.insert==='string'?delta.insert:Array.isArray(delta.insert)?delta.insert.join(''):''
          changes.push({from:position,to:position,insert:text})
        }else if(delta.delete){changes.push({from:position,to:position+delta.delete,insert:''});position+=delta.delete}
        else if(delta.retain)position+=delta.retain
      }
      this.view.dispatch({changes,annotations:IsLocalAnnotation.of(true)})
    }
    destroy(){this.disposed=true;source.unobserve(this.onEvent)}
  })
}
