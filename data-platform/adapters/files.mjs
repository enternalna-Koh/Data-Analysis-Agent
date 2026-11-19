/** Project-scoped original files. Filenames travel as UTF-8, never raw headers. */
export function fileMethods({ call, baseUrl, fetcher }) {
  const path = workspaceId => `/api/data/v1/workspaces/${encodeURIComponent(workspaceId)}/files`;
  const bounded = signal => signal ? AbortSignal.any([signal,AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
  return {
    listFiles: (workspaceId, options={}) => call(path(workspaceId),{signal:bounded(options.signal)}),
    uploadFile: (workspaceId, filename, bytes, mimeType, options={}) => call(path(workspaceId), {
      method: 'POST', body: bytes, signal:bounded(options.signal),
      headers: { 'x-file-name': encodeURIComponent(filename), 'x-file-name-encoding': 'uri', 'content-type': mimeType ?? 'application/octet-stream' },
    }),
    async readFile(workspaceId, fileId, options={}) {
      const response = await fetcher(`${baseUrl}${path(workspaceId)}/${encodeURIComponent(fileId)}/content`,{signal:bounded(options.signal)});
      if (!response.ok) {
        const value = await response.json();
        throw Object.assign(new Error(value.error?.message ?? '无法读取项目文件'), { code: value.error?.code, status: response.status });
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      return { file: {
        id: fileId, fileId, workspaceId,
        filename: decodeURIComponent(response.headers.get('x-file-name') ?? ''),
        sha256: response.headers.get('x-file-sha256'), sizeBytes: bytes.length,
        version: Number(response.headers.get('x-file-version') ?? 1),
      }, bytes };
    },
  };
}
