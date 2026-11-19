/** DSH headers record creation facts; the public preset projection records the
 * active composition after a legitimate blank-session preset selection. Never
 * consume client projectionValues, localStorage, or tool arguments here. */
export function headerWithCurrentPreset(header,preset){
  if(!header||preset===undefined)return header;
  return Object.freeze({...header,agentPreset:typeof preset==='string'&&preset?preset:null});
}
export function nativeSessionHeader(session,sessionProjections){
  return headerWithCurrentPreset(session?.header,sessionProjections?.stateOf?.(session,'agentPreset'));
}
export function executionSessionHeader(exec){
  const agent=exec?.agent;
  // Public optional-service lookup also works in a scoped ToolRuntime without
  // an injected projection provider; property access can throw in Cordis.
  const ctx=agent?.ctx,projections=typeof ctx?.get==='function'?ctx.get('sessionProjections'):ctx?.sessionProjections;
  return nativeSessionHeader(agent?.session,projections);
}
/** Values must come from the host's public observeSession result. */
export function observedSessionHeader(observation){
  return headerWithCurrentPreset(observation?.header,observation?.projections?.values?.agentPreset);
}
/** Compatibility for persistence providers without sessionQuery. These are
 * durable host events, not assistant content or event-like tool payloads. */
export function persistedSessionHeader(header,events){
  let preset=header?.agentPreset;
  for(const event of events??[])if(event.type==='agent-preset/selected')preset=event.data?.agentPreset??null;
  return headerWithCurrentPreset(header,preset);
}
