export function metricSize(value={},maxWidth=1600){
  const finite=(value,fallback)=>Number.isFinite(value)?value:fallback;
  return {width:Math.round(Math.max(220,Math.min(finite(maxWidth,1600),finite(value?.width,420)))),height:Math.round(Math.max(120,Math.min(800,finite(value?.height,200))))};
}
