import styles from './agent-menu.css';

// Copy keys are part of DSH's existing settings.agentPreset locale namespace.
const builtInKeys={standard:'Standard',ptc:'Ptc',minimal:'Minimal',cordis:'Cordis'};
export function createAgentMenu(React,ctx,onNewConversation){
  const {createElement:h,useEffect,useState}=React;
  return function AgentMenu({sessionId,useSessions,usePanelInfo,t,active,locked,show,back,close,itemRef}){
    const panel=usePanelInfo(s=>s.activePanelId);
    const session=useSessions(s=>s.byId[sessionId]);
    const [presets,setPresets]=useState([]),[error,setError]=useState(''),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[attempt,setAttempt]=useState(0);
    useEffect(()=>{
      if(panel!=='graphic-analysis')return;
      let cancelled=false;setLoading(true);setError('');
      ctx.remote.agentPresets.list().then(result=>{
        if(cancelled)return;
        if(!result.ok)throw new Error(result.error.message);
        const list=result.value.presets,preferred=['data-analyst','notebook-workflow','briefer-analyst','gw-visualizer'];
        setPresets([...preferred.flatMap(id=>list.filter(p=>p.id===id)),...list.filter(p=>!preferred.includes(p.id))]);
      }).catch(e=>{if(!cancelled)setError(e.message);}).finally(()=>{if(!cancelled)setLoading(false);});
      return()=>{cancelled=true;};
    },[panel,attempt]);
    if(panel!=='graphic-analysis')return null;
    const copy=preset=>{
      // DSH 0.2 identifies shipped copy by an unnamed known ID; declarations own their names.
      const key=preset&&preset.name===undefined&&builtInKeys[preset.id];
      return key?{name:t(`preset${key}Name`),description:t(`preset${key}Description`)}:{name:preset?.name??preset?.id,description:preset?.description};
    };
    const current=session?.projectionValues?.agentPreset;
    const currentName=copy(presets.find(p=>p.id===current)).name??current??'加载中…';
    const canSwitch=session?.blank===true&&!session.running&&session.origin!=='subagent';
    const choose=async id=>{
      if(locked||busy||!canSwitch)return;
      if(id===current){close();return;}
      setBusy(true);setError('');
      try{
        const latest=ctx.sessions.list.getSnapshot().byId[sessionId];
        if(!latest?.blank||latest.running)throw new Error('此会话已经开始，请新建对话后选择 Agent 模式。');
        const result=await ctx.remote.agentPresets.select(sessionId,id);
        if(!result.ok)throw new Error(result.error.details?.reason??result.error.message);
        // Explicit user choices can be restored even when they select an ordinary preset.
        localStorage.setItem(`analysis-chosen-preset:${sessionId}`,id);
        await ctx.sessions.refresh();
        close();
      }catch(e){setError(e.message);}finally{setBusy(false);}
    };
    const newConversation=async()=>{
      if(busy)return;setBusy(true);setError('');
      try{await onNewConversation();close();}catch(e){setError(e.message);}finally{setBusy(false);}
    };
    return h(React.Fragment,null,h('style',null,styles),active?
      h('div',{className:'analysis-agent-menu-pane','data-testid':'analysis-agent-mode-picker','aria-busy':busy||loading},
        h('button',{ref:itemRef(),type:'button',role:'menuitem',className:'analysis-agent-menu-back',onClick:back},'‹ 返回',' · Agent 模式'),
        !canSwitch&&h('p',{className:'analysis-agent-menu-note'},'当前会话已开始，Agent 模式已固定。新建对话后可以选择其他模式。'),
        !canSwitch&&h('button',{ref:itemRef(),type:'button',role:'menuitem',className:'analysis-agent-menu-action',disabled:busy||locked,onClick:newConversation},'新建分析对话'),
        loading&&h('p',{role:'status',className:'analysis-agent-menu-note'},'正在加载 Agent 模式…'),
        h('div',{className:'analysis-agent-menu-list',role:'group','aria-label':'Agent 模式'},presets.map(p=>{
          const text=copy(p);return h('button',{key:p.id,ref:itemRef(),type:'button',role:'menuitemradio','aria-label':text.name,'aria-checked':p.id===current,disabled:locked||busy||!canSwitch||!!p.broken,className:'analysis-agent-menu-option',onClick:()=>choose(p.id)},
            h('span',{className:'analysis-agent-menu-copy'},h('span',null,text.name),h('span',{className:'analysis-agent-menu-description'},p.broken?`不可用：${p.broken}`:text.description)),h('span',{'aria-hidden':true,className:'analysis-agent-menu-check'},p.id===current?'✓':''));
        })),
        error&&h('div',{role:'alert',className:'analysis-agent-menu-error'},error,h('button',{ref:itemRef(),type:'button',role:'menuitem',className:'analysis-agent-menu-action',onClick:()=>setAttempt(n=>n+1)},'重新加载')))
      :h('button',{ref:itemRef(),type:'button',role:'menuitem','aria-label':`Agent 模式，当前：${currentName}`,'aria-haspopup':'menu',className:'analysis-agent-menu-row',disabled:locked,onClick:show},h('span',null,'Agent 模式'),h('span',{className:'analysis-agent-menu-value',title:currentName},currentName),h('span',{'aria-hidden':true},'›')));
  };
}
