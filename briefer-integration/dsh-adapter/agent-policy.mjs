import {definitions, readMethods} from '../contracts/index.mjs';
import {readFileSync} from 'node:fs';
import {executionSessionHeader} from '../../integrations/native-agent-identity.mjs';

// One permission definition for the standalone preset and native delegation.
export const brieferSpecialistTools=JSON.parse(readFileSync(new URL('./subagent-tools.json',import.meta.url),'utf8'));

// Coordinators verify immutable outputs and own semantic handoffs. Coordinator
// workflow operations cannot become notebook specialist permissions merely by
// being added to the shared tool contract; notebook writes still belong to the
// specialist and semantic definitions still belong to the semantic modeler.
export const brieferCoordinatorTools=definitions.filter(spec=>readMethods.has(spec.method)||spec.role==='coordinator').map(spec=>spec.name);

/** Spawn inherits the main preset; only the host-owned specialist mask grants writes. */
export function isNotebookSpecialist(exec){
  const agent=exec?.agent,header=executionSessionHeader(exec),registry=agent?.ctx?.tools;
  if(!header?.id||typeof registry?.get!=='function')return false;
  const has=name=>!!registry.get(name,agent);
  if(!has('briefer_rename_document')||!has('briefer_write_block')||has('notebook_workflow')||has('briefer_analyze')||has('briefer_prepare_semantic'))return false;
  if(header.origin==='subagent')return header.agentPreset==='data-analyst'&&!!header.parentSession&&header.delegationDepth===1;
  return !header.parentSession&&['notebook-workflow','briefer-analyst'].includes(header.agentPreset);
}
