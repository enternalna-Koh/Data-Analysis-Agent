// This file alone translates persisted GW charts into computation requests.
import { specToWorkflow } from '../../../graphic-walker/packages/graphic-walker/src/utils/workflow';
import { getViewEncodingFields } from '../../../graphic-walker/packages/graphic-walker/src/store/storeStateLib';
import { getMeaAggKey, getMeaAggName } from '../../../graphic-walker/packages/graphic-walker/src/utils';
import { fold2, replaceAggForFold } from '../../../graphic-walker/packages/graphic-walker/src/lib/op/fold';
import { MEA_KEY_ID, MEA_VAL_ID } from '../../../graphic-walker/packages/graphic-walker/src/constants';

export async function chartData(rows: any[], chart: any, page: { limit: number; offset: number }, compute: Function) {
    const clean = (x: any) => JSON.parse(JSON.stringify(x));
    const query = clean(specToWorkflow(chart));
    const allFields = [...chart.encodings.dimensions, ...chart.encodings.measures];
    const visible = getViewEncodingFields(chart.encodings, chart.config.geoms[0]);
    const dimensions = visible.filter(f => f.analyticType === 'dimension');
    const measures = visible.filter(f => f.analyticType === 'measure');
    const aggregated = chart.config.defaultAggregated;
    const meaVal = measures.find(f => f.fid === MEA_VAL_ID);
    const folded = dimensions.some(f => f.fid === MEA_KEY_ID) && meaVal;
    const foldFields = (chart.config.folds ?? []).map((id: string) => allFields.find(f => f.fid === id)).filter(Boolean).filter((f: any) => aggregated || f.aggName !== 'expr');
    const multiplier = folded ? foldFields.length : 1;
    // GW folds measures after querying. Bound the intermediate page before expanding it.
    const needed = Math.ceil((page.offset + page.limit + 1) / Math.max(multiplier, 1));
    const chartLimit = query.limit ?? null;
    const base = multiplier === 0 ? [] : await compute(rows, { ...query, limit: Math.min(chartLimit ?? Infinity, needed) });
    const baseStart = Math.floor(page.offset / Math.max(multiplier, 1));
    const expanded = fold2(base.slice(baseStart), aggregated, allFields, measures, dimensions, chart.config.folds);
    const result = expanded.slice(page.offset % Math.max(multiplier, 1), page.offset % Math.max(multiplier, 1) + page.limit + 1);
    const hasMore = result.length > page.limit;
    const outputRows = result.slice(0, page.limit);
    const definitions = new Map<string, any>();
    for (const field of visible) {
        const agg = aggregated && field.analyticType === 'measure' ? field.aggName : undefined;
        const key = getMeaAggKey(field.fid, agg);
        definitions.set(key, { key, name: getMeaAggName(field.name || field.fid, agg), type: field.semanticType === 'quantitative' ? 'number' : 'text' });
    }
    if (folded) for (const field of foldFields) {
        const f = replaceAggForFold(field, meaVal!.aggName);
        definitions.delete(aggregated ? getMeaAggKey(f.fid, f.aggName) : f.fid);
    }
    const keys = outputRows.length ? [...new Set(outputRows.flatMap((row: any) => Object.keys(row)))] : [...definitions.keys()];
    return clean({ rows: outputRows, columns: keys.map(key => definitions.get(key) ?? { key, name: key }), limit: page.limit, offset: page.offset, returnedRowCount: outputRows.length, hasMore, nextOffset: hasMore ? page.offset + outputRows.length : null, chartLimit, query, resultKind: 'chart_computation', note: '计算结果表；保留图表筛选、聚合及数量限制，不包含渲染器的透视布局、堆叠几何或图片。' });
}
