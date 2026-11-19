// Optional display-only prop for native blocks inside the saved-version
// disclosure. It never changes persisted visibility or enables editing.
export function adaptReadonlyCodePresentation(source) {
  const prop='  isEditable: boolean';
  if(!source.includes(prop))throw new Error('Readonly code presentation props boundary changed');
  source=source.replace(prop,prop+'\n  readonlyPresentationExpanded?: boolean');
  for(const name of ['isCodeHidden','isResultHidden']){
    const start=new RegExp(`const ${name} =\\s*\\n`);
    if(!start.test(source))throw new Error('Readonly code presentation visibility boundary changed: '+name);
    source=source.replace(start,`const ${name} =\n    !(props.readonlyPresentationExpanded && !props.isEditable) &&\n`);
  }
  return source;
}
