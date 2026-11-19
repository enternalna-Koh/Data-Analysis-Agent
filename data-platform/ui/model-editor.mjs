import {EditorState,Compartment} from '@codemirror/state';
import {EditorView,keymap,lineNumbers,highlightActiveLine,highlightActiveLineGutter} from '@codemirror/view';
import {defaultKeymap,history,historyKeymap,indentWithTab} from '@codemirror/commands';
import {foldGutter,foldAll,unfoldAll,syntaxHighlighting,defaultHighlightStyle,bracketMatching} from '@codemirror/language';
import {yaml} from '@codemirror/lang-yaml';
import {sql,PostgreSQL} from '@codemirror/lang-sql';
import {autocompletion,completionKeymap} from '@codemirror/autocomplete';

/** CodeMirror is contained behind a DOM adapter, with no DSH or database dependency. */
export function mountModelEditor(container,{text,onChange,onSave,onPosition,readOnly=false,language='yaml'}) {
  const writable=new Compartment();
  let replacing=false,fields=[];
  const yamlKeys=['id','name','description','source','dataset_id','version','query','dimensions','measures','aggregate','field','type','semantic_candidate','base','schema','table','alias','grain','joins','relation','left','rightColumn','cardinality','many_to_one','expression','column','businessDefinitions','questions','sum','count','avg','min','max'];
  const view=new EditorView({parent:container,state:EditorState.create({doc:text,extensions:[
    lineNumbers(),foldGutter(),highlightActiveLine(),highlightActiveLineGutter(),history(),bracketMatching(),language==='sql'?sql({dialect:PostgreSQL}):yaml(),syntaxHighlighting(defaultHighlightStyle),
    ...(language==='yaml'?[autocompletion({override:[context=>{const word=context.matchBefore(/[\w\u4e00-\u9fff]*/);if(!word||!context.explicit&&word.from===word.to)return null;return {from:word.from,options:[...yamlKeys.map(label=>({label,type:'keyword'})),...fields.map(label=>({label,type:'property',detail:'真实来源字段'}))]};}]})]:[]),
    keymap.of([{key:'Mod-s',run:()=>{onSave();return true;}},...completionKeymap,...defaultKeymap,...historyKeymap,indentWithTab]),
    writable.of(EditorState.readOnly.of(readOnly)),
    EditorView.contentAttributes.of({'aria-label':language==='sql'?'模型 SQL 查询':'模型 YAML 编辑器',spellcheck:'false'}),
    EditorView.theme({
      '&':{height:'100%',fontSize:'14px',fontWeight:'400'},
      '.cm-scroller':{overflow:'auto',fontFamily:'"Cascadia Mono", "SFMono-Regular", Menlo, Consolas, "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", monospace',lineHeight:'24px'},
      '.cm-content':{padding:'14px 0'},
      '.cm-gutters':{backgroundColor:'var(--db-bg)',color:'var(--db-muted)',border:'none'},
      '.cm-lineNumbers .cm-gutterElement':{minWidth:'34px'},
      '.cm-activeLine':{backgroundColor:'var(--db-hover)'},
      '.cm-activeLineGutter':{backgroundColor:'var(--db-hover)'},
      '.cm-foldGutter':{width:'14px'},
      '&.cm-focused':{outline:'none'},
      '.cm-cursor':{borderLeftColor:'var(--db-fg)'},
      '.cm-selectionBackground':{backgroundColor:'#c8dcff !important'},
    }),
    EditorView.lineWrapping,
    EditorView.updateListener.of(update=>{if(update.docChanged&&!replacing)onChange(update.state.doc.toString());if(update.selectionSet||update.docChanged){const pos=update.state.selection.main.head,line=update.state.doc.lineAt(pos);onPosition?.({line:line.number,column:pos-line.from+1});}}),
  ]})});
  return {
    replace(value){if(view.state.doc.toString()!==value){replacing=true;try{view.dispatch({changes:{from:0,to:view.state.doc.length,insert:value}});}finally{replacing=false;}}},
    readOnly(value){view.dispatch({effects:writable.reconfigure(EditorState.readOnly.of(value))});},
    fields(columns){fields=(columns??[]).map(c=>c.name);},
    fold(collapsed){(collapsed?foldAll:unfoldAll)(view);},
    dispose(){view.destroy();},
  };
}
