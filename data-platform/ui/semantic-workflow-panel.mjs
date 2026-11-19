const labels={draft:'待定义',analyzed:'分析完成',proposed:'待验证',discovering:'正在读取数据',querying:'正在查询证据',validating:'验证中',validated:'验证通过',reviewed:'审核完成',ready:'可发布',published:'已发布',publishing:'发布中',needs_revision:'需要修订',failed:'执行失败',interrupted:'运行中断',blocked:'需要处理',running:'运行中'};
export const semanticRunLabel=run=>labels[run.status]??run.status??'待开始';
export const semanticReviewLabel=run=>run.review?.decision==='passed'?'审核通过':run.review?.decision==='changes_requested'?'审核要求修订':run.reviewRequired?'待独立审核':'历史运行未要求独立审核';
export function semanticActors(run){
  const actors={...run.actors,analyst:run.analysisReport?.actor??run.actors?.analyst??run.actors?.['semantic-analyst'],reviewer:run.review?.actor??run.actors?.reviewer??run.actors?.['semantic-reviewer']};
  const ownerSessionId=run.ownerSessionId??Object.values(actors).find(value=>value?.ownerSessionId)?.ownerSessionId;
  const hasChild=Object.values(actors).some(value=>value?.sessionId&&value.sessionId!==ownerSessionId&&value.ownerSessionId===ownerSessionId);
  if(!actors.coordinator&&!actors['semantic-coordinator']&&ownerSessionId&&hasChild)actors.coordinator={sessionId:ownerSessionId,ownerSessionId};
  const actor=role=>actors[role]??actors[`semantic-${role}`];
  const result=[['coordinator','主 Agent','查看主任务'],['analyst','分析 Agent','查看分析任务'],['modeler','建模 Agent','查看建模任务'],['reviewer','审核 Agent','查看审核任务']]
    .filter(([role])=>actor(role)?.sessionId).map(([role,label,action])=>({...actor(role),role,label,action}));
  if(run.candidateActor?.sessionId&&run.candidateActor.sessionId!==actor('modeler')?.sessionId){const index=result.findIndex(value=>value.role==='reviewer');result.splice(index<0?result.length:index,0,{...run.candidateActor,role:'candidate-modeler',label:'候选建模',action:'查看候选任务'});}
  return result;
}

