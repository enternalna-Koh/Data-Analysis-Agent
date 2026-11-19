/** Layout bridge for VTable 1.26.8 inside a ShadowRoot.
 * Upstream injects these structural rules into document.head; they cannot cross
 * the host's style boundary. Keep the compatibility rules with the engine adapter.
 */
export const listDomStyles = `
.vtable{position:relative;width:100%;height:100%;text-align:left;overflow:hidden;-webkit-font-smoothing:auto}
.vtable>canvas{position:absolute;top:0;left:0}
.vtable .input-container{position:absolute;top:0}
.vtable .table-focus-control{position:relative!important;width:1px;height:1px;opacity:0;padding:0;margin:0;box-sizing:border-box;pointer-events:none;max-width:500px;max-height:500px;float:none!important}
.vtable .table-component-container{pointer-events:none;overflow:hidden;position:absolute;top:0;left:0}
.vtable .table-scrollable{position:absolute;overflow:scroll}
.vtable .table-scroll-end-point{opacity:0;position:relative}
`;
