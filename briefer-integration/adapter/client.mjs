import { BrieferError } from '../contracts/index.mjs';
import { createHash } from 'node:crypto';
/** Only this module knows the Briefer bridge URL and credential. */
export class BrieferClient {
  constructor(config, fetcher = fetch, namespace = '') { this.config = config; this.fetcher = fetcher; this.namespace = namespace; }
  projectId(id) { return this.namespace ? 'p_'+createHash('sha256').update(`${this.namespace}:${id}`).digest('hex').slice(0,24) : id; }
  async resource(projectId,path,options={}) {
    return this.fetcher(`${this.config.apiUrl}/integration/local/v1/native${path}`, {...options,redirect:'manual',headers:{...options.headers,Authorization:`Bearer ${this.config.key}`,'x-analysis-project':this.projectId(projectId)},signal:AbortSignal.timeout(45000)});
  }
  async call(method, args, { signal } = {}) {
    if (!this.config?.key) throw new BrieferError('BRIEFER_NOT_CONFIGURED', 'Briefer 尚未配置，请运行 scripts/start-briefer.ps1', {}, 503);
    if(args.projectId)args={...args,dataWorkspaceId:args.projectId};
    if(this.namespace&&args.projectId)args={...args,projectId:'p_'+createHash('sha256').update(`${this.namespace}:${args.projectId}`).digest('hex').slice(0,24)};
    let response;
    try {
      response = await this.fetcher(`${this.config.apiUrl}/integration/local/v1`, {
        method: 'POST', headers: { Authorization: `Bearer ${this.config.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, args }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000),
      });
    } catch { throw new BrieferError('BRIEFER_OFFLINE', 'Briefer 执行服务未连接，请启动 Briefer 后重试；未确认的执行请通过 operationId 查询，不要换 ID 重试。', {}, 503); }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) throw new BrieferError(data?.error?.code ?? 'BRIEFER_UNAVAILABLE', data?.error?.message ?? `Briefer 服务返回 ${response.status}`, data?.error?.details ?? {}, response.status);
    return data.value;
  }
}
