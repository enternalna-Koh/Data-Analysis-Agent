import { sharedDatasetPayload } from './analysis-dataset.mjs';

/**
 * Mirrors a completed GW file import into the shared data directory.
 * GW keeps its existing parser and project-local state; this adapter only
 * records the source file and a reusable dataset after that operation succeeds.
 */
export function createSharedFileBridge({ files, analysis, shared }) {
  const originalCall = files.call.bind(files);
  const isProjectFile = id => typeof id === 'string' && /^file_[a-f0-9]{32}$/.test(id);
  const projectFile = async (projectId, fileId) => {
    const { file, bytes } = await shared.readFile(projectId, fileId);
    return { projectId, filename:file.filename, bytes, digest:file.sha256, kind:'upload', projectFileId:fileId };
  };
  return {
    upload: files.upload.bind(files),
    uploadProject: shared.uploadFile?.bind(shared),
    list: shared.listFiles?.bind(shared),
    get: (projectId, fileId, kind) => kind === 'upload' && isProjectFile(fileId) ? projectFile(projectId,fileId) : files.get(projectId,fileId,kind),
    files: files.files,
    dispose: () => files.dispose(),
    async call(method, args, options) {
      const persistentId = isProjectFile(args.fileId) ? args.fileId : null;
      let localFile, transientId;
      try {
      if (persistentId && ['file.preview','file.import'].includes(method)) {
        localFile = await projectFile(args.projectId, persistentId);
        const upload = await files.upload(args.projectId,localFile.filename,localFile.bytes);
        transientId = upload.fileId;
        args = {...args,fileId:upload.fileId};
      }
      const value = await originalCall(method, args, options);
      if (method === 'file.preview' && persistentId) return {...value,fileId:persistentId,persistent:true};
      if (method !== 'file.import') return value;
      localFile ??= await files.get(args.projectId, args.fileId, 'upload');
      const exported = await analysis.call('export', { projectId: args.projectId, datasetId: value.datasetId }, options);
      const dataset = exported.dataset;
      const payload = sharedDatasetPayload(args.projectId, dataset);
      const prior = (await shared.listDatasets(args.projectId)).find(item => item.source?.datasetId === dataset.id && item.source?.contentSha256 === payload.source.contentSha256 && item.source?.datasetVersion === dataset.datasetVersion);
      if (prior) return { ...value, shared:{ datasetId:prior.id, datasetVersion:prior.currentVersion, rowCount:prior.rowCount, status:prior.status, idempotent:true } };
      const sourceFile = await shared.uploadFile(args.projectId, localFile.filename, localFile.bytes, 'application/octet-stream');
      const sharedDataset = await shared.ingestDataset({
        ...payload,
        fileId: sourceFile.fileId,
        fileVersion: sourceFile.version,
        source: { ...payload.source, filename: localFile.filename, sha256: localFile.digest },
      });
      return { ...value, shared: { ...sharedDataset, fileId: sourceFile.fileId, fileVersion: sourceFile.version } };
      } finally {
        // Project originals are durable; this parser buffer need not consume a
        // 30-minute temporary-upload slot after each preview or import.
        if (transientId) files.files.delete(transientId);
      }
    },
  };
}
