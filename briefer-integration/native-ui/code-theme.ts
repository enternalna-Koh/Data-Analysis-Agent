import {EditorView} from '@codemirror/view'
import {Extension} from '@codemirror/state'
import {HighlightStyle,syntaxHighlighting} from '@codemirror/language'
import {tags as t} from '@lezer/highlight'

// Keep Briefer's CodeMirror behavior; only the Notebook presentation is owned here.
const mono='"Cascadia Code", "Cascadia Mono", Consolas, "SFMono-Regular", Menlo, Monaco, "Microsoft YaHei UI", monospace'
const highlighting=HighlightStyle.define([
  {tag:t.comment,color:'#7c8799'},
  {tag:t.keyword,color:'#2563eb',fontWeight:'500'},
  {tag:[t.number,t.bool,t.null],color:'#b45309'},
  {tag:t.string,color:'#0f766e'},
  {tag:t.bracket,color:'#64748b'},
  {tag:[t.function(t.variableName),t.function(t.propertyName)],color:'#6d28d9'},
])

export function materialLight(disabled:boolean):Extension {
  return [EditorView.theme({
    '&':{color:'#334155',backgroundColor:disabled?'#f8fafc':'#fff',fontSize:'13px'},
    '&.cm-focused':{outline:'none'},
    '.cm-scroller':{fontFamily:mono,fontSize:'13px',lineHeight:'1.65',fontVariantLigatures:'none',letterSpacing:'0'},
    '.cm-content':{fontFamily:'inherit',caretColor:'#2563eb',padding:'12px 0'},
    '.cm-line':{padding:'0 12px 0 6px'},
    '.cm-cursor, .cm-dropCursor':{borderLeftColor:'#2563eb'},
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':{backgroundColor:'#dbeafe'},
    '.cm-selectionMatch':{backgroundColor:'#eff6ff'},
    '.cm-activeLine':{backgroundColor:'transparent'},
    '.cm-gutters':{backgroundColor:disabled?'#f8fafc':'#fff',color:'#94a3b8',border:'none',fontFamily:mono,paddingLeft:'10px',paddingRight:'8px'},
    '.cm-activeLineGutter':{color:'#475569',backgroundColor:'transparent'},
  },{dark:false}),syntaxHighlighting(highlighting)]
}
