// Document-level shortcuts see the Shadow host as event.target. Preserve the
// native editor's input exclusions using the actual composed event path.
export function allowNativeHotkey(event:KeyboardEvent,host:HTMLElement,options:any={},handler?:any){
  const path=event.composedPath()
  if(event.defaultPrevented||!path.includes(host))return false
  if(path.some(node=>node instanceof HTMLElement&&node.hasAttribute('data-gw-notebook')))return false
  const elements=path.filter((node):node is HTMLElement=>node instanceof HTMLElement)
  if(!options.enableOnContentEditable&&elements.some(node=>node.isContentEditable))return false
  const form=elements.find(node=>['INPUT','SELECT','TEXTAREA'].includes(node.tagName))
  if(form&&options.enableOnFormTags!==true&&!(Array.isArray(options.enableOnFormTags)&&options.enableOnFormTags.some((tag:string)=>tag.toUpperCase()===form.tagName)))return false
  return typeof options.enabled==='function'?options.enabled(event,handler):options.enabled!==false
}
