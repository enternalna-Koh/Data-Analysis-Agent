import React,{useEffect,useState} from 'react'
import {marked} from 'marked'
import NativeRichText from 'briefer-original:richText'
import {NotebookTable} from './table'
import {PresentationDetails,PresentationEvidence} from './presentation'
import {runtime} from './runtime'

const sourceText=(node:any):string=>node?.toDelta?node.toDelta().map((part:any)=>typeof part.insert==='string'?part.insert:'').join(''):node?.toArray?node.toArray().map(sourceText).join('\n'):''
const safeLink=(href:string)=>/^(https?:|mailto:|#|\/)/i.test(href)?href:undefined
function Inline({tokens=[]}:any){return <>{tokens.map((token:any,i:number)=>{
  const inner=token.tokens?<Inline tokens={token.tokens}/>:token.text
  switch(token.type){case 'strong':return <strong key={i}>{inner}</strong>;case 'em':return <em key={i}>{inner}</em>;case 'del':return <del key={i}>{inner}</del>;case 'codespan':return <code key={i}>{token.text}</code>;case 'br':return <br key={i}/>;case 'link':return <a key={i} href={safeLink(token.href)} target="_blank" rel="noreferrer">{inner}</a>;case 'image':return <span key={i}>{token.text}</span>;default:return <React.Fragment key={i}>{inner??token.raw}</React.Fragment>}
  })}</>}
function Tokens({tokens=[]}:any){return <>{tokens.map((token:any,i:number)=>{
  if(token.type==='space')return null
  if(token.type==='table'){
    const columns=token.header.map((cell:any,j:number)=>({key:`column_${j}`,label:cell.text})),rows=token.rows.map((row:any[])=>Object.fromEntries(columns.map((c:any,j:number)=>[c.key,row[j]?.text??''])))
    return <NotebookTable key={i} columns={columns} rows={rows} label="说明表格"/>
  }
  if(token.type==='heading')return React.createElement(`h${token.depth}`,{key:i},<Inline tokens={token.tokens}/>)
  if(token.type==='code')return <pre key={i}><code>{token.text}</code></pre>
  if(token.type==='blockquote')return <blockquote key={i}><Tokens tokens={token.tokens}/></blockquote>
  if(token.type==='hr')return <hr key={i}/>
  if(token.type==='list'){const Tag=token.ordered?'ol':'ul';return <Tag key={i}>{token.items.map((item:any,j:number)=><li key={j}><Tokens tokens={item.tokens}/></li>)}</Tag>}
  return <p key={i}><Inline tokens={token.tokens??[{type:'text',text:token.text??token.raw}]}/></p>
  })}</>}
export default function MarkdownBlock(props:any){
  const [editing,setEditing]=useState(false),[,update]=useState(0)
  useEffect(()=>{const change=()=>update(n=>n+1);props.block.observeDeep(change);return()=>props.block.unobserveDeep(change)},[props.block])
  const markdown=props.block.getAttribute('integrationMarkdown')
  if(typeof markdown!=='string')return <NativeRichText {...props}/>
  const attrs=props.block.getAttributes()
  const source=sourceText(props.block.getAttribute('content')),tokens=marked.lexer(source,{gfm:true})
  return <div data-notebook-markdown={props.block.getAttribute('id')} className="group relative" ref={props.dragPreview??undefined}>
    <PresentationEvidence attrs={attrs} documentId={props.document?.id??runtime.activeId} enabled={!props.isPublicMode} requireEvidence/>
    <PresentationDetails attrs={attrs} block={props.block} editable={props.isEditable&&!props.isPublicMode} disabled={!!props.dashboardMode}>
    {props.isEditable&&<div className="flex justify-end"><button className="text-xs text-gray-500 px-2 py-1" onClick={()=>setEditing(!editing)}>{editing?'完成编辑':'编辑说明'}</button></div>}
    {editing&&props.isEditable?<NativeRichText {...props}/>:<div className="prose prose-sm max-w-full text-gray-800"><Tokens tokens={tokens}/></div>}
    </PresentationDetails>
  </div>
}
