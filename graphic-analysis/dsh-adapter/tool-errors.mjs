import { failure } from '../../analysis-contracts/index.mjs';
import { validatePayload } from '../../analysis-contracts/operations.mjs';
import { validateToolkit } from '../../analysis-contracts/toolkit.mjs';

/** Keep DSH's failed-result status; only replace its model-facing error content. */
export function finalizeAnalysisError(method, exec, result) {
  if (!result.isError) return;
  try {
    const parsed = JSON.parse(result.error.message);
    if (parsed?.ok === false && parsed.error?.code) return [{type:'text',text:JSON.stringify(parsed)}];
  } catch {}
  if (result.error?.info?.code === 'INVALID_ARGS') {
    try { validatePayload(method,exec.arguments); validateToolkit(method,exec.arguments); }
    catch (error) { return [{type:'text',text:JSON.stringify(failure(error))}]; }
  }
}
