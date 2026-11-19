import { API_PREFIX, AnalysisError } from '../../../analysis-contracts/index.mjs';
export async function uploadExcel(projectId, file, signal) {
  const response = await fetch(`${API_PREFIX}/files?projectId=${encodeURIComponent(projectId)}&filename=${encodeURIComponent(file.name)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
  const result = await response.json();
  if (!result.ok) throw new AnalysisError(result.error.code, result.error.message, result.error.details);
  return result.value;
}
export async function downloadExcel(artifact) {
  const response = await fetch(artifact.downloadUrl, { credentials: 'same-origin', signal: AbortSignal.timeout(30000) });
  if (!response.ok) { const result = await response.json(); throw new Error(result.error?.message ?? '下载失败'); }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a'); link.href = url; link.download = artifact.filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