/** Project-scoped workflow artifacts are read from the same service used by DSH tools. */
export function createSemanticWorkflowPanel(React,Icon) {
  const {createElement:h,useEffect,useState}=React;
  return function SemanticWorkflowPanel({projectId,semanticProject,api,refreshKey,hidden,onCollapse,onOpenModel,onOpenSession,onInspect}) {
    const [runs,setRuns]=useState([]),[selected,setSelected]=useState(null),[detail,setDetail]=useState(null),[error,setError]=useState(''),[loading,setLoading]=useState(false),[refresh,setRefresh]=useState(0);
    useEffect(()=>{
      if(hidden)return;
      let cancelled=false,running=false;
      async function read(){
        if(running)return;running=true;setLoading(true);
        try{
          const result=await api.request(`/api/analysis/v1/shared/semantic-workflow?workspaceId=${encodeURIComponent(projectId)}`,{method:'POST',body:JSON.stringify({action:'status',semanticProjectId:semanticProject.id})});
          if(!cancelled){const rows=Array.isArray(result)?result:result.runs??[];setRuns(rows);setSelected(id=>rows.some(run=>run.id===id)?id:rows[0]?.id??null);setError('');}
        }catch(e){if(!cancelled)setError(e.message);}finally{running=false;if(!cancelled)setLoading(false);}
      }
      void read();const timer=setInterval(()=>{if(!document.hidden)void read();},4000);
      return()=>{cancelled=true;clearInterval(timer);};
    },[api,projectId,semanticProject.id,hidden,refresh,refreshKey]);
    const scopedRuns=runs.filter(row=>row.workspaceId===projectId&&row.semanticProjectId===semanticProject.id);
    const summary=scopedRuns.find(row=>row.id===selected);
    useEffect(()=>{
      if(hidden||!selected||!summary)return;
      let cancelled=false;
      api.request(`/api/analysis/v1/shared/semantic-workflow?workspaceId=${encodeURIComponent(projectId)}`,{method:'POST',body:JSON.stringify({action:'status',semanticProjectId:semanticProject.id,runId:selected})})
        .then(value=>{if(!cancelled)setDetail(value);}).catch(e=>{if(!cancelled)setError(e.message);});
      return()=>{cancelled=true;};
    },[api,projectId,semanticProject.id,hidden,selected,summary?.revision,summary?.updatedAt,refresh,refreshKey]);
    const run=detail?.id===selected&&detail.workspaceId===projectId&&detail.semanticProjectId===semanticProject.id?detail:summary;
    const block=(title,value)=>value!==undefined&&value!==null&&h('details',null,h('summary',null,title),h('pre',null,typeof value==='string'?value:JSON.stringify(value,null,2)));
    const list=(title,items)=>!!items?.length&&h('div',null,h('strong',null,title),h('ul',null,items.map((item,index)=>h('li',{key:index},item))));
    const preview=value=>typeof value==='string'&&value.length>240?`${value.slice(0,240)}…`:value;
    const analysis=run?.analysisReport?.report,actors=run?semanticActors(run):[];
    return h('aside',{className:'model-workbench-workflow',hidden,'aria-label':'建模工作流'},
      h('header',null,h('strong',null,'建模工作流'),h('button',{'aria-label':'刷新建模工作流',disabled:loading,onClick:()=>setRefresh(n=>n+1)},h(Icon,{name:'refresh',size:14})),h('button',{'aria-label':'收起建模工作流',onClick:onCollapse},h(Icon,{name:'collapse',size:14}))),
      h('p',{className:'model-workflow-help'},'主 Agent 协调分析、建模与独立审核。这里保留分析结论、模型定义、验证证据和审核记录。'),
      error&&h('p',{role:'alert'},error),
      !scopedRuns.length&&h('p',{role:'status'},loading?'正在读取工作流…':'当前项目还没有建模运行。'),
      !!scopedRuns.length&&h('nav',{'aria-label':'建模运行'},scopedRuns.map(row=>h('button',{key:row.id,'aria-current':row.id===selected?'page':undefined,onClick:()=>setSelected(row.id)},h('strong',null,row.candidateName??row.candidate?.name??row.name??`建模 ${row.id.slice(-8)}`),h('span',null,`${semanticRunLabel(row)} · r${row.revision}`)))),
      run&&h('section',{'aria-label':'运行详情'},h('div',{className:'model-workflow-state',role:'status'},semanticRunLabel(run)),
        run.candidate&&onInspect&&h('button',{className:'data-browser-button',onClick:()=>onInspect(run.id)},'打开候选 YAML 与发布准备'),
        h('p',null,`版本 r${run.revision}`),
        run.activeQuery&&h('p',{role:'status'},run.activeQuery.label),
        run.validation&&h('p',null,`校验 ${run.validation.checksPassed??0} / ${run.validation.checksTotal??0} 通过`),
        (run.reviewRequired||run.review)&&h('p',{'aria-label':'审核状态'},semanticReviewLabel(run)),
        run.candidate?.grain&&h('p',null,`事实粒度：${run.candidate.grain.join('、')}`),
        run.captureTime&&h('p',null,`数据快照：${run.captureTime}`),
        run.modelRef&&h('button',{className:'data-browser-button',onClick:()=>onOpenModel(run.modelRef.modelId??run.modelRef.id)},'打开已发布模型'),
        !!actors.length&&h('section',{className:'model-workflow-team','aria-label':'原生 Agent 任务'},h('h4',null,'原生 Agent 任务'),actors.map(actor=>h('div',{key:actor.role},h('span',null,actor.label),h('button',{className:'data-browser-button','data-session-id':actor.sessionId,disabled:!onOpenSession,onClick:()=>onOpenSession(actor.sessionId)},actor.action)))),
        analysis&&h('section',{className:'model-workflow-artifact','aria-label':'分析产物'},h('h4',null,'分析报告'),h('p',null,preview(analysis.summary)),list('待解决问题',analysis.questions),h('details',null,h('summary',null,'分析口径与假设'),h('p',null,analysis.summary),analysis.grain&&h('p',null,`建议粒度：${analysis.grain}`),list('指标口径',analysis.metrics),list('明确假设',analysis.assumptions)),block('完整分析产物',run.analysisReport)),
        (run.reviewRequired||run.review)&&h('section',{className:'model-workflow-artifact','aria-label':'独立审核'},h('h4',null,'独立审核'),h('p',{'data-review-decision':run.review?.decision??'pending',role:'status'},semanticReviewLabel(run)),run.review?.summary&&h('p',null,preview(run.review.summary)),!!run.review?.findings?.length&&h('ul',null,run.review.findings.map((finding,index)=>h('li',{key:index,'data-severity':finding.severity},`${({info:'说明',warning:'注意',blocking:'阻塞'})[finding.severity]??finding.severity}：${finding.message}`))),block('完整审核记录',run.review)),
        block('分析证据',run.analysisEvidence?.length?run.analysisEvidence:null),
        block('模型定义',run.candidate),block('验证结果',run.validation),
        !!run.evidence?.length&&h('div',{'aria-label':'验证证据'},h('p',null,`证据 (${run.evidence.length})`),run.evidence.map(e=>h('details',{key:e.id},h('summary',null,`${({passed:'通过',failed:'失败',observed:'已观察'})[e.status]??e.status} · ${e.label}`),h('p',null,`查询记录：${e.queryJobId}`),h('pre',null,e.sql),h('pre',null,JSON.stringify(e.rows,null,2))))),
        block('数据来源',run.source),block('错误信息',run.error)));
  };
}
