import { wikimediaEvents, normalizeChange, WIKIMEDIA_URL, WIKIMEDIA_SQL, WIKIMEDIA_DETAIL_SQL } from './wikimedia.mjs';
import { youbikeEvents, YOUBIKE_URL, YOUBIKE_SQL, YOUBIKE_TREND_SQL, YOUBIKE_SOURCE } from './youbike.mjs';
import { PostgresEventSink } from './postgres-sink.mjs';
import { YouBikeSink } from './youbike-sink.mjs';

export const realtimeProviders=Object.freeze({
  wikimedia:{events:wikimediaEvents,normalize:normalizeChange,createSink:c=>new PostgresEventSink(c),endpoint:WIKIMEDIA_URL,
    query:WIKIMEDIA_DETAIL_SQL,trendQuery:WIKIMEDIA_SQL,table:'public.recent_changes',retention:'最近7天，最多约100,000条',
    supportsReplay:true,streamTimeoutMs:90000,freshnessSeconds:120,
    description:'默认从当前事件开始；可选择断点补采。趋势按入库时间统计，停止后保留最近入库窗口。'},
  youbike:{events:youbikeEvents,normalize:frame=>frame.snapshot??null,createSink:c=>new YouBikeSink(c),endpoint:YOUBIKE_URL,
    query:YOUBIKE_SQL,trendQuery:YOUBIKE_TREND_SQL,table:'站点资料 · 站点状态 · 站点状态历史 · 采集批次',retention:'历史保留最近100个完整批次',
    flushEachFrame:true,freshnessSeconds:300,sourceUrl:YOUBIKE_SOURCE,
    description:'官方约每分钟更新，服务每60秒检查；中文字段。库存是时点值，不等同租借订单或骑行量。'}
});
