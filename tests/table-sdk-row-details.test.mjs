import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
const root=resolve(import.meta.dirname,'..'),require=createRequire(join(root,'graphic-walker/package.json'));
// Run the actual SDK DOM implementation. Only canvas engines are replaced;
// no browser, network, service or user document is involved.
const built=await require('esbuild').build({entryPoints:[join(root,'packages/table-sdk/index.mjs')],bundle:true,write:false,platform:'node',format:'cjs',plugins:[{name:'canvas-boundary',setup(build){build.onLoad({filter:/modules[\\/]list[\\/]engine\.mjs$/},()=>({contents:'export function mountList(){return {update(){},resize(){},state(){return {}},dispose(){}}}',loader:'js'}));build.onLoad({filter:/modules[\\/]pivot[\\/]engine\.mjs$/},()=>({contents:'export function mountPivot(){return {update(){},resize(){},state(){return {}},dispose(){}}}',loader:'js'}));}}],logLevel:'silent'});
const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(require,module,module.exports);const {createTable}=module.exports;
class Element {
  constructor(tag,doc){this.tagName=tag;this.ownerDocument=doc;this.children=[];this.style={setProperty(){}};this.dataset={};this.attributes=new Map();this.handlers=new Map();this.disabled=false;this.hidden=false;this._text='';}
  set textContent(value){this._text=String(value);this.children=[];}get textContent(){return this._text+this.children.map(child=>child.textContent).join('');}
  append(...nodes){this.children.push(...nodes);for(const node of nodes)node.parent=this;}
  replaceChildren(...nodes){this.children=[];this._text='';this.append(...nodes);}
  setAttribute(key,value){this.attributes.set(key,String(value));}
  addEventListener(name,callback){this.handlers.set(name,callback);}
  attachShadow(){this.shadowRoot=new Element('shadow-root',this.ownerDocument);return this.shadowRoot;}
  insertRow(){const row=new Element('tr',this.ownerDocument);this.append(row);return row;}
  insertCell(){const cell=new Element('td',this.ownerDocument);this.append(cell);return cell;}
  createTHead(){const head=new Element('thead',this.ownerDocument);this.append(head);return head;}
  createTBody(){const body=new Element('tbody',this.ownerDocument);this.append(body);return body;}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(child=>child!==this);}
  click(){if(!this.disabled){this.onclick?.();this.handlers.get('click')?.();}}
}
const descendants=node=>[node,...(node.shadowRoot?descendants(node.shadowRoot):[]),...node.children.flatMap(descendants)];
function fixture(t,snapshot){
  const previous={ResizeObserver:globalThis.ResizeObserver,cancelAnimationFrame:globalThis.cancelAnimationFrame};globalThis.ResizeObserver=class{observe(){}disconnect(){}};globalThis.cancelAnimationFrame=()=>{};
  const doc={createElement:tag=>new Element(tag,doc)},container=new Element('div',doc),events=[];
  const handle=createTable(container,snapshot,{onEvent:event=>events.push(event)});t.after(()=>{handle.dispose();Object.assign(globalThis,previous);});
  descendants(container).find(node=>node.tagName==='button'&&node.textContent==='文本视图').click();
  const details=()=>descendants(container).filter(node=>node.tagName==='button'&&node.attributes.get('aria-label')?.startsWith('查看第'));
  return {container,events,handle,details};
}
test('actual text-view DOM opts into native accessible buttons and emits untouched raw values with absolute indexes',t=>{
  const nested=Object.freeze({code:'00123'}),row=Object.freeze({'a.b':nested,n:0,active:false,empty:null,html:'<script>alert(1)</script>'});
  const columns=Object.keys(row).map(key=>({key,format:()=>'<formatted>'}));
  const f=fixture(t,{columns,rows:[row],offset:50,rowDetails:true});
  assert.equal(f.details().length,5);assert.equal(f.details()[0].type,'button');assert.match(f.details()[0].attributes.get('aria-label'),/第 51 行/);
  for(const button of f.details())button.click();
  assert.deepEqual(f.events,columns.map(({key})=>({type:'cell-click',columnKey:key,rowIndex:50,value:row[key]})));
  assert.equal(f.events[0].value,nested);assert.equal(f.details()[0].textContent,'<formatted>','Presentation remains escaped text, event retains original object.');
  assert.equal(descendants(f.container).some(node=>node.tagName==='script'),false);
});
test('row details are absent by default and false; updates enable, disable during loading, and remove them',t=>{
  const base={columns:[{key:'id'}],rows:[{id:'00123'}]},f=fixture(t,base);assert.equal(f.details().length,0);
  f.handle.update({...base,rowDetails:true,offset:200,loading:true});assert.equal(f.details().length,1);assert.equal(f.details()[0].disabled,true);f.details()[0].click();assert.equal(f.events.length,0);
  f.handle.update({...base,rowDetails:true,offset:200});f.details()[0].click();assert.deepEqual(f.events,[{type:'cell-click',columnKey:'id',rowIndex:200,value:'00123'}]);
  f.handle.update({...base,rowDetails:false});assert.equal(f.details().length,0);
  assert.throws(()=>f.handle.update({...base,rowDetails:'yes'}),/rowDetails must be boolean/);
});
