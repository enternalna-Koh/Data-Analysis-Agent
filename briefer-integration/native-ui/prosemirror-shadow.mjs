// y-prosemirror 1.0.20 assumes EditorView.root is a Document, but the native
// Notebook is mounted in a ShadowRoot. Ranges belong to its owner Document;
// selection lookup must stay on the editor root to preserve shadow selection.
export const prosemirrorSelectionModule=/\/node_modules\/y-prosemirror\/(?:src\/plugins\/sync-plugin\.js|dist\/y-prosemirror\.cjs)$/;

export function adaptYProsemirrorSelection(source){
  const call='this.prosemirrorView._root.createRange()';
  if(source.split(call).length!==2||!source.includes('this.prosemirrorView._root.getSelection()'))throw new Error('y-prosemirror selection boundary no longer matches the pinned dependency');
  return source.replace(call,'this.prosemirrorView.dom.ownerDocument.createRange()');
}
