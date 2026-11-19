import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { check } from '../../analysis-contracts/index.mjs';

/** One process owns this repository. Each commit atomically replaces its complete document. */
export class Repository {
  constructor(directory) { this.directory = directory; this.queues = new Map(); }
  file(projectId) { check(/^p_[a-f0-9]{24}$/.test(projectId), 'INVALID_PROJECT', '无效的项目 ID'); return join(this.directory, `${projectId}.json`); }
  async read(projectId) {
    try { return JSON.parse(await readFile(this.file(projectId), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async transaction(projectId, update) {
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      const state = await this.read(projectId);
      const result = await update(state);
      if (result.document) {
        await mkdir(this.directory, { recursive: true });
        const target = this.file(projectId);
        const temp = `${target}.${randomUUID()}.tmp`;
        await writeFile(temp, JSON.stringify(result.document), { encoding: 'utf8', mode: 0o600 });
        await rename(temp, target);
      }
      return result.value;
    });
    this.queues.set(projectId, current);
    current.finally(() => { if (this.queues.get(projectId) === current) this.queues.delete(projectId); }).catch(() => {});
    return current;
  }
}
