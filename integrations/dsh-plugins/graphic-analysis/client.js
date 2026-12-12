window.__ModuleLoader__.load({
  id: '@local/dsh-graphic-analysis',
  factory: require => {
    const React = require('react');
    const { createElement:h, useRef, useEffect, useState, useSyncExternalStore } = React;
    const PANEL = 'graphic-analysis';
    const BRAND_NAME = 'Analysis';
    const BRAND_TEXT_PATTERN = /(?<![@/.a-zA-Z0-9_-])DeepSeek\s+Harness(?![a-zA-Z0-9_]|\.[a-zA-Z])/gi;
    const CHROME_COPY_TRIGGER = /deepseek\s+harness|帮助改进\s*deepseek\s*模型与产品|help improve deepseek models and products\.?|bot\s*模式/i;
    const replaceBrandText = text => (typeof text === 'string' && /deepseek\s+harness/i.test(text) ? text.replace(BRAND_TEXT_PATTERN, BRAND_NAME) : text);
    const replaceChromeCopy = text => {
      if (typeof text !== 'string' || !CHROME_COPY_TRIGGER.test(text)) return text;
      return replaceBrandText(text)
        .replace(/帮助改进\s*DeepSeek\s*模型与产品/gi, `帮助改进 ${BRAND_NAME} 产品`)
        .replace(/Help improve DeepSeek models and products\./gi, `Help improve ${BRAND_NAME} products.`)
        .replace(/(?:(?<=[\u4e00-\u9fff]) +)?(?<![A-Za-z0-9_-])Bot\s*模式/g, '机器人模式');
    };
    const SKIPPED_BRAND_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'CODE', 'PRE']);
    function EmptyBrandMark() { return null; }
    function BrandWordmark() {
      return h('span', { className: 'daa-brand-wordmark', style: { fontSize: 16, fontWeight: 600, letterSpacing: '-0.01em', whiteSpace: 'nowrap', lineHeight: '24px' } }, BRAND_NAME);
    }
    function isSkippedBrandNode(el) {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (SKIPPED_BRAND_TAGS.has(cur.tagName)) return true;
        if (cur.isContentEditable || cur.getAttribute?.('contenteditable') === 'true') return true;
        if (cur.getAttribute?.('data-testid') === 'dsh-analysis-panel' || cur.getAttribute?.('data-message-id') != null) return true;
        if (cur.classList?.contains('dsh-analysis-workspace') || cur.classList?.contains('monaco-editor') || cur.classList?.contains('cm-editor') || cur.classList?.contains('prose')) return true;
        const cls = typeof cur.className === 'string' ? cur.className : '';
        if (/(?:markdown|messageBody|messageContent|chatMessage)/i.test(cls)) return true;
      }
      return false;
    }
    function scrubBrandNode(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.nodeValue && CHROME_COPY_TRIGGER.test(node.nodeValue) && !isSkippedBrandNode(node.parentElement)) {
          const next = replaceChromeCopy(node.nodeValue);
          if (next !== node.nodeValue) node.nodeValue = next;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.tagName === 'SVG' || node.tagName === 'svg') {
        if (node.querySelector?.('#dsh-wordmark-whale-clip, path[d^="M48.8354"], path[d^="M23.0584 4.95203"]')) {
          node.style.display = 'none';
        }
        return;
      }
      if (isSkippedBrandNode(node)) return;
      for (const attr of ['title', 'aria-label', 'placeholder']) {
        const val = node.getAttribute?.(attr);
        if (val && CHROME_COPY_TRIGGER.test(val)) {
          const next = replaceChromeCopy(val);
          if (next !== val) node.setAttribute(attr, next);
        }
      }
      for (let child = node.firstChild; child; child = child.nextSibling) scrubBrandNode(child);
    }
    let destination = {};
    let mounted = null;
    let channelPromise;
    let channelAttempt = 0;
    function getChannel() {
      if (!channelPromise) {
        const entry = '/features/graphic-analysis/events.js' + (channelAttempt++ ? `?retry=${Date.now()}` : '');
        channelPromise = import(entry).then(module => module.createEventChannel()).catch(error => { channelPromise = null; throw error; });
      }
      return channelPromise;
    }
    function Icon() { return h('svg', { width:18, height:18, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', strokeWidth:1.7, 'aria-hidden':true }, h('path', { d:'M4 3v17h17M8 16v-5M13 16V7M18 16v-8' })); }
    function EditorPanel({resolveContext}) {
      const container = useRef(null);
      const [error, setError] = useState('');
      const [attempt, setAttempt] = useState(0);
      const [loading, setLoading] = useState(true);
      useEffect(() => {
        let cancelled = false; let handle;
        const controller = new AbortController();
        setLoading(true); setError('');
        const timer = setTimeout(() => {
          const error = new Error('数据分析加载超时，请检查连接后重试。');
          controller.abort(error);
          if (!cancelled) { setLoading(false); setError(error.message); }
        }, 25000);
        const start = async () => {
          const entry = '/features/graphic-analysis/graphic-analysis.js' + (attempt ? `?retry=${Date.now()}` : '');
          const [module, events] = await Promise.all([import(entry), getChannel()]);
          controller.signal.throwIfAborted();
          if (cancelled) return;
          handle = await module.mount(container.current, destination, { events, signal: controller.signal, resolveContext });
          if (cancelled || controller.signal.aborted) handle.dispose();
          else { mounted = handle; setLoading(false); }
        };
        void start().catch(e => { if (!cancelled) { setLoading(false); setError(e.message); } }).finally(() => clearTimeout(timer));
        return () => { cancelled = true; clearTimeout(timer); controller.abort(); if (mounted === handle) mounted = null; handle?.dispose(); };
      }, [attempt]);
      return h('div', { style:{ height:'100%', minHeight:0, width:'100%', overflow:'hidden', position:'relative' }, 'data-testid':'dsh-analysis-panel', 'aria-busy':loading },
        (loading || error) && h('div', { role:error ? 'alert' : 'status', style:{ position:'absolute', inset:0, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', gap:16, padding:24 } },
          h('span', null, error ? `分析模块加载失败：${error}` : '正在加载数据分析…'),
          error && h('button', { onClick:() => setAttempt(x => x+1), style:{ padding:'8px 18px', border:'1px solid #aaa', borderRadius:8, cursor:'pointer' } }, '重新加载')),
        h('div', { ref:container, style:{ height:'100%', minHeight:0, visibility:loading || error ? 'hidden' : 'visible' } }));
    }
    function apply(ctx) {
      let notebookTitle = '';
      let baseTitle = BRAND_NAME;
      const normalizeBaseTitle = current => {
        const cleaned = replaceBrandText(typeof current === 'string' ? current.trim() : '');
        return !cleaned || cleaned === 'DSH+Grapc Walker测试' ? BRAND_NAME : cleaned;
      };
      const resolveDocumentTitle = current => {
        if (notebookTitle) return notebookTitle;
        baseTitle = normalizeBaseTitle(current);
        return baseTitle;
      };
      const setNotebookTitle = title => {
        const nextNotebook = title ? `${String(title).slice(0, 200)} | ${BRAND_NAME}` : '';
        if (nextNotebook) {
          if (!notebookTitle && typeof document !== 'undefined') baseTitle = normalizeBaseTitle(document.title);
          notebookTitle = nextNotebook;
          if (typeof document !== 'undefined') document.title = notebookTitle;
        } else {
          notebookTitle = '';
          if (typeof document !== 'undefined') document.title = baseTitle || BRAND_NAME;
        }
      };
      let workbenchMounted = false;
      let tabNavigationPromise;
      const getTabNavigation = () => tabNavigationPromise ??= import('/features/graphic-analysis/tab-navigation.js').catch(error => { tabNavigationPromise = null; throw error; });
      ctx.effect(() => {
        let disposed=false,unsubscribe=()=>{},retry;
        const onEvent = async event => {
          if (event.type !== 'open') return;
          try {
            const navigation = await getTabNavigation();
            // Broadcasts must be checked against this tab's confirmed binding,
            // after the async import; URL parameters alone are not a binding.
            const scope = navigation.readConfirmedTabContext();
            const currentSession = sessionView?.reference?.sessionId;
            const currentOwner = currentSession && sessionOwner ? sessionOwner(sessionView.catalog.getSnapshot(), currentSession) : currentSession;
            if (disposed || !workbenchMounted || currentOwner !== scope?.sessionId || !navigation.notebookEventForTab(event, scope)) return;
            ctx.layout.selectPanel(PANEL);
            window.dispatchEvent(new CustomEvent('briefer-open', { detail:event }));
          } catch (error) { if (!disposed) console.error('Notebook navigation unavailable', error); }
        };
        const start=()=>import('/api/briefer/v1/assets/events.js').then(m=>{if(!disposed)unsubscribe=m.notebookEvents.subscribe(onEvent);}).catch(()=>{if(!disposed)retry=setTimeout(start,5000);});
        void start();
        return () => {disposed=true;clearTimeout(retry);unsubscribe();};
      }, 'Briefer notebook navigation');
      let workspacePromise;
      let sessionView;
      let sessionOwner;
      let workspaceAttempt = 0;
      const getWorkspace = () => {
        if (workspacePromise) return workspacePromise;
        let timer;
        const entry = '/features/graphic-analysis/workspace.js' + (workspaceAttempt++ ? `?retry=${Date.now()}` : '');
        const pending = Promise.race([
          import(entry),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('分析工作台加载超时，请重试。')), 25000); })
        ]).then(module => {
          sessionOwner = module.analysisSessionOwner;
          sessionView = module.createAnalysisSessionView(ctx.sessions);
          const adapter = { sessions:sessionView, workspaces:ctx.workspaces, remote:ctx.remote, layout:ctx.layout, conversation:ctx.conversation, setNotebookTitle };
          return { Workspace:module.createWorkspace(React,adapter,EditorPanel,()=>mounted), view:sessionView };
        }).catch(error => { if (workspacePromise === pending) workspacePromise = null; throw error; }).finally(() => clearTimeout(timer));
        workspacePromise = pending;
        return pending;
      };
      ctx.effect(() => () => sessionView?.dispose(), 'graphic-analysis: owned session references');
      ctx.effect(() => {
        if (typeof document === 'undefined' || !document.head || typeof MutationObserver !== 'function') return;
        const previous = document.title;
        const syncTitle = () => {
          const next = resolveDocumentTitle(document.title);
          if (document.title !== next) document.title = next;
        };
        syncTitle();
        const observer = new MutationObserver(syncTitle);
        observer.observe(document.head, { childList: true, subtree: true, characterData: true });
        return () => { observer.disconnect(); document.title = previous; };
      }, 'graphic-analysis: application title');
      ctx.effect(() => {
        if (typeof document === 'undefined' || !document.body || typeof MutationObserver !== 'function') return;
        let scrubbing = false;
        const runScrub = root => {
          if (scrubbing || !root) return;
          scrubbing = true;
          try { scrubBrandNode(root); } finally { scrubbing = false; }
        };
        runScrub(document.body);
        const observer = new MutationObserver(records => {
          if (scrubbing) return;
          scrubbing = true;
          try {
            for (const record of records) {
              if (record.type === 'characterData') scrubBrandNode(record.target);
              else if (record.type === 'childList') {
                for (const added of record.addedNodes) scrubBrandNode(added);
              }
            }
          } finally { scrubbing = false; }
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        return () => observer.disconnect();
      }, 'graphic-analysis: brand text');
      let agentMenuPromise;
      let tableViewPromise;
      function ToolTable(props) {
        const [View, setView] = useState(null), [error, setError] = useState('');
        useEffect(() => {
          let cancelled = false;
          tableViewPromise ??= import('/features/graphic-analysis/tables.js').then(m => m.createToolTableView(React));
          tableViewPromise.then(component => { if (!cancelled) setView(() => component); }).catch(e => { tableViewPromise = null; if (!cancelled) setError(e.message); });
          return () => { cancelled = true; };
        }, []);
        return View ? h(View, props) : h('div', null, h('span', { role: error ? 'alert' : 'status' }, error ? '表格显示未能加载' : '正在加载结果…'),
          error && h('pre', { style: { maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' } }, (props.block.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n')));
      }
      for (const tool of ['analysis_query', 'analysis_chart_data', 'analysis_inspect', 'analysis_preview_file', 'analysis_validate_chart']) {
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: tool }, ToolTable));
      }
      function AgentMenu(props) {
        const [Menu,setMenu]=useState(null),[error,setError]=useState('');
        useEffect(()=>{
          let cancelled=false;
          agentMenuPromise ??= import('/features/graphic-analysis/workspace.js').then(module=>module.createAgentMenu(React,ctx,async()=>{
            await sessionView.newConversation();
          }));
          agentMenuPromise.then(component=>{if(!cancelled)setMenu(()=>component);}).catch(e=>{agentMenuPromise=null;if(!cancelled)setError(e.message);});
          return()=>{cancelled=true;};
        },[]);
        return Menu?h(Menu,props):error?h('div',{role:'alert'},error):null;
      }
      function Panel(props) {
        const [assembly,setAssembly]=useState(null),[error,setError]=useState('');
        const [attempt,setAttempt]=useState(0);
        const container=useRef(null);
        useEffect(()=>{
          let cancelled=false;
          workbenchMounted=true;
          setError('');
          getWorkspace().then(value=>{if(!cancelled)setAssembly(value);}).catch(e=>{if(!cancelled)setError(e.message);});
          return()=>{cancelled=true;workbenchMounted=false;sessionView?.clear();};
        },[attempt]);
        // This full-window plugin surface owns its navigation without patching DSH's AppFrame.
        useEffect(()=>{
          const previous=[];
          for(let node=container.current;node?.parentElement && node.parentElement!==document.body;node=node.parentElement){
            for(const sibling of node.parentElement.children)if(sibling!==node&&sibling instanceof HTMLElement){
              previous.push([sibling,sibling.inert]);sibling.inert=true;
            }
          }
          return()=>{for(const [node,inert] of previous)node.inert=inert;};
        },[]);
        return h('div',{ref:container,style:{position:'fixed',inset:0,zIndex:30,background:'var(--dsw-alias-bg-base,#fff)'}},assembly
          ? h(WorkspaceView,{...props,...assembly})
          : h('div',{role:error?'alert':'status',style:{padding:24}},error||'正在打开分析工作台…',
              error&&h('button',{type:'button',onClick:()=>setAttempt(value=>value+1),style:{marginLeft:16}},'重新加载工作台')));
      }
      function WorkspaceView({Workspace,view,SessionProvider,renderSlot,...props}) {
        useSyncExternalStore(view.list.subscribe,view.list.getSnapshot);
        const useSessions=selector=>selector(useSyncExternalStore(view.list.subscribe,view.list.getSnapshot));
        const conversationContent=h(SessionProvider,{session:view.reference},renderSlot('analysis.conversation',{}));
        return h(Workspace,{...props,useSessions,conversationContent});
      }
      function ConversationNavigation({useConversationViews,useStore,selectView}) {
        const tabs=useConversationViews(value=>value);
        const selected=useStore(state=>state.view);
        const active=tabs.find(tab=>tab.id===selected)??tabs.find(tab=>tab.id==='chat');
        if(tabs.length<2)return null;
        const navigate=event=>{
          if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
          event.preventDefault();
          const index=tabs.findIndex(tab=>tab.id===active?.id);
          const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;
          selectView(tabs[next].id);
          event.currentTarget.querySelectorAll('[role="tab"]')[next]?.focus();
        };
        return h('div',{className:'dsh-analysis-view-navigation',role:'tablist','aria-label':'会话视图','data-conversation-tabs':'',onKeyDown:navigate},
          tabs.map(tab=>h('button',{key:tab.id,type:'button',role:'tab','aria-selected':tab.id===active?.id,tabIndex:tab.id===active?.id?0:-1,onClick:()=>selectView(tab.id)},tab.label)));
      }
      // DSH rc.2 exposes content as a reusable Factory, but not its navigation.
      // Reuse the registered header's shared store and business face in a local
      // strict-session Factory. The renderer retains scope/lifecycle ownership;
      // no private state access or redeclaration of DSH-owned child slots.
      ctx.effect(()=>{
        let current,dispose=()=>{};
        const sync=()=>{
          const native=ctx.slots.entriesOfSlot('conversation.session.header')[0];
          if(native===current)return;
          dispose();dispose=()=>{};current=native;
          if(native?.store && native?.inject)dispose=ctx.slots.registerFactory({
            name:'analysis.conversation.navigation',scope:'session',store:native.store,inject:native.inject
          },ConversationNavigation);
        };
        const unsubscribe=ctx.slots.subscribe('conversation.session.header',sync);
        sync();
        return()=>{unsubscribe();dispose();};
      },'graphic-analysis: native conversation view navigation');
      function EmbeddedConversation({sessionId,renderFactorySlot}) {
        return h(React.Fragment,null,
          sessionId!==undefined&&renderFactorySlot('analysis.conversation.navigation',{}),
          renderFactorySlot('conversation.content',{variant:'embedded',phase:'active',hero:false}));
      }
      function AgentControl(props) {
        const activePanel=props.usePanelInfo(info=>info.activePanelId);
        const [open,setOpen]=useState(false);
        const [placement,setPlacement]=useState(null);
        const anchor=useRef(null);
        useEffect(()=>{
          if(!open){setPlacement(null);return;}
          const region=anchor.current?.closest('.dsh-analysis-agent');
          const place=()=>{
            if(!anchor.current)return;
            const button=anchor.current.getBoundingClientRect();
            const bounds=region?.getBoundingClientRect()??{left:0,right:window.innerWidth,width:window.innerWidth};
            const width=Math.min(340,bounds.width-24);
            const left=Math.max(bounds.left+12,Math.min(button.right-width,bounds.right-width-12));
            setPlacement({left,width,bottom:window.innerHeight-button.top+8,maxHeight:Math.max(120,Math.min(440,button.top-24))});
          };
          place();
          const observer=new ResizeObserver(place);
          observer.observe(anchor.current);
          if(region)observer.observe(region);
          window.addEventListener('resize',place);
          return()=>{observer.disconnect();window.removeEventListener('resize',place);};
        },[open]);
        useEffect(()=>{
          if(!open)return;
          const close=event=>{if(event.type==='keydown'?event.key==='Escape':!anchor.current?.contains(event.target)){setOpen(false);if(event.type==='keydown')anchor.current?.querySelector('button')?.focus();}};
          document.addEventListener('pointerdown',close);document.addEventListener('keydown',close);
          return()=>{document.removeEventListener('pointerdown',close);document.removeEventListener('keydown',close);};
        },[open]);
        if(activePanel!==PANEL)return null;
        const navigate=event=>{
          if(!open||!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
          const items=[...anchor.current.querySelectorAll('[role="menuitemradio"]:not(:disabled),[role="menuitem"]:not(:disabled)')];
          if(!items.length)return;
          event.preventDefault();
          const current=items.indexOf(document.activeElement);
          const next=event.key==='Home'?0:event.key==='End'?items.length-1:event.key==='ArrowDown'?(current+1)%items.length:current<0?items.length-1:(current-1+items.length)%items.length;
          items[next].focus();
        };
        return h('div',{ref:anchor,onKeyDown:navigate,style:{position:'relative'}},
          h('button',{type:'button','aria-label':'选择 Agent 模式','aria-expanded':open,onClick:()=>setOpen(!open),style:{border:0,background:'transparent',color:'inherit',cursor:'pointer'}},'Agent'),
          open&&placement&&h('div',{role:'menu',style:{position:'fixed',...placement,boxSizing:'border-box',overflowY:'auto',padding:8,zIndex:100,background:'var(--dsw-alias-bg-base,#fff)',border:'1px solid #ddd',borderRadius:8,boxShadow:'0 6px 24px #0002'}},h(AgentMenu,{...props,active:true,locked:false,close:()=>setOpen(false),back:()=>setOpen(false),itemRef:()=>()=>{}})));
      }
      // Shadow upstream DeepSeek brand slots cleanly on both fresh and upgraded deployments.
      ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark', priority: -10 }, EmptyBrandMark));
      ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name', priority: -10 }, BrandWordmark));
      ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark', priority: -10 }, EmptyBrandMark));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name:'sidebar.panellist', id:PANEL, label:'数据分析', order:20 }, Icon));
      ctx.slots.inject('main', function* () {
        yield ctx.slots.register({ name:'main', key:PANEL,children:{'analysis.conversation':{kind:'single',scope:'session-maybe'}} }, Panel);
        yield ctx.slots.register({name:'analysis.conversation'},EmbeddedConversation);
      });
      ctx.slots.inject('conversation.input.right',()=>ctx.slots.register({name:'conversation.input.right',id:'analysis-agent-mode',order:20,locale:'settings.agentPreset'},AgentControl));
      ctx.effect(() => {
        // Navigation hint only; Workspace validates the project and existing
        // notebook/session binding before displaying a deep-linked document.
        if (new URL(window.location.href).searchParams.get('analysis') === 'notebook') ctx.layout.selectPanel(PANEL);
      }, 'graphic-analysis: notebook link');
      ctx.effect(() => {
        let disposed = false, unsubscribe = () => {}, retry;
        const onEvent = event => {
          if (event.type !== 'open' || event.targetViewId) return;
          destination = event;
          ctx.layout.selectPanel(PANEL);
          mounted?.open(event);
        };
        const start = () => getChannel().then(events => { if (!disposed) unsubscribe = events.subscribe(onEvent); }).catch(() => { if (!disposed) retry = setTimeout(start, 5000); });
        void start();
        return () => { disposed = true; clearTimeout(retry); unsubscribe(); };
      }, 'graphic-analysis: native navigation');
    }
    return { inject:['slots','layout','sessions','workspaces','uiWorkspace','conversation','remote','remote.agentPresets'], apply };
  }
});
