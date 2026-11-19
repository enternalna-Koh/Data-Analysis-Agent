/** Explicit integration entry: consumers never import GW stores or reducers directly. */
import { normalize } from '../../../graphic-walker/packages/graphic-walker/src/models/normalize';
import { exportFullRaw, fromSnapshot, importFull, resolveChart, performers } from '../../../graphic-walker/packages/graphic-walker/src/models/visSpecHistory';
import { filter } from '../../../graphic-walker/packages/graphic-walker/src/lib/filter';
import { queryView } from '../../../graphic-walker/packages/graphic-walker/src/lib/viewQuery';
import { transformData } from '../../../graphic-walker/packages/graphic-walker/src/lib/transform';
import { sortBy } from '../../../graphic-walker/packages/graphic-walker/src/lib/sort';
import { csvParse } from 'd3-dsv';
import { validatePayload, CHANNELS } from '../../../analysis-contracts/operations.mjs';
import { adapterError, applySort, validateChartSorts, validateComputed } from './validation';
import { chartData as computeChartData } from './chart-data';
import {pivotData as computePivotData} from './pivot';
export {createPivot,describePivot} from './pivot';
export { validateHistory, repairLegacySortHistory } from './validation';

export async function pivotData(rows:any[],chart:any,page:{limit:number;offset:number}) {
    try {return await computePivotData(rows,chart,page,query)}
    catch(error){adapterError(error,'INVALID_PIVOT_QUERY','pivot')}
}

export async function chartData(rows: any[], chart: any, page: { limit: number; offset: number }) {
    try { return await computeChartData(rows, chart, page, query); }
    catch (error) { adapterError(error, 'INVALID_CHART_QUERY', 'chart'); }
}

export function parseCsv(value: string) { return csvParse(value); }
function nameVirtualFields(chart: any) {
    const names = { gw_count_fid:'记录数', gw_mea_key_fid:'度量名称', gw_mea_val_fid:'度量值' };
    for (const fields of Object.values(chart.encodings) as any[][]) for (const f of fields) if (!f.name) f.name = names[f.fid] ?? f.fid;
    return chart;
}
function validateAggregation(chart: any) {
    for (const [channel, fields] of Object.entries(chart.encodings) as [string, any[]][]) {
        if (['dimensions','measures'].includes(channel)) continue;
        for (const f of fields) if (['sum','mean','median','variance','stdev'].includes(f.aggName) && f.semanticType !== 'quantitative') throw new Error(`字段 ${f.fid} 不是数值类型，不能执行 ${f.aggName}`);
    }
}
export function createChart(spec: any, fields: any[], chartId: string) {
    validatePayload('create', {spec});
    validateComputed(spec, 'spec');
    try {
        // Force the documented terse format, even if there are no channel keys.
        const { sort, ...content } = spec;
        const chart = nameVirtualFields(normalize({$schema:'https://graphic-walker.kanaries.net/tersespec_v1.json',...content}, fields));
        applySort(chart,sort,'spec.sort');
        validateAggregation(chart); validateChartSorts(chart);
        chart.visId = chartId;
        return { chart, history: exportFullRaw(fromSnapshot(chart)) };
    } catch (e) { adapterError(e,'INVALID_CHART','spec'); }
}
export function readHistory(history: string) { return resolveChart(history); }
export function updateChart(history: string, changes: any, fields: any[]) {
    validatePayload('update', {changes});
    const chart = resolveChart(history);
    const next = structuredClone(chart);
    if ('name' in changes) next.name = changes.name;
    if ('mark' in changes) next.config.geoms = [changes.mark];
    if ('limit' in changes) next.config.limit = changes.limit;
    if ('stack' in changes) next.layout.stack = changes.stack;
    const channels = { ...CHANNELS, filters: 'filters' };
    for (const [input, output] of Object.entries(channels)) {
        if (!(input in changes)) continue;
        if (changes[input] === null || (Array.isArray(changes[input]) && changes[input].length === 0)) next.encodings[output] = [];
        else {
            try {
                const expanded = normalize({ $schema:'https://graphic-walker.kanaries.net/tersespec_v1.json', [input]: changes[input], mark: next.config.geoms[0] }, fields);
                next.encodings[output] = expanded.encodings[output];
                // timeUnit creates real computed fields, which must be retained in the pools.
                for (const pool of ['dimensions','measures']) for (const field of expanded.encodings[pool]) {
                    if (field.computed && !next.encodings[pool].some((f: any)=>f.fid===field.fid)) next.encodings[pool].push(field);
                }
            } catch(e) { adapterError(e,'INVALID_CHART',`changes.${input}`); }
        }
    }
    applySort(next, changes.sort, 'changes.sort');
    const validated = normalize(next, fields);
    validateAggregation(validated);
    validateChartSorts(validated);
    const { $schema, ...payload } = validated;
    const updated = performers.replaceChart(importFull(history), payload);
    return { chart: validated, history: exportFullRaw(updated) };
}
export async function query(rows: any[], payload: any) {
    validatePayload('query', {query:payload});
    let result = rows;
    for (const [index,step] of payload.workflow.entries()) {
      try {
        switch (step.type) {
            case 'filter': result = filter(result, step.filters); break;
            case 'transform': result = await transformData(result, step.transform); break;
            case 'view':
                for (const view of step.query) {
                    if (!['raw', 'aggregate', 'fold', 'bin'].includes(view.op)) throw new Error(`不支持的查询: ${view.op}`);
                    result = queryView(result, view);
                }
                break;
            case 'sort': result = sortBy(result, step.by, step.sort); break;
            default: throw new Error(`不支持的工作流步骤: ${step.type}`);
        }
      } catch (e) { adapterError(e,'INVALID_QUERY',`query.workflow[${index}]`); }
    }
    const offset = payload.offset ?? 0;
    return result.slice(offset, payload.limit > 0 ? offset + payload.limit : undefined);
}
