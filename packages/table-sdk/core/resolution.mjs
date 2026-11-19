/** Canvas density belongs to the rendering adapter, never to dataset consumers. */
export function canvasRatio(container) {
  const win = container.ownerDocument.defaultView;
  const cssScale = container.clientWidth ? container.getBoundingClientRect().width / container.clientWidth : 1;
  return Math.max(2, (win.devicePixelRatio || 1) * (cssScale || 1));
}

export function observeResolution(container, table) {
  const win = container.ownerDocument.defaultView;
  let media, disposed = false, watchedDpr;
  const sync = () => {
    if (disposed) return;
    const ratio = canvasRatio(container);
    if (table.pixelRatio !== ratio) table.setPixelRatio(ratio);
  };
  const watch = () => {
    media?.removeEventListener('change', watch);
    sync();
    watchedDpr = win.devicePixelRatio;
    media = win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
    media.addEventListener('change', watch);
  };
  watch(); win.addEventListener('resize', sync);
  // Some embedded Chromium hosts change DPR without resize/media-query events.
  // This inexpensive fallback reads layout only after an actual density change.
  const timer=win.setInterval(()=>{if(container.ownerDocument.visibilityState!=='hidden'&&watchedDpr!==win.devicePixelRatio)watch();},750);
  return { sync, dispose() { disposed = true; win.clearInterval(timer); media?.removeEventListener('change', watch); win.removeEventListener('resize', sync); } };
}
