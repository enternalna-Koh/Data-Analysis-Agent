import { AnalysisError } from '../../../analysis-contracts/index.mjs';
import { contractError } from '../../../analysis-contracts/schema.mjs';
import { SORT_VALUES } from '../../../analysis-contracts/operations.mjs';
import { parseSQLExpr } from '../../../graphic-walker/packages/graphic-walker/src/lib/sql';
import { fromSnapshot, perform, resolveChart } from '../../../graphic-walker/packages/graphic-walker/src/models/visSpecHistory';

export function adapterError(error: any, code: string, path: string, example?: any): never {
    if (error?.code && error?.details) throw error;
    throw new AnalysisError(code, `${path}：${String(error?.message ?? error).split('\n')[0]}`, { path, ...(example === undefined ? {} : { example }) });
}
export function validateComputed(spec: any, path: string) {
    spec.computed?.forEach((field: any, i: number) => {
        if (field.expr === undefined) return;
        try { parseSQLExpr(field.expr); }
        catch {
            throw contractError('INVALID_CHART', `${path}.computed[${i}].expr`, 'SQL 表达式无法解析；中文或含空格的字段名须使用双引号', field.expr, 'sum("不良数") / sum("产量") * 100');
        }
    });
}
export function applySort(chart: any, sort: string | undefined, path: string) {
    if (sort === undefined) return;
    const target = [...chart.encodings.rows].reverse().find((f: any) => f.analyticType === 'measure');
    if (!target) {
        if (sort === 'none') return;
        throw contractError('INVALID_CHART', path, '顶层 sort 需要 y 通道上有度量；也可在目标字段对象中指定 sort', sort, { y: {field:'fid:f3',aggregate:'sum'},sort:'descending' });
    }
    if (sort === 'none') delete target.sort;
    else target.sort = sort;
}
export function validateChartSorts(chart: any, path = 'chart') {
    for (const [channel, fields] of Object.entries(chart.encodings ?? {}) as [string, any[]][]) {
        if (!Array.isArray(fields)) throw contractError('INVALID_CHART',`${path}.encodings.${channel}`,'必须是字段数组',fields);
        fields.forEach((f, i) => {
            if (f.sort !== undefined && !SORT_VALUES.includes(f.sort)) throw contractError('INVALID_CHART',`${path}.encodings.${channel}[${i}].sort`,'只允许 ascending / descending / none',f.sort,'descending');
        });
    }
}

/** Validate every reachable undo state, including the base (not just the latest chart). */
export function validateHistory(history: string, path = 'history') {
    try {
        const data = JSON.parse(history);
        if (!data.base || !Array.isArray(data.timeline) || data.timeline.length > 1000) throw contractError('INVALID_HISTORY',path,'需要 base 对象和不超过 1000 项的 timeline',null);
        let state = fromSnapshot(data.base);
        validateChartSorts(state.now, `${path}.base`);
        for (let i=0; i<data.timeline.length; i++) {
            state = perform(state, data.timeline[i]);
            validateChartSorts(state.now, `${path}.timeline[${i}]`);
        }
        return state.now;
    } catch (e) { adapterError(e,'INVALID_HISTORY',path); }
}

/** Narrow repair for the observed legacy {fid,order} value. Unknown shapes fail closed. */
export function repairLegacySortHistory(history: string) {
    const data = JSON.parse(history), changes: any[] = [];
    const visit = (value: any, path: string) => {
        if (!value || typeof value !== 'object') return;
        if (value.encodings && typeof value.encodings === 'object') {
            for (const [channel, fields] of Object.entries(value.encodings) as [string, any[]][]) {
                if (!Array.isArray(fields)) continue;
                fields.forEach((f, i) => {
                    if (f.sort === undefined || SORT_VALUES.includes(f.sort)) return;
                    const old = f.sort;
                    if (!old || typeof old !== 'object' || Array.isArray(old) || Object.keys(old).some(k=>!['fid','order'].includes(k)) || old.fid !== f.fid || !['asc','desc'].includes(old.order)) {
                        throw contractError('INVALID_HISTORY',`${path}.encodings.${channel}[${i}].sort`,'无法安全自动修复的历史排序',old);
                    }
                    f.sort = old.order === 'desc' ? 'descending' : 'ascending';
                    changes.push({path:`${path}.encodings.${channel}[${i}].sort`,before:old,after:f.sort});
                });
            }
        }
        for (const [key, child] of Object.entries(value)) if(key !== 'encodings') visit(child,`${path}.${key}`);
    };
    visit(data, 'history');
    const repaired = changes.length ? JSON.stringify(data) : history;
    validateHistory(repaired);
    return { history:repaired, chart:resolveChart(repaired), changes };
}
