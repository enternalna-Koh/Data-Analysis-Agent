import { createHash } from 'node:crypto';

export async function readProjectFile(repository, storage, workspaceId, fileId) {
  const file = await repository.file(workspaceId, fileId);
  const bytes = await storage.get(file.storageKey);
  if (bytes.length !== file.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw Object.assign(new Error('项目文件完整性校验失败'), { code:'FILE_INTEGRITY_FAILED', status:409 });
  }
  return { file, bytes };
}
