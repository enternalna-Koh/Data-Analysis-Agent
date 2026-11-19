export function createRealtimeSources(React) {
  const {createElement:h,useEffect,useState}=React;
  const labels={connecting:'连接中',running:'正在采集',retrying:'重连中',stopping:'正在停止',stopped:'已停止',interrupted:'已中断',failed:'失败'};
  const time=value=>value?new Date(value).toLocaleString('zh-CN'):'尚未收到数据';
  return function RealtimeSources({api,connections,onQuery,projects=[],onOpenSemanticProject}) {
    const [sources,setSources]=useState([]),[error,setError]=useState(''),[busy,setBusy]=useState('');
    useEffect(()=>{
      let current=true,timer;const controller=new AbortController();
      async function load(){try{const value=await api.realtimeSources({signal:controller.signal});if(current){setSources(value);setError('');}}catch(e){if(current)setError(e.message);}finally{if(current)timer=setTimeout(load,4000);}}
      load();return()=>{current=false;clearTimeout(timer);controller.abort();};
    },[api]);
    const [minutes,setMinutes]=useState(60),[replay,setReplay]=useState(false);
    async function act(source,action){setBusy(source.id);try{const value=await api.realtimeControl(source.id,action,{minutes,mode:replay?'resume':'live'});setSources(previous=>previous.map(row=>row.id===value.id?value:row));setError('');}catch(e){setError(e.message);}finally{setBusy('');}}
    return h('section',{className:'ds-section','data-section':'realtime','aria-label':'实时数据测试'},
      h('div',{className:'ds-section-heading'},h('div',null,h('h2',null,'实时数据测试'),h('p',null,'采集写入独立测试库；通过只读数据库连接进行分析。'))),
      error&&h('p',{className:'ds-error',role:'alert'},error),
      h('div',{className:'ds-query-actions'},h('label',null,'采集时长 ',h('select',{'aria-label':'采集时长',value:minutes,onChange:e=>setMinutes(Number(e.target.value))},...[15,60,120].map(n=>h('option',{key:n,value:n},`${n} 分钟`)))),h('label',null,h('input',{type:'checkbox',checked:replay,onChange:e=>setReplay(e.target.checked)}),' Wikimedia 从断点补采历史（默认只接收当前事件）')),
      !sources.length&&!error&&h('p',{className:'ds-field-help'},'尚未配置实时测试源。普通数据库连接可直接查询最新数据；自动采集需要单独配置。'),
      ...sources.map(source=>{
        const active=['connecting','running','retrying','stopping'].includes(source.status),connection=connections.find(c=>c.id===source.connectionId);
        return h('div',{className:'ds-test-result',key:source.id},h('strong',null,source.name),h('p',null,`状态：${labels[source.status]??source.status} · 累计入库：${source.stats?.insertedTotal??0} 条 · 批次：${source.stats?.batchId??0}`),
          h('p',null,`最后入库：${time(source.stats?.lastIngestedAt)}`),
          h('p',null,`最近批次源时间：${time(source.stats?.lastBatchEventAt??source.stats?.lastEventAt)} · 最近检查：${time(source.stats?.lastCheckedAt)}`),
          h('p',{className:source.freshness==='delayed'?'ds-error':'ds-field-help'},!active?'采集已停止，数据库仍保留上次数据。点击开始采集才能接收新数据。':source.freshness==='delayed'?`源数据落后约 ${Math.ceil(source.lagSeconds/60)} 分钟；可能在补历史或上游未更新。`:'正在接收数据；查询刷新与上游发布频率不同。'),
          h('p',{className:'ds-field-help'},source.description),
          h('p',{className:'ds-field-help'},`${source.table} · ${source.retention}${active?` · 本次将在 ${time(source.stopsAt)} 停止`:''}`),
          source.lastError&&h('p',{className:'ds-error'},source.lastError),
          h('div',{className:'ds-row-actions'},h('button',{className:'ds-button',disabled:!!busy||active,onClick:()=>act(source,'start')},`开始采集 ${minutes} 分钟`),h('button',{className:'ds-button',disabled:!!busy||!active,onClick:()=>act(source,'stop')},'停止采集'),h('button',{className:'ds-button',disabled:!connection,onClick:()=>onQuery(connection,source.query)},'最新数据明细'),source.trendQuery&&h('button',{className:'ds-button',disabled:!connection,onClick:()=>onQuery(connection,source.trendQuery)},'采集趋势'),...projects.filter(p=>p.source?.connectionId===source.connectionId).map(p=>h('button',{key:p.id,className:'ds-button',disabled:!onOpenSemanticProject,onClick:()=>onOpenSemanticProject(p)},`语义模型 · ${p.name}`))));
      }),
      h('p',{className:'ds-field-help'},'采集与查询刷新分别控制。停止采集后保留已入库数据；查询窗口可开启自动刷新。保存的数据集和 Notebook 历史输出仍是固定快照。'));
  };
}

export function createRealtimeQueryNotice(React){
  const {createElement:h,useEffect,useState}=React;
  return function RealtimeQueryNotice({api,connectionId,onSelectSql}){
    const [source,setSource]=useState(null);
    useEffect(()=>{let disposed=false,timer;const controller=new AbortController();
      async function load(){try{const sources=await api.realtimeSources({signal:controller.signal});if(!disposed)setSource(sources.find(s=>s.connectionId===connectionId)??null);}catch{}finally{if(!disposed)timer=setTimeout(load,4000);}}
      load();return()=>{disposed=true;clearTimeout(timer);controller.abort();};
    },[api,connectionId]);
    if(!source)return null;
    const active=['connecting','running','retrying'].includes(source.status),t=value=>value?new Date(value).toLocaleString('zh-CN'):'尚无数据';
    return h('div',{className:'ds-test-result',role:'status'},h('strong',null,active?'采集进行中':'采集已停止 · 展示已保存数据'),
      h('p',null,`最后入库 ${t(source.stats?.lastIngestedAt)}；源时间 ${t(source.stats?.lastBatchEventAt??source.stats?.lastEventAt)}`),
      h('p',{className:'ds-field-help'},source.description),
      source.lastError&&h('p',{className:'ds-error'},source.lastError),
      h('div',{className:'ds-row-actions'},h('button',{className:'ds-button',onClick:()=>onSelectSql(source.query)},'切换最新数据明细'),h('button',{className:'ds-button',onClick:()=>onSelectSql(source.trendQuery)},'切换采集趋势')),
      h('p',{className:'ds-field-help'},'查询返回0行仅表示当前筛选未命中。自动刷新只重新查询；开始/停止采集请回到数据源页面。'));
  };
}
