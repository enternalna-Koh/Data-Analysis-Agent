export function adaptCodeEditor(source,importPath){
  const start=source.indexOf('function createTextSync(source: Y.Text) {');
  const end=source.indexOf('function brieferKeyMaps(',start);
  if(start<0||end<0||!source.slice(start,end).includes('const IsLocalAnnotation = Annotation.define<boolean>()'))throw new Error('CodeEditor sync boundary no longer matches the pinned Briefer source');
  return `import {createTextSync,IsLocalAnnotation} from '${importPath}';\n`+source.slice(0,start)+source.slice(end);
}
